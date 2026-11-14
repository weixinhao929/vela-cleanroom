//

use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::Emitter;
use ts_rs::TS;

use crate::command_result::{blocking_msg, CommandResult};

#[derive(Clone, Debug, Serialize)]
pub struct SystemMediaInfo {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub playing: bool,
    pub position: f64,
    pub duration: f64,
    /// Base64 data URL of the album artwork, if the session exposes one.
    pub thumb: Option<String>,
    /// §4.3 封面取色三色板（无封面时为回退色板；拉式命令恒全量）。
    pub palette: Option<MediaPalette>,
    //
    pub controls: MediaControls,
    /// 当前会话 AUMID（W-131：前端唤起播放器/调应用音量需要；空串 = 未知）。
    pub aumid: String,
}

/// `media:snapshot` 事件载荷。字段语义与 [`SystemMediaInfo`] 相同，差别在
/// 封面：`thumb_changed = true` 表示本次事件的 `thumb` 是新封面值（`null` =
/// 清除）；`false` 表示未变，前端沿用。封面只在媒体属性变化（换曲/换封面）
/// 的那一拍随载荷下发一次。
///
/// 位置校准口径：`position` 是 Rust 读取时刻的真实位置（含 LastUpdatedTime
/// 插值，见 [`playback_snapshot`]），播放中的两次事件之间由前端按真实流逝
/// 时间推进；本线程播放中每 ~5s 复核一次，偏差 ≤1s 不发。
#[derive(Clone, Debug, Serialize)]
pub struct MediaSnapshot {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub playing: bool,
    pub position: f64,
    pub duration: f64,
    #[serde(rename = "thumbChanged")]
    pub thumb_changed: bool,
    pub thumb: Option<String>,
    /// §4.3 三色板：`Some` = 本次事件是新的取色结果（前端替换）；`None` = 沿用。
    /// 与 thumb_changed 同拍（仅媒体属性/封面变化时重算并比较，值相同不发）。
    pub palette: Option<MediaPalette>,
    /// 传输控件能力位 + 循环/随机状态（PlaybackInfoChanged 那拍变化）。
    pub controls: MediaControls,
    /// 当前会话 AUMID（W-131：前端唤起播放器/调应用音量需要；空串 = 未知）。
    pub aumid: String,
}

//
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct MediaControls {
    pub play: bool,
    pub pause: bool,
    pub next: bool,
    pub previous: bool,
    /// IsPlaybackPositionEnabled：seek（进度条拖动/歌词行点击）可用。
    pub seek: bool,
    /// IsShuffleEnabled / IsRepeatEnabled：对应按钮是否展示。
    pub shuffle: bool,
    pub repeat: bool,
    #[serde(rename = "shuffleActive")]
    pub shuffle_active: bool,
    /// "off" | "all" | "one"（MediaPlaybackAutoRepeatMode 映射）。
    #[serde(rename = "repeatMode")]
    pub repeat_mode: String,
}

/* ------------------------------------------------------------------ */
/* §4.3 封面取色三色板：palette.rs 公共量化管线 + 媒体端明暗映射      */
/* ------------------------------------------------------------------ */

/// 媒体封面派生的三色板（`#rrggbb`）：primary 卡片主色、on_primary 主色上的
/// 前景（WCAG 对比）、track 进度条轨道低饱和深色。
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct MediaPalette {
    pub primary: String,
    #[serde(rename = "onPrimary")]
    pub on_primary: String,
    pub track: String,
}

/// Oklch → sRGB（媒体端映射专用；palette.rs 的同名函数目前 cfg(test)，
/// 该文件属并行会话在写，此处私有实现避免互踩，后续可去重合并）。
fn oklch_to_rgb8(l: f64, c: f64, h_deg: f64) -> (u8, u8, u8) {
    let hue = h_deg.to_radians();
    let lab_a = c * hue.cos();
    let lab_b = c * hue.sin();
    let l_ = l + 0.3963377774 * lab_a + 0.2158037573 * lab_b;
    let m_ = l - 0.1055613458 * lab_a - 0.0638541728 * lab_b;
    let s_ = l - 0.0894841775 * lab_a - 1.2914855480 * lab_b;
    let lin = |v: f64| v * v * v;
    let (lr, lg, lb) = (lin(l_), lin(m_), lin(s_));
    let to_srgb = |v: f64| {
        let v = v.clamp(0.0, 1.0);
        let s = if v <= 0.003_130_8 {
            v * 12.92
        } else {
            1.055 * v.powf(1.0 / 2.4) - 0.055
        };
        (s * 255.0).round().clamp(0.0, 255.0) as u8
    };
    (
        to_srgb(4.0767416621 * lr - 3.3077115913 * lg + 0.2309699292 * lb),
        to_srgb(-1.2684380046 * lr + 2.6097574011 * lg - 0.3413193965 * lb),
        to_srgb(-0.0041960863 * lr - 0.7034186147 * lg + 1.7076147010 * lb),
    )
}

fn hex8(rgb: (u8, u8, u8)) -> String {
    format!("#{:02x}{:02x}{:02x}", rgb.0, rgb.1, rgb.2)
}

fn relative_luminance(rgb: (u8, u8, u8)) -> f64 {
    let lin = |c: u8| {
        let v = c as f64 / 255.0;
        if v <= 0.04045 {
            v / 12.92
        } else {
            ((v + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * lin(rgb.0) + 0.7152 * lin(rgb.1) + 0.0722 * lin(rgb.2)
}

/// 主色上按 WCAG 对比选近黑/白前景。
fn readable_foreground(bg: (u8, u8, u8)) -> String {
    let dark = (0x10u8, 0x14, 0x18);
    let light = (0xffu8, 0xff, 0xff);
    let contrast = |a: (u8, u8, u8)| {
        let (l1, l2) = (relative_luminance(a), relative_luminance(bg));
        let (hi, lo) = if l1 > l2 { (l1, l2) } else { (l2, l1) };
        (hi + 0.05) / (lo + 0.05)
    };
    hex8(if contrast(dark) >= contrast(light) {
        dark
    } else {
        light
    })
}

/// 媒体端映射：候选色 Oklch → primary（L 钳 0.62–0.78、彩度×1.12 钳
/// [0.07, 0.22]）/ track（L 钳 [0.30, 0.42]、彩度×0.42 钳 [0.025, 0.08]）。
fn palette_from_candidate(l: f64, c: f64, h: f64) -> MediaPalette {
    let primary = oklch_to_rgb8(l.clamp(0.62, 0.78), (c * 1.12).clamp(0.070, 0.220), h);
    MediaPalette {
        primary: hex8(primary),
        on_primary: readable_foreground(primary),
        track: hex8(oklch_to_rgb8(
            (l * 0.58).clamp(0.30, 0.42),
            (c * 0.42).clamp(0.025, 0.080),
            h,
        )),
    }
}

/// 回退色板：`#88d0ec` 派生，彩度抬到 ≥0.10 保证有色感。
fn fallback_media_palette() -> MediaPalette {
    let lab = crate::palette::rgb_to_oklab(crate::palette::Rgb8 {
        r: 0x88,
        g: 0xd0,
        b: 0xec,
    });
    let c = lab.chroma().max(0.10);
    palette_from_candidate(lab.l, c, lab.hue_deg())
}

/// 取色缓存（同参数去抖，LRU 4 条）：key = 曲目元数据 + 封面字节的内容
/// 哈希。事件线程只在属性变化拍调用，拉式命令每秒轮询也复用同一条目——
/// 同一封面不重复解码/量化。此前只存 1 条：两三首歌来回切会反复
/// 「解码封面 + 量化」，LRU 覆盖常见轮播列表。
fn palette_cache(key: u64, compute: impl FnOnce() -> MediaPalette) -> MediaPalette {
    const CAP: usize = 4;
    static CACHE: std::sync::OnceLock<Mutex<std::collections::VecDeque<(u64, MediaPalette)>>> =
        std::sync::OnceLock::new();
    let cell = CACHE.get_or_init(|| Mutex::new(std::collections::VecDeque::new()));
    {
        let mut guard = cell.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(idx) = guard.iter().position(|(k, _)| *k == key) {
            // 命中即移回队尾（最近使用）。
            let entry = guard.remove(idx).expect("position() 命中后 remove 必在");
            let p = entry.1;
            guard.push_back((key, p.clone()));
            return p;
        }
    }
    /* 第十一轮审查 Q-9：`compute` 含封面解码 + 量化（几十 ms 级），此前在
    持锁状态下执行，事件线程与每秒轮询的拉取命令串行阻塞在同一把锁上——
    连续切歌时表现为 UI 卡顿（功能不死锁，无重入，属性能问题）。
    改为**先解锁再计算**，算完重新加锁写入：并发同 key 最多重复算一次
    （LRU 容量 4、代价远小于持锁等待），换来等待方互不阻塞。 */
    let p = compute();
    let mut guard = cell.lock().unwrap_or_else(|p| p.into_inner());
    // 竞态：等待期间可能已被另一线程填入同一 key。若已存在则以先到者为准
    // （同一 key 的计算是纯函数，结果等价），不重复占用 LRU 槽位。
    if let Some(idx) = guard.iter().position(|(k, _)| *k == key) {
        let entry = guard.remove(idx).expect("position() 命中后 remove 必在");
        let existing = entry.1;
        guard.push_back((key, existing.clone()));
        return existing;
    }
    if guard.len() >= CAP {
        guard.pop_front();
    }
    guard.push_back((key, p.clone()));
    p
}

fn palette_key(title: &str, artist: &str, album: &str, thumb: Option<&[u8]>) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    (title, artist, album).hash(&mut h);
    thumb.map(|b| b.len()).unwrap_or(0).hash(&mut h);
    if let Some(b) = thumb {
        b.hash(&mut h);
    }
    h.finish()
}

/// §4.3 封面取色入口：解码封面 → palette.rs 公共量化/打分管线 → 媒体端
/// 三色映射；解码失败或全灰封面回退 `#88d0ec` 色板。结果按参数缓存。
pub fn media_palette_for(
    title: &str,
    artist: &str,
    album: &str,
    thumb: Option<&[u8]>,
) -> MediaPalette {
    // 与 palette.rs 的 MIN_CHROMA 同值（该常量私有；此处按语义引用，不跨文件耦合）。
    const NEAR_GRAY_CHROMA: f64 = 0.028;
    let key = palette_key(title, artist, album, thumb);
    palette_cache(key, || {
        match thumb.and_then(|b| image::load_from_memory(b).ok()) {
            Some(img) => {
                let extracted = crate::palette::extract_palette(&img);
                let lab = crate::palette::rgb_to_oklab(extracted.primary);
                let chroma = lab.chroma();
                // 无有效候选（primary=全图均值）时 extract_palette 的 primary 是
                // 近灰均值 → 走回退色板，语义一致。
                if chroma < NEAR_GRAY_CHROMA {
                    fallback_media_palette()
                } else {
                    palette_from_candidate(lab.l, chroma, lab.hue_deg())
                }
            }
            None => fallback_media_palette(),
        }
    })
}

/// Runs a closure on a fresh COM-initialized thread scope and returns the
/// result. `None` is returned when COM init fails or the closure returns None.
#[cfg(windows)]
fn with_com<T>(f: impl FnOnce() -> Option<T>) -> Option<T> {
    let _com = crate::win_com::enter(crate::win_com::Apartment::Sta)?;
    f()
}

#[cfg(windows)]
fn active_session() -> Option<windows::Media::Control::GlobalSystemMediaTransportControlsSession> {
    use windows::Media::Control::GlobalSystemMediaTransportControlsSessionManager;
    let manager = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
        .ok()?
        .join()
        .ok()?;
    pick_session(&enumerate_sessions(&manager))
}

/// 会话枚举条目：(会话, AUMID, 在播)。单次枚举同时喂给会话选择
/// （[`pick_session`]）、事件循环的订阅同步/独占播放、以及会话分页
/// （[`compose_sessions_page`]）——此前 pick_session 与事件循环各自枚举
/// 一遍，稳态下每秒两次全量 GetSessions + 逐会话 GetPlaybackInfo。
/// 单个异常会话跳过，不拖垮整体。
#[cfg(windows)]
type SessionEntry = (
    windows::Media::Control::GlobalSystemMediaTransportControlsSession,
    String,
    bool,
);

#[cfg(windows)]
fn enumerate_sessions(
    manager: &windows::Media::Control::GlobalSystemMediaTransportControlsSessionManager,
) -> Vec<SessionEntry> {
    let Ok(sessions) = manager.GetSessions() else {
        return Vec::new();
    };
    let Ok(count) = sessions.Size() else {
        return Vec::new();
    };
    let mut entries: Vec<SessionEntry> = Vec::with_capacity(count as usize);
    for i in 0..count {
        let Ok(session) = sessions.GetAt(i) else {
            continue;
        };
        let aumid = session
            .SourceAppUserModelId()
            .map(|s| s.to_string())
            .unwrap_or_default();
        let playing = session
            .GetPlaybackInfo()
            .ok()
            .and_then(|info| info.PlaybackStatus().ok())
            .map(|s| {
                s == windows::Media::Control::GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing
            })
            .unwrap_or(false);
        entries.push((session, aumid, playing));
    }
    entries
}

//
#[cfg(windows)]
fn pick_session(
    entries: &[SessionEntry],
) -> Option<windows::Media::Control::GlobalSystemMediaTransportControlsSession> {
    // W-131 黑名单：被隐藏的应用不参与会话选择（含已失效的锁定项）。
    let visible: Vec<&SessionEntry> = entries
        .iter()
        .filter(|(_, aumid, _)| !is_blocked(aumid))
        .collect();
    if visible.is_empty() {
        return None;
    }

    // W-123 会话选择：用户锁定某个应用（Spotify/浏览器/播放器）时只取该会话。
    if let Some(selected) = selected_session_id() {
        if let Some((session, _, _)) = visible
            .iter()
            .find(|(_, aumid, _)| aumid.as_str() == selected.as_str())
        {
            return Some(session.clone());
        }
        // 选中的会话已退出（应用关闭）→ 回落自动模式；顺手清掉死锁定的 id，
        // 否则 get_selected_media_session / 会话分页一直返回一个不存在的
        // 条目，前端选择器永远显示一个悬空的锁定项。
        drop(selected);
        if let Ok(mut g) = SELECTED_SESSION.write() {
            *g = None;
        }
    }

    // 前台进程 exe 名与 AUMID 分段比对（小写）。
    let fg = foreground_process_hint();
    let matches_fg = |aumid: &str| {
        fg.as_deref().is_some_and(|exe| {
            let variants = aumid_variants(aumid);
            variants.iter().any(|v| v == exe)
        })
    };

    // 自动模式四档偏好。
    visible
        .iter()
        .find(|(_, aumid, playing)| *playing && matches_fg(aumid))
        .or_else(|| visible.iter().find(|(_, _, playing)| *playing))
        .or_else(|| visible.iter().find(|(_, aumid, _)| matches_fg(aumid)))
        .or_else(|| visible.first())
        .map(|(session, _, _)| session.clone())
}

/// W-123 当前锁定的媒体会话 id（SourceAppUserModelId）；None = 自动。
static SELECTED_SESSION: std::sync::RwLock<Option<String>> = std::sync::RwLock::new(None);

fn selected_session_id() -> Option<String> {
    SELECTED_SESSION.read().ok().and_then(|g| g.clone())
}

//
static PAUSE_OTHERS: AtomicBool = AtomicBool::new(false);
static BLOCKED_SESSIONS: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn pause_others_enabled() -> bool {
    PAUSE_OTHERS.load(Ordering::Relaxed)
}

fn blocked_sessions() -> Vec<String> {
    BLOCKED_SESSIONS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
}

fn is_blocked(aumid: &str) -> bool {
    BLOCKED_SESSIONS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .iter()
        .any(|b| b == aumid)
}

/// W-131 一个可选媒体会话（应用）的描述。
#[derive(Clone, Debug, Serialize, TS)]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct MediaSessionInfo {
    /// SourceAppUserModelId，选择时回传。
    pub id: String,
    /// 应用名：取 AUMID 最后一段（`SpotifyAB.Spotify…!Spotify` → `Spotify`）。
    pub name: String,
    pub playing: bool,
    /// W-131 已被列入黑名单（选择器里进「已隐藏」区，点击恢复）。
    pub blocked: bool,
}

/// W-131 媒体监控行为偏好快照（前端回显）。
#[derive(Clone, Debug, Serialize, TS)]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct MediaBehavior {
    #[serde(rename = "pauseOthers")]
    pub pause_others: bool,
    #[serde(rename = "blockedSessions")]
    pub blocked_sessions: Vec<String>,
}

/// Converts a WinRT `TimeSpan` (100ns units) to seconds.
#[cfg(windows)]
fn timespan_secs(ts: windows::Foundation::TimeSpan) -> f64 {
    ts.Duration as f64 / 10_000_000.0
}

/// 播放位置插值（秒）：SMTC `Position` 是「LastUpdatedTime 时刻」的采样值，
/// 播放中真实位置 = 采样值 + (now − LastUpdatedTime)。部分播放器（网易云
/// 音乐等）从不写 LastUpdatedTime（保持 0），裸相减会把整个 FILETIME（1601
/// 年起，~1.3e10 s）当成偏移加进来，进度显示成 "223914975:34" 这种天量。
/// 因此只在时间戳可信时插值：LastUpdatedTime > 0，且偏移落在 [0, 30 分钟]
/// （正常会话两次时间戳更新远小于此；超窗多为系统时钟前跳，见
/// [`timestamp_plausible`]），否则退回采样值本身。
fn interpolated_position_secs(raw_secs: f64, updated_100ns: i64, now_100ns: i64) -> f64 {
    if timestamp_plausible(updated_100ns, now_100ns) {
        raw_secs + (now_100ns - updated_100ns) as f64 / 10_000_000.0
    } else {
        raw_secs
    }
}

/// LastUpdatedTime 是否可信（>0 且偏移在 [0, 30 分钟]）——与
/// [`interpolated_position_secs`] 的插值前提同一口径。调用方据此区分
/// 「位置精确已知」与「只有陈旧采样可用」（后者见事件线程的单调地板）。
/// 上界 30 分钟而非一天：NTP 校时 / 时区跳变会让「now」向前突跳数分钟到
/// 一小时，插值把位置直接推到曲长末尾（进度条跳结尾，下个 timeline 事件
/// 才校正）。超窗的会话退回采样值 + 单调地板推进（网易云路径，行为正确）；
/// 正常会话两次时间戳更新间隔远小于 30 分钟，不受影响。
fn timestamp_plausible(updated_100ns: i64, now_100ns: i64) -> bool {
    const MAX_DELTA_100NS: i64 = 30 * 60 * 10_000_000;
    updated_100ns > 0 && (0..=MAX_DELTA_100NS).contains(&(now_100ns - updated_100ns))
}

/// 单调位置地板：同曲目连续播放中，采样值陈旧（播放器不随播放更新
/// Position，如网易云）时取「锚点 + 预期推进」；采样值自证新鲜（≥ 预期，
/// 播放器自更或时钟略快）时原样采信。绝不因校准把位置往回拽——回退只
/// 允许发生在 timeline 事件拍（seek/单曲循环回零，事件循环里显式放行）。
fn floored_position(prev_position: f64, playing_elapsed: f64, sampled: f64) -> f64 {
    let expected = prev_position + playing_elapsed;
    if sampled < expected {
        expected
    } else {
        sampled
    }
}

/// 当前时刻的 Windows FILETIME（100ns，1601-01-01 起），供 LastUpdatedTime
/// 插值换算（WinRT DateTime.UniversalTime 同一纪元）。
#[cfg(windows)]
fn win_now_100ns() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    let unix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as i64 / 100)
        .unwrap_or(0);
    unix + 116_444_736_000_000_000
}

#[cfg(windows)]
struct PlaybackSnapshot {
    playing: bool,
    position: f64,
    duration: f64,
    /// LastUpdatedTime 可信且插值已应用（见 [`playback_snapshot`]）。
    interpolated: bool,
    /// R4-09：timeline 读取是否成功。false 时 `position`/`duration` 无意义
    /// （此前直接返回 0.0，调用方按「曲长变了」发射出一帧 0/0，下一拍再翻
    /// 回来——200ms 级闪烁）。
    timeline_ok: bool,
}

//
#[cfg(windows)]
fn playback_snapshot(
    session: &windows::Media::Control::GlobalSystemMediaTransportControlsSession,
) -> PlaybackSnapshot {
    use windows::Media::Control::GlobalSystemMediaTransportControlsSessionPlaybackStatus;
    let playing = matches!(
        session.GetPlaybackInfo().map(|info| info.PlaybackStatus()),
        Ok(Ok(
            GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing
        ))
    );
    let Ok(timeline) = session.GetTimelineProperties() else {
        // R4-09：保留已读到的 playing；timeline 不可用时位置/曲长标记无效，
        // 由调用方决定沿用上一帧而不是发射 0。
        return PlaybackSnapshot {
            playing,
            position: 0.0,
            duration: 0.0,
            interpolated: false,
            timeline_ok: false,
        };
    };
    let mut position = timeline.Position().map(timespan_secs).unwrap_or(0.0);
    let mut interpolated = false;
    if playing {
        if let Ok(updated) = timeline.LastUpdatedTime() {
            interpolated = timestamp_plausible(updated.UniversalTime, win_now_100ns());
            if interpolated {
                position =
                    interpolated_position_secs(position, updated.UniversalTime, win_now_100ns());
            }
        }
    }
    let duration = timeline.EndTime().map(timespan_secs).unwrap_or(0.0);
    if duration > 0.0 {
        position = position.min(duration);
    }
    PlaybackSnapshot {
        playing,
        position,
        duration,
        interpolated,
        timeline_ok: true,
    }
}

/// 读取会话的传输控件能力位与循环/随机状态（读失败的位按 false/关处理，
/// 前端仅用于置灰展示，误灰好过误开）。
#[cfg(windows)]
fn read_controls(
    session: &windows::Media::Control::GlobalSystemMediaTransportControlsSession,
) -> MediaControls {
    use windows::Media::MediaPlaybackAutoRepeatMode;
    let mut c = MediaControls {
        repeat_mode: "off".into(),
        ..MediaControls::default()
    };
    let Ok(info) = session.GetPlaybackInfo() else {
        return c;
    };
    // IsShuffleEnabled/IsRepeatEnabled 挂在 Controls 对象上（WinRT 类型分布
    // 如此），AutoRepeatMode/IsShuffleActive 是可空 IReference，取 .Value()。
    if let Ok(ctl) = info.Controls() {
        c.play = ctl.IsPlayEnabled().unwrap_or(false);
        c.pause = ctl.IsPauseEnabled().unwrap_or(false);
        c.next = ctl.IsNextEnabled().unwrap_or(false);
        c.previous = ctl.IsPreviousEnabled().unwrap_or(false);
        c.seek = ctl.IsPlaybackPositionEnabled().unwrap_or(false);
        c.shuffle = ctl.IsShuffleEnabled().unwrap_or(false);
        c.repeat = ctl.IsRepeatEnabled().unwrap_or(false);
    }
    c.shuffle_active = info
        .IsShuffleActive()
        .ok()
        .and_then(|r| r.Value().ok())
        .unwrap_or(false);
    if let Ok(mode) = info.AutoRepeatMode().and_then(|r| r.Value()) {
        c.repeat_mode = match mode {
            MediaPlaybackAutoRepeatMode::Track => "one".into(),
            MediaPlaybackAutoRepeatMode::List => "all".into(),
            _ => "off".into(),
        };
    }
    c
}

//
#[cfg(windows)]
fn foreground_process_hint() -> Option<String> {
    use std::time::Instant;
    static CACHE: std::sync::OnceLock<Mutex<(Option<String>, Instant)>> =
        std::sync::OnceLock::new();
    let cell = CACHE
        .get_or_init(|| Mutex::new((None, Instant::now() - std::time::Duration::from_secs(3600))));
    let mut guard = cell.lock().unwrap_or_else(|p| p.into_inner());
    if guard.1.elapsed() < std::time::Duration::from_secs(1) {
        return guard.0.clone();
    }
    let fresh = foreground_process_hint_uncached();
    *guard = (fresh.clone(), Instant::now());
    fresh
}

#[cfg(windows)]
fn foreground_process_hint_uncached() -> Option<String> {
    let hwnd = crate::win_probe::foreground_hwnd()?;
    let pid = crate::win_probe::hwnd_pid(hwnd)?;
    pid_process_stem(pid)
}

//
#[cfg(windows)]
fn aumid_variants(aumid: &str) -> Vec<String> {
    aumid
        .split(['!', '.'])
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty() && !matches!(s.as_str(), "com" | "github" | "exe"))
        .collect()
}

/// 读取封面原始字节（≤8MB）。取色与 data URL 共用一次读取。
#[cfg(windows)]
fn thumbnail_bytes(
    props: &windows::Media::Control::GlobalSystemMediaTransportControlsSessionMediaProperties,
) -> Option<Vec<u8>> {
    use windows::Storage::Streams::DataReader;

    let reference = props.Thumbnail().ok()?;
    let stream = reference.OpenReadAsync().ok()?.join().ok()?;
    let size = stream.Size().ok()?;
    if size == 0 || size > 8 * 1024 * 1024 {
        return None;
    }
    let reader = DataReader::CreateDataReader(&stream).ok()?;
    let loaded = reader.LoadAsync(size as u32).ok()?.join().ok()?;
    let mut bytes = vec![0u8; loaded as usize];
    reader.ReadBytes(&mut bytes).ok()?;
    if bytes.is_empty() {
        return None;
    }
    Some(bytes)
}

/// 封面字节 → base64 data URL（按魔数判 MIME）。
fn thumb_data_url(bytes: &[u8]) -> String {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let mime = match bytes.get(0..4) {
        Some([0x89, b'P', b'N', b'G']) => "image/png",
        Some([0xff, 0xd8, 0xff, 0xe0]) | Some([0xff, 0xd8, 0xff, 0xe1]) => "image/jpeg",
        _ => "image/jpeg",
    };
    format!("data:{mime};base64,{}", STANDARD.encode(bytes))
}

/// Returns a snapshot of the active media session, or `None` when idle.
#[cfg(windows)]
pub fn get_system_media() -> Option<SystemMediaInfo> {
    with_com(|| {
        let session = active_session()?;
        let props = session.TryGetMediaPropertiesAsync().ok()?.join().ok()?;
        let title = props.Title().map(|s| s.to_string()).unwrap_or_default();
        let artist = props.Artist().map(|s| s.to_string()).unwrap_or_default();
        let album = props
            .AlbumTitle()
            .map(|s| s.to_string())
            .unwrap_or_default();
        // Decode the artwork (best-effort; failure just means no cover shown).
        // §4.3：同一份字节顺带取色（单条目缓存按参数去抖）。
        let thumb_bytes = thumbnail_bytes(&props);
        let thumb = thumb_bytes.as_deref().map(thumb_data_url);
        let palette = media_palette_for(&title, &artist, &album, thumb_bytes.as_deref());
        // R4-09：timeline 读失败时位置/曲长无效，拉式快照按 0 处理（一次性的
        // 全量快照，前端下一拍事件即校正），但 playing 取真实值。
        let PlaybackSnapshot {
            playing,
            mut position,
            duration,
            interpolated,
            ..
        } = playback_snapshot(&session);
        let controls = read_controls(&session);
        let aumid = session
            .SourceAppUserModelId()
            .map(|s| s.to_string())
            .unwrap_or_default();
        // 采样不可信（无 LastUpdatedTime 的播放器）时按看门线程台账外推，
        // 冷挂载首拉不从开播时刻的陈旧采样重新计时；台账不匹配（换曲/换
        // 会话/进程刚启动）保持裸采样。
        if !interpolated {
            if let Some(est) = ledger_position_for(&title, &artist, &album, &aumid, playing) {
                if est > position {
                    position = est;
                }
            }
            if duration > 0.0 {
                position = position.min(duration);
            }
        }

        // No meaningful content → treat as "no active media".
        if title.is_empty() && artist.is_empty() {
            return None;
        }
        Some(SystemMediaInfo {
            title,
            artist,
            album,
            playing,
            position,
            duration,
            thumb,
            palette: Some(palette),
            controls,
            aumid,
        })
    })
}

/// Sends a transport command to the active session. Returns `true` when a
/// session was reached (the await is best-effort).
#[cfg(windows)]
fn control_session(kind: MediaControl) -> bool {
    use windows::Media::MediaPlaybackAutoRepeatMode;
    with_com(|| {
        let session = active_session()?;
        let op = match kind {
            MediaControl::Play => session.TryPlayAsync(),
            MediaControl::Pause => session.TryPauseAsync(),
            //
            MediaControl::Toggle => session.TryTogglePlayPauseAsync(),
            MediaControl::Next => session.TrySkipNextAsync(),
            MediaControl::Previous => session.TrySkipPreviousAsync(),
            // SMTC 位置单位为 100ns；TryChangePlaybackPositionAsync 接受 i64。
            MediaControl::Seek(secs) => {
                session.TryChangePlaybackPositionAsync((secs.max(0.0) * 10_000_000.0) as i64)
            }
            // 随机开关：读当前态取反（IsShuffleActive 为可空 IReference）。
            MediaControl::Shuffle => {
                let active = session
                    .GetPlaybackInfo()
                    .ok()
                    .and_then(|info| info.IsShuffleActive().ok())
                    .and_then(|r| r.Value().ok())
                    .unwrap_or(false);
                session.TryChangeShuffleActiveAsync(!active)
            }
            // 循环关→列表→单曲→关。
            MediaControl::Repeat => {
                let current = session
                    .GetPlaybackInfo()
                    .ok()
                    .and_then(|info| info.AutoRepeatMode().ok())
                    .and_then(|r| r.Value().ok())
                    .unwrap_or(MediaPlaybackAutoRepeatMode::None);
                let next = match current {
                    MediaPlaybackAutoRepeatMode::List => MediaPlaybackAutoRepeatMode::Track,
                    MediaPlaybackAutoRepeatMode::Track => MediaPlaybackAutoRepeatMode::None,
                    _ => MediaPlaybackAutoRepeatMode::List,
                };
                session.TryChangeAutoRepeatModeAsync(next)
            }
        };
        op.ok()?.join().ok()?;
        Some(true)
    })
    .unwrap_or(false)
}

#[cfg(windows)]
#[derive(Clone, Copy)]
enum MediaControl {
    Play,
    Pause,
    Toggle,
    Next,
    Previous,
    /// 跳到指定秒（歌词行点击 seek / 进度条拖动用）。
    Seek(f64),
    Shuffle,
    Repeat,
}

#[cfg(not(windows))]
pub fn get_system_media() -> Option<SystemMediaInfo> {
    None
}

#[cfg(not(windows))]
fn control_session(_kind: MediaControl) -> bool {
    false
}

#[cfg(not(windows))]
#[derive(Clone, Copy)]
enum MediaControl {
    Play,
    Pause,
    Toggle,
    Next,
    Previous,
    Seek(f64),
    Shuffle,
    Repeat,
}

/* ------------------------------------------------------------------ */
/* 位置台账：拉式命令对无时间戳播放器的插值兜底                          */
/* ------------------------------------------------------------------ */

/// 看门线程维护的位置台账（最近一次发射/校准拍的同曲目真实位置锚点，
/// position 已过单调地板）。`get_system_media_info` 拉式命令在时间戳不可信
/// （无 LastUpdatedTime 的播放器——网易云等，采样值是开播/seek 时刻的静态
/// 陈值）时按它插值出接近真实的当前位置，组件冷挂载/热重载的首拉不至于
/// 从开播时刻重新计时。进程重启后台账清零，首拉仍可能偏旧（SMTC 对这类
/// 播放器不提供更多信息）。
struct PositionLedger {
    position: f64,
    at: std::time::Instant,
    playing: bool,
    title: String,
    artist: String,
    album: String,
    aumid: String,
}

static POSITION_LEDGER: Mutex<Option<PositionLedger>> = Mutex::new(None);

fn store_position_ledger(ledger: PositionLedger) {
    POSITION_LEDGER
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .replace(ledger);
}

fn clear_position_ledger() {
    POSITION_LEDGER
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .take();
}

/// 拉式命令的台账匹配与外推：同曲目、同会话且播放态一致才生效——在播按
/// 「锚点 + 流逝时间」外推，暂停冻结在锚点。
fn ledger_position_for(
    title: &str,
    artist: &str,
    album: &str,
    aumid: &str,
    playing: bool,
) -> Option<f64> {
    let guard = POSITION_LEDGER.lock().unwrap_or_else(|p| p.into_inner());
    let l = guard.as_ref()?;
    if l.playing != playing
        || l.title != title
        || l.artist != artist
        || l.album != album
        || (!l.aumid.is_empty() && !aumid.is_empty() && l.aumid != aumid)
    {
        return None;
    }
    Some(if l.playing {
        l.position + l.at.elapsed().as_secs_f64()
    } else {
        l.position
    })
}

/* ------------------------------------------------------------------ */
/* §4.8 SMTC 事件化：常驻事件线程，变化才 emit `media:snapshot`          */
/* ------------------------------------------------------------------ */

/// media:snapshot 只投给小组件层窗口：消费者是共享 useNowPlaying（音乐 /
/// 正在播放 / 沉浸页 / 迷你磁贴）与灵动岛 DockTakeover，全部挂在 widget-*
/// 桌面层。此前全局 emit 让设置窗/quick-note/taskbar-net 也陪着收整份
/// 快照——封面帧（thumb_changed）带整份 base64 data URL，可达数百 KB。
fn emit_snapshot(app: &tauri::AppHandle, payload: Option<MediaSnapshot>) {
    let _ = app.emit_filter("media:snapshot", payload, |win| match win {
        tauri::EventTarget::WebviewWindow { label }
        | tauri::EventTarget::Webview { label }
        | tauri::EventTarget::Window { label }
        | tauri::EventTarget::AnyLabel { label } => label.starts_with("widget-"),
        _ => false,
    });
}

#[cfg(windows)]
/// 反注册回调的装箱形态：`TokenGuard` 的 Drop 里取走并调用一次。
type UnregisterFn<O> = Box<dyn FnOnce(&O, i64)>;

/// 一对「被订阅对象 + WinRT 事件 token」的守卫（RM-10）：**Drop 时成对反
/// 注册**，正常路径与 panic 展开路径同一条清理逻辑。
///
/// 此前 `Registered` 只有「换会话」分支手工 `Remove*Changed`，manager 上的
/// `_sessions_token` 更是裸局部变量：事件回调里一次 panic 让
/// `media_event_loop` 展开、15s 后重入重新注册，manager/会话上就多留一组
/// 处理器（长跑应用里缓慢累积，跨线程回调也重复触发）。现在把 token 和它
/// 的反注册动作绑成一个值——只要它离开作用域（含 unwind）就会反注册。
#[cfg(windows)]
struct TokenGuard<O> {
    /// `Option` 只为在 Drop 里取走，保证恰好反注册一次。
    owner: Option<O>,
    token: i64,
    unregister: Option<UnregisterFn<O>>,
}

#[cfg(windows)]
impl<O> TokenGuard<O> {
    fn new(owner: O, token: i64, unregister: impl FnOnce(&O, i64) + 'static) -> Self {
        Self {
            owner: Some(owner),
            token,
            unregister: Some(Box::new(unregister)),
        }
    }

    /// 被订阅的对象（Drop 前恒为 Some；用于「同 AUMID 是否同一会话对象」比对）。
    fn owner(&self) -> Option<&O> {
        self.owner.as_ref()
    }
}

#[cfg(windows)]
impl<O> Drop for TokenGuard<O> {
    fn drop(&mut self) {
        if let (Some(owner), Some(unregister)) = (self.owner.take(), self.unregister.take()) {
            unregister(&owner, self.token);
        }
    }
}

/// 启动媒体事件监视线程（lib.rs setup 调用一次）。线程内自愈：WinRT 错误或
/// panic 后延迟 15s 重试，前端最坏退回事件前的状态（首拉快照冻结），不会
/// 崩溃进程。
pub fn start_media_event_watcher(app: tauri::AppHandle) {
    // RUST-7（第九轮审查）：SMTC 事件循环线程 spawn 失败此前被 .ok() 静默
    // 吞掉——媒体信息（正在播放/灵动岛）将停在初始快照且无痕。
    if let Err(e) = std::thread::Builder::new()
        .name("media-events".into())
        .spawn(move || {
            // F8（启动时序）：先从设置镜像加载持久化的行为偏好，填满运行期
            // 静态——前端 useMediaPrefsSync 要等 settings store 水合 + effect
            // 推送，此前约一秒窗口内黑名单不过滤/独占播放不生效。镜像不可读
            // （DB 未就绪等）保持默认，前端推送随后覆盖。
            #[cfg(windows)]
            load_behavior_from_mirror(&app);
            loop {
                #[cfg(windows)]
                {
                    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        media_event_loop(&app)
                    }));
                    match r {
                        Err(p) => {
                            let msg = p
                                .downcast_ref::<&str>()
                                .map(|s| s.to_string())
                                .or_else(|| p.downcast_ref::<String>().cloned())
                                .unwrap_or_else(|| "unknown".into());
                            log::error!("media event watcher panicked: {msg}; retry in 15s");
                            std::thread::sleep(Duration::from_secs(15));
                        }
                        Ok(Err(e)) => {
                            log::warn!("media event watcher error: {e}; retry in 15s");
                            std::thread::sleep(Duration::from_secs(15));
                        }
                        Ok(Ok(())) => return,
                    }
                }
                #[cfg(not(windows))]
                {
                    let _ = &app;
                    return;
                }
            }
        })
    {
        log::error!("media: spawn SMTC 事件循环线程失败: {e}（媒体信息将不可用）");
    }
}

/// F8：从设置镜像（app:settings:v1）读取 general.media 的行为偏好填满
/// 运行期静态。形状与前端 settings-store 的持久化结构一致：
/// `general.media.{pauseOthers, blockedSessions}`。
#[cfg(windows)]
fn load_behavior_from_mirror(app: &tauri::AppHandle) {
    let media = crate::settings_mirror::view(app).general.media;
    if let Some(pause) = media.pause_others {
        PAUSE_OTHERS.store(pause, Ordering::Relaxed);
    }
    if let Some(list) = media.blocked_sessions {
        let blocked = list
            .into_iter()
            .filter(|s| !s.trim().is_empty())
            .collect::<Vec<_>>();
        *BLOCKED_SESSIONS.lock().unwrap_or_else(|p| p.into_inner()) = blocked;
    }
}

#[cfg(windows)]
fn media_event_loop(app: &tauri::AppHandle) -> windows::core::Result<()> {
    use windows::Foundation::TypedEventHandler;
    use windows::Media::Control::GlobalSystemMediaTransportControlsSession as SmtcSession;
    use windows::Media::Control::GlobalSystemMediaTransportControlsSessionManager;
    // MTA：事件回调由 RPC 线程池派发（无需消息泵），本线程只负责建快照与
    // emit——WinRT 对象非 Send，全部留在本线程，回调里只置脏标志。
    let _com = crate::win_com::enter(crate::win_com::Apartment::Mta)
        .ok_or_else(|| windows::core::Error::from_hresult(windows::Win32::Foundation::E_FAIL))?;

    let manager: GlobalSystemMediaTransportControlsSessionManager =
        GlobalSystemMediaTransportControlsSessionManager::RequestAsync()?.join()?;

    // 事件脏标志：回调（RPC 线程）置位，本线程消费。
    let props_dirty = Arc::new(AtomicBool::new(true));
    let timeline_dirty = Arc::new(AtomicBool::new(true));
    let play_dirty = Arc::new(AtomicBool::new(true));
    let sessions_dirty = Arc::new(AtomicBool::new(true));

    let sd = sessions_dirty.clone();
    // RM-10：SessionsChanged 的 token 也交给守卫——`media_event_loop` 无论
    // 正常返回、`?` 早退还是 panic 展开，离开作用域即 `RemoveSessionsChanged`。
    let _sessions_sub = TokenGuard::new(
        manager.clone(),
        manager.SessionsChanged(&TypedEventHandler::new(move |_, _| {
            sd.store(true, Ordering::Release);
            Ok(())
        }))?,
        |m, token| {
            let _ = m.RemoveSessionsChanged(token);
        },
    );

    /// 已注册事件的活动会话。三个事件的 token 由 [`TokenGuard`] 持有：换会话
    /// 或线程退出/展开时 drop 即逐个反注册（RM-10）。
    struct Registered {
        aumid: String,
        /// props / timeline / play 三个事件守卫（只靠 Drop 起作用，故 `_` 前缀）。
        _subs: [TokenGuard<SmtcSession>; 3],
    }
    let mut registered: Option<Registered> = None;

    // 非选中会话的 PlaybackInfoChanged 订阅（aumid → 会话+token 守卫）：后台
    // 会话开播/暂停时立即置 sessions_dirty 唤醒 resolve。只靠 1s 兜底轮询
    // 的话，切换播放源（Spotify ↔ 浏览器）最慢要等满 1s 才被看见。
    // RM-10：值类型换成守卫——整表 clear / 单条 remove 都自动反注册。
    let mut extra_subs: std::collections::HashMap<String, TokenGuard<SmtcSession>> =
        std::collections::HashMap::new();

    // 上一轮 resolve 的在播会话集合（独占播放的「新开播」判定基准）。
    let mut prev_playing: Vec<String> = Vec::new();
    // media:sessions 上一帧签名（会话列表/播放态/黑名单/锁定项变化才重发）。
    let mut last_sessions_sig: Option<String> = None;

    // 快照状态：属性缓存（含封面字节/data URL/取色）只在 props 脏时重建。
    let mut cached_title = String::new();
    let mut cached_artist = String::new();
    let mut cached_album = String::new();
    let mut cached_thumb_bytes: Option<Vec<u8>> = None;
    let mut cached_thumb: Option<String> = None;
    let mut last_emit: Option<MediaSnapshot> = None;
    let mut last_emitted_palette: Option<MediaPalette> = None;
    let mut last_emit_at = std::time::Instant::now();
    let mut last_resolve = std::time::Instant::now();
    let mut idle_emitted = false;
    // props 读取连续失败计数（P3 重试上限）：瞬时失败回置脏标记 200ms 后重试，
    // 连续失败（会话已死等持久错误）到 5 次后放弃，避免 200ms 永久重试风暴。
    let mut props_fail_streak = 0u32;
    // R4-3：镜像对账节拍。media watcher 是五个镜像消费者里唯一没有「变更
    // 唤醒 + 周期兜底」的——行为偏好（独占播放/黑名单）的运行期更新完全依赖
    // 前端 IPC 推送，推送失败被前端 .catch 吞掉后 Rust 停留旧值直到重启；
    // 启动窗口期（store 水合前 effect 先推默认值）还会覆盖镜像加载的初值。
    // 这里按 30s 周期重读镜像（read_json 单次 SQLite 读，廉价），与前端挂载
    // 对账互补，两条更新通道任一存活即收敛。
    // 备案（ZR，第六轮终审）：30s 重读与设置窗镜像落库（saveSettings →
    // set_setting）存在竞争窗口——tick 恰落在「前端已推新值、镜像未落库」
    // 间隙时会把运行期静态瞬时回退到旧值，≤30s 后下一拍自愈；前端对账
    // 重推只在 effect 重跑时触发不覆盖该窗口。概率极低、自愈确定，接受。
    let mut last_mirror_check = std::time::Instant::now();

    loop {
        std::thread::sleep(Duration::from_millis(200));

        if last_mirror_check.elapsed() >= Duration::from_secs(30) {
            last_mirror_check = std::time::Instant::now();
            load_behavior_from_mirror(app);
        }

        let resolve_due = sessions_dirty.load(Ordering::Acquire)
            || last_resolve.elapsed() >= Duration::from_secs(1);
        if !resolve_due {
            continue;
        }
        last_resolve = std::time::Instant::now();
        // 脏标记照旧清掉（它负责唤醒本拍 resolve）；R4-10 后不再参与「选中会话
        // 是否换了」的判定——分页与独占播放各自从下面的共享枚举取真值。
        sessions_dirty.store(false, Ordering::Release);

        // 单次枚举共享：本拍的选择（pick）、订阅同步/独占播放、会话分页事件
        // （media:sessions）都吃这一份 (session, aumid, playing)——此前
        // pick_session 与下方同步块各自 GetSessions + 逐会话 GetPlaybackInfo，
        // 稳态下每秒两次全量枚举。
        let entries = enumerate_sessions(&manager);
        emit_sessions_page_if_changed(app, &entries, &mut last_sessions_sig);
        let picked = pick_session(&entries);
        let Some(session) = picked else {
            // RM-10：守卫随 Registered 一起 drop，三个事件逐个反注册；
            // extra_subs 整表清空同样由守卫反注册非选中会话的订阅。
            registered = None;
            extra_subs.clear();
            if !idle_emitted {
                idle_emitted = true;
                last_emit = None;
                clear_position_ledger();
                emit_snapshot(app, None);
            }
            // 无会话时降低解析频率：靠 SessionsChanged 事件唤醒。
            std::thread::sleep(Duration::from_secs(2));
            sessions_dirty.store(true, Ordering::Release);
            continue;
        };

        let aumid = session
            .SourceAppUserModelId()
            .map(|s| s.to_string())
            .unwrap_or_default();
        // R4-10：只有**选中会话真的换了**才重订阅 + 强制全量重读。此前条件里
        // 还并了 `sessions_changed`——任一非选中会话的 PlaybackInfoChanged 都会
        // 置 sessions_dirty，于是每拍（非选中会话暂停/播放时）都走 registered=
        // None + 三次 COM 重订阅 + props/timeline/play 三脏标记，白做一轮
        // 封面重读与取色比对。sessions_changed 只影响会话分页（见
        // `emit_sessions_page_if_changed` 与下面的独占播放块），与本会话订阅无关。
        let session_changed = registered
            .as_ref()
            .map(|r| r.aumid != aumid)
            .unwrap_or(true);
        if session_changed {
            // RM-10：旧会话的三个订阅随 Registered 的 drop 成对反注册
            // （此前是一段手工 Remove*Changed，panic 展开时完全走不到）。
            registered = None;
            // 三次注册各自包成 TokenGuard：任一 `?` 失败即由已建好的守卫
            // 反注册，`partial` 手工登记/回滚的那套簿记随之退役。
            let reg = (|| -> windows::core::Result<[TokenGuard<SmtcSession>; 3]> {
                let pd = props_dirty.clone();
                let props =
                    session.MediaPropertiesChanged(&TypedEventHandler::new(move |_, _| {
                        pd.store(true, Ordering::Release);
                        Ok(())
                    }))?;
                let props = TokenGuard::new(session.clone(), props, |s, t| {
                    let _ = s.RemoveMediaPropertiesChanged(t);
                });
                let td = timeline_dirty.clone();
                let timeline =
                    session.TimelinePropertiesChanged(&TypedEventHandler::new(move |_, _| {
                        td.store(true, Ordering::Release);
                        Ok(())
                    }))?;
                let timeline = TokenGuard::new(session.clone(), timeline, |s, t| {
                    let _ = s.RemoveTimelinePropertiesChanged(t);
                });
                let pl = play_dirty.clone();
                let play = session.PlaybackInfoChanged(&TypedEventHandler::new(move |_, _| {
                    pl.store(true, Ordering::Release);
                    Ok(())
                }))?;
                let play = TokenGuard::new(session.clone(), play, |s, t| {
                    let _ = s.RemovePlaybackInfoChanged(t);
                });
                Ok([props, timeline, play])
            })();
            match reg {
                Ok(subs) => {
                    registered = Some(Registered {
                        aumid: aumid.clone(),
                        _subs: subs,
                    })
                }
                Err(e) => {
                    // 已成功的 token 已由守卫在 `?` 早退时反注册，session 上
                    // 不留孤儿订阅。
                    log::warn!("media session subscribe failed (retry next resolve): {e}");
                    // 下一轮 resolve 重试；期间靠 1s 兜底轮询保持快照可用。
                    std::thread::sleep(Duration::from_millis(500));
                    continue;
                }
            }
            // 新会话：强制全量快照（含封面）。
            props_dirty.store(true, Ordering::Release);
            timeline_dirty.store(true, Ordering::Release);
            play_dirty.store(true, Ordering::Release);
            idle_emitted = false;
        }

        // --- 全会话 PlaybackInfoChanged 订阅同步：多余的注销、缺失的补上；
        // 顺带从本拍共享枚举取各会话播放态，供独占播放（W-131）使用 ---
        let mut playing_now: Vec<String> = Vec::new();
        {
            let picked_aumid = registered.as_ref().map(|r| r.aumid.clone());
            let wanted: Vec<(
                String,
                windows::Media::Control::GlobalSystemMediaTransportControlsSession,
                bool,
            )> = entries
                .iter()
                // AUMID 读取失败（空串）的会话不参与订阅/独占播放（与原实现
                // 的 Ok(a) 过滤同口径）。
                .filter(|(_, aumid, _)| !aumid.is_empty())
                .map(|(s, aumid, playing)| {
                    if *playing && !is_blocked(aumid) {
                        playing_now.push(aumid.clone());
                    }
                    (aumid.clone(), s.clone(), *playing)
                })
                .collect();
            // 订阅去重按「AUMID + COM 对象身份」双重判断：仅按 AUMID 会让
            // 同应用重启（同一 AUMID、新会话对象）沿用旧对象的死订阅，新会话
            // 永远等不到事件。IUnknown 指针即 WinRT 对象身份。
            fn session_identity(
                s: &windows::Media::Control::GlobalSystemMediaTransportControlsSession,
            ) -> *mut std::ffi::c_void {
                use windows::core::Interface;
                s.cast::<windows::core::IUnknown>()
                    .map(|u| u.as_raw())
                    .unwrap_or(std::ptr::null_mut())
            }
            // P2：丢条目前必须先反注册 WinRT 事件——token 从 Map 里丢掉
            // ≠ 退订（注册仍挂在会话对象上）；选中↔非选中每切换一轮就在长命
            // 会话上累积一个 PlaybackInfoChanged 处理器。按 key 两步走，避免
            // 具名 token 类型。
            let drop_keys: Vec<String> = extra_subs
                .keys()
                .filter(|k| {
                    let Some(v) = extra_subs.get(*k) else {
                        return false;
                    };
                    // P3-09：keep 条件此前写反——它只在「键恰好是选中会话且身份
                    // 匹配」时保留，于是每一轮把**全部**非选中订阅都拆掉，紧接着
                    // 下面又重新订阅（每秒 2 次 COM 调用 + 事件空窗）。正确判据：
                    //  - 选中会话的键由主路径持有，这里一律丢；
                    //  - 其余键只要本轮 wanted 里仍有**同对象身份**的会话就保留。
                    if Some(k.as_str()) == picked_aumid.as_deref() {
                        return true;
                    }
                    !wanted.iter().any(|(a, s, _)| {
                        a == *k
                            && v.owner()
                                .is_some_and(|o| session_identity(o) == session_identity(s))
                    })
                })
                .cloned()
                .collect();
            // RM-10：移除即反注册——守卫 drop 时调 RemovePlaybackInfoChanged。
            for k in drop_keys {
                let _ = extra_subs.remove(&k);
            }
            for (aumid, session, _) in &wanted {
                if Some(aumid) == picked_aumid.as_ref() {
                    continue;
                }
                if let Some(old) = extra_subs.get(aumid) {
                    if old
                        .owner()
                        .is_some_and(|o| session_identity(o) == session_identity(session))
                    {
                        continue;
                    }
                    // 同 AUMID 的新会话对象：换绑（旧守卫 drop 时反注册旧 token）。
                    let _ = extra_subs.remove(aumid);
                }
                let sd = sessions_dirty.clone();
                if let Ok(token) =
                    session.PlaybackInfoChanged(&TypedEventHandler::new(move |_, _| {
                        sd.store(true, Ordering::Release);
                        Ok(())
                    }))
                {
                    let sub = TokenGuard::new(session.clone(), token, |s, t| {
                        let _ = s.RemovePlaybackInfoChanged(t);
                    });
                    extra_subs.insert(aumid.clone(), sub);
                }
            }

            //
            if pause_others_enabled() {
                let started: Vec<&String> = playing_now
                    .iter()
                    .filter(|a| !prev_playing.iter().any(|p| p == *a))
                    .collect();
                if let Some(survivor) = started.first() {
                    for (a, session, playing) in &wanted {
                        if !playing || a == *survivor || is_blocked(a) {
                            continue;
                        }
                        let _ = session.TryPauseAsync().and_then(|op| op.join());
                    }
                }
            }
            prev_playing = playing_now.clone();
        }

        let props_now = props_dirty.swap(false, Ordering::AcqRel);
        let timeline_now = timeline_dirty.swap(false, Ordering::AcqRel);
        let play_now = play_dirty.swap(false, Ordering::AcqRel);
        // 校准节拍：播放中每 ~5s 复核一次位置漂移；暂停/空闲不校准。
        let playing_before = last_emit.as_ref().map(|s| s.playing).unwrap_or(false);
        let calib_due = playing_before && last_emit_at.elapsed() >= Duration::from_secs(5);
        if !props_now && !timeline_now && !play_now && !calib_due {
            continue;
        }

        // --- 组快照（全部在本线程，WinRT 对象不跨线程） ---
        let mut thumb_changed = false;
        let mut palette_field: Option<MediaPalette> = None;
        // R4-12：本拍属性是否读失败（标题/封面仍是上一首的）。
        let mut props_stale = false;
        if props_now {
            // 属性读取失败（会话恰好被关闭/挂起等瞬时 WinRT 错误）只跳过本帧：
            // props 脏标记已被取走，下一个属性事件或 1s 兜底 resolve 会重读。
            // 此前 `?` 直接把错误抛出循环，整循环拆毁 + 15s 重建，期间快照冻结。
            match session.TryGetMediaPropertiesAsync() {
                Ok(op) => match op.join() {
                    Ok(props) => {
                        let title = props.Title().map(|s| s.to_string()).unwrap_or_default();
                        let artist = props.Artist().map(|s| s.to_string()).unwrap_or_default();
                        let album = props
                            .AlbumTitle()
                            .map(|s| s.to_string())
                            .unwrap_or_default();
                        let thumb_bytes = thumbnail_bytes(&props);
                        // 同参数去抖：曲目未变且封面字节相同 → 不标记 thumb_changed，
                        // 不重发封面也不重算取色。
                        let track_same = title == cached_title
                            && artist == cached_artist
                            && album == cached_album;
                        let thumb_same = thumb_bytes == cached_thumb_bytes;
                        if !(track_same && thumb_same) {
                            thumb_changed = true;
                            // §4.3 封面取色：仅在此拍重算（缓存按参数去抖），值与上次
                            // 下发相同则不携带（palette_field=None，前端沿用）。
                            let palette =
                                media_palette_for(&title, &artist, &album, thumb_bytes.as_deref());
                            if last_emitted_palette.as_ref() != Some(&palette) {
                                last_emitted_palette = Some(palette.clone());
                                palette_field = Some(palette);
                            }
                            cached_thumb = thumb_bytes.as_deref().map(thumb_data_url);
                        }
                        cached_title = title;
                        cached_artist = artist;
                        cached_album = album;
                        cached_thumb_bytes = thumb_bytes;
                        props_fail_streak = 0;
                    }
                    // P3：读取失败时脏标记已被 swap 走，而「下一个属性事件」
                    // 可能要等下次换曲才来、1s 兜底 resolve 在会话未变时不重置
                    // 它——标题/封面会滞留到下一曲。失败回置脏标记在下一 200ms
                    // tick 重试，连续 5 次失败（持久错误）放弃。
                    Err(e) => {
                        props_stale = true;
                        props_fail_streak += 1;
                        if props_fail_streak >= 5 {
                            log::warn!("media props read failed {props_fail_streak}x (give up until next event): {e}");
                        } else {
                            log::warn!("media props read failed (retry next tick): {e}");
                            props_dirty.store(true, Ordering::Release);
                        }
                    }
                },
                Err(e) => {
                    props_stale = true;
                    props_fail_streak += 1;
                    if props_fail_streak >= 5 {
                        log::warn!("media props request failed {props_fail_streak}x (give up until next event): {e}");
                    } else {
                        log::warn!("media props request failed (retry next tick): {e}");
                        props_dirty.store(true, Ordering::Release);
                    }
                }
            }
        }

        // R4-12：换会话当拍属性读失败——标题/封面还是上一首的，而 timeline
        // 已是新会话的（曲长不同）。此时若照常发射，前端会收到「旧标题 + 新
        // 曲长」的错配帧。放弃这一拍（脏标记已回置，下一拍 ≤1s 内重试；
        // 连续 5 次仍失败则不再等待，避免持久错误把快照永久冻住）。
        if props_stale && session_changed && props_fail_streak < 5 {
            continue;
        }

        // 位置含 LastUpdatedTime 插值（真实实时位置），随 playback 状态变化
        // 都会重读；controls 同步读取，变化并入发射判定。
        let snap = playback_snapshot(&session);
        let playing = snap.playing;
        let interpolated = snap.interpolated;
        let (mut position, mut duration) = (snap.position, snap.duration);
        // R4-09：timeline 读失败（会话刚挂起/被接管）时 `position`/`duration`
        // 是 0——不能直接发射：`prev.duration != duration` 会让前端收到一帧
        // 曲长/位置归零的快照，下一拍再翻回来。沿用上一帧的曲长与位置，
        // timeline 恢复后下一拍自然校正。
        if !snap.timeline_ok {
            if let Some(prev) = &last_emit {
                position = prev.position;
                duration = prev.duration;
            }
        }
        let controls = read_controls(&session);

        // 无有效内容视同空闲。
        if cached_title.is_empty() && cached_artist.is_empty() {
            if !idle_emitted {
                idle_emitted = true;
                last_emit = None;
                clear_position_ledger();
                emit_snapshot(app, None);
            }
            continue;
        }
        idle_emitted = false;

        // --- 单调位置地板（网易云回跳修复）：不写 LastUpdatedTime 的播放
        // 器，采样 Position 在播放期间是陈旧静态值（只在开播/暂停/seek/换曲
        // 那拍更新一次），拿它做 >1s 漂移校准会把前端锚点每 ~5s 拽回旧采样
        // ——进度条表现为「播几秒就回跳重新计时」。同曲目连续播放、且本拍
        // 无 timeline 事件时，位置过单调地板取「锚点 + 预期推进」；timeline
        // 事件拍（seek/单曲循环回零，采样自证新鲜）与换曲拍（元数据/曲长
        // 变化）放行裸采样，合法回退不受影响。时间戳可信（interpolated）的
        // 会话位置精确已知，无需地板。 ---
        if playing && !interpolated && !timeline_now {
            if let Some(prev) = &last_emit {
                let same_track = prev.title == cached_title
                    && prev.artist == cached_artist
                    && prev.album == cached_album
                    && (prev.duration - duration).abs() < 0.5;
                if same_track && prev.playing {
                    position = floored_position(
                        prev.position,
                        last_emit_at.elapsed().as_secs_f64(),
                        position,
                    );
                }
            }
        }

        // --- 发射判定：内容/播放态/能力位/封面变化必发；否则仅漂移 >1s 时校准 ---
        let should_emit = match &last_emit {
            None => true,
            Some(prev) => {
                let meta_changed = prev.title != cached_title
                    || prev.artist != cached_artist
                    || prev.album != cached_album
                    || prev.playing != playing
                    || prev.duration != duration
                    || prev.controls != controls
                    // R4-2：aumid 也参与发射判定——两个应用先后播完全相同的曲目
                    // （同标题/时长/进度）时快照不重发，前端 aumid 陈旧会让滚轮
                    // 应用音量/「打开播放器」指向旧应用。
                    || prev.aumid != aumid;
                let drift = if prev.playing {
                    (position - (prev.position + last_emit_at.elapsed().as_secs_f64())).abs()
                } else {
                    (position - prev.position).abs()
                };
                meta_changed || thumb_changed || drift > 1.0
            }
        };
        if should_emit {
            // 首拍（last_emit 为 None）仍带全量封面：刚挂载的订阅窗口靠它建底。
            let last_emit_is_first = last_emit.is_none();
            let snap = MediaSnapshot {
                title: cached_title.clone(),
                artist: cached_artist.clone(),
                album: cached_album.clone(),
                playing,
                position,
                duration,
                thumb_changed,
                // P2：增量协议语义——封面只在 thumb_changed 那拍（或会话首拍，
                // 供刚挂载的订阅窗口建底）随包下发（数百 KB base64）；其余拍
                // thumb 为 null（此前恒带缓存封面，每次 seek/暂停/漂移校准都
                // 整份序列化并投给全部窗口）。
                thumb: if thumb_changed || last_emit_is_first {
                    cached_thumb.clone()
                } else {
                    None
                },
                palette: palette_field,
                controls: controls.clone(),
                aumid: aumid.clone(),
            };
            last_emit_at = std::time::Instant::now();
            last_emit = Some(snap.clone());
            emit_snapshot(app, Some(snap));
        }
        if calib_due {
            // 只刷新校准基准（不发事件），避免漂移窗口越滚越大。
            last_emit_at = std::time::Instant::now();
            if let Some(prev) = last_emit.as_mut() {
                prev.position = position;
            }
        }
        // 记位置台账（发射拍与校准拍都会走到；position 已过地板，是该拍
        // 模型下的真实位置），供拉式命令对无时间戳播放器做冷挂载插值。
        store_position_ledger(PositionLedger {
            position,
            at: std::time::Instant::now(),
            playing,
            title: cached_title.clone(),
            artist: cached_artist.clone(),
            album: cached_album.clone(),
            aumid: aumid.clone(),
        });
    }
}

/// Tauri command: return the system-wide now-playing track, if any.
/// The MusicWidget polls this every second; every WinRT call here blocks on
/// `.join()` (up to seconds when the owning app is suspended), so the work is
/// spawned to the blocking pool instead of squatting on an async worker.
/// C-7 窗口闸门：读路径回传正在播放曲目（用户内容），与通知历史同口径——
/// web-preview 等最低信任级 webview 一律按「无会话」应答（调用方均位于
/// widget-* 可信窗口，功能不受影响）。
#[tauri::command]
pub async fn get_system_media_info(window: tauri::Window) -> Option<SystemMediaInfo> {
    if !crate::trusted_window(window.label()) {
        return None;
    }
    // 第四轮候选 09：并入 [`blocking_msg`] 单一入口；本命令线上形状是
    // `Option`（JoinError 历来按「无会话」= null），故 `.ok().flatten()`
    // 保持原样，不新增错误分支。
    blocking_msg(|| Ok::<_, String>(get_system_media()))
        .await
        .ok()
        .flatten()
}

/// Tauri command: send a transport control (play/pause/toggle/next/previous/
/// seek/shuffle/repeat)。`seek` 需带 `position`（秒）；`shuffle`/`repeat` 是
/// 开关式动作（读当前态取反/循环），其余动作忽略该参数。
#[tauri::command]
pub async fn control_system_media(
    window: tauri::Window,
    action: String,
    position: Option<f64>,
) -> Result<bool, String> {
    // 窗口闸门：传输控制是真实系统副作用，与 pomodoro_media_* 同标准；
    // 拒绝走 Err（M2 统一语义）。
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    let kind = match action.as_str() {
        "play" => MediaControl::Play,
        "pause" => MediaControl::Pause,
        "toggle" => MediaControl::Toggle,
        "next" => MediaControl::Next,
        "previous" => MediaControl::Previous,
        "seek" => MediaControl::Seek(position.unwrap_or(0.0)),
        "shuffle" => MediaControl::Shuffle,
        "repeat" => MediaControl::Repeat,
        _ => return Ok(false),
    };
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]；JoinError 历来按「无控制
    // 结果」= false 应答，`.unwrap_or(false)` 保持该形状不变。
    Ok(blocking_msg(move || Ok::<_, String>(control_session(kind)))
        .await
        .unwrap_or(false))
}

//
#[cfg(windows)]
fn friendly_session_name(aumid: &str) -> String {
    use std::collections::HashMap;
    use std::sync::Mutex;
    static CACHE: std::sync::OnceLock<Mutex<HashMap<String, String>>> = std::sync::OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(name) = cache.lock().unwrap_or_else(|p| p.into_inner()).get(aumid) {
        return name.clone();
    }

    let resolved = (|| -> Option<String> {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let display = hkcu
            .open_subkey(format!(r"Software\Classes\AppUserModelId\{aumid}"))
            .and_then(|k| k.get_value::<String, _>("DisplayName"))
            .ok()
            .filter(|s| !s.trim().is_empty());
        if display.is_some() {
            return display;
        }
        let (pkg, _app) = aumid.split_once('!')?;
        let base = pkg.split('_').next()?.trim();
        if base.is_empty() {
            return None;
        }
        let stripped = base.strip_prefix("Microsoft.").unwrap_or(base);
        Some(stripped.to_string())
    })()
    .unwrap_or_else(|| aumid.rsplit('!').next().unwrap_or(aumid).to_string());

    cache
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(aumid.to_string(), resolved.clone());
    resolved
}

#[cfg(windows)]
fn list_sessions() -> Vec<MediaSessionInfo> {
    use windows::Media::Control::GlobalSystemMediaTransportControlsSessionManager;
    with_com(|| {
        let manager = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
            .ok()?
            .join()
            .ok()?;
        Some(compose_sessions_page(&enumerate_sessions(&manager)).sessions)
    })
    .unwrap_or_default()
}

/// 从枚举条目组会话分页（拉式命令与 media:sessions 事件同一口径）：
/// 应用名走 friendly_session_name（进程内缓存），黑名单态即时读取。
#[cfg(windows)]
fn compose_sessions_page(entries: &[SessionEntry]) -> MediaSessionsPage {
    MediaSessionsPage {
        sessions: entries
            .iter()
            .filter(|(_, aumid, _)| !aumid.is_empty())
            .map(|(_, aumid, playing)| MediaSessionInfo {
                name: friendly_session_name(aumid),
                id: aumid.clone(),
                playing: *playing,
                blocked: is_blocked(aumid),
            })
            .collect(),
        selected_id: selected_session_id(),
    }
}

/// F11（会话列表事件化）：会话列表/播放态/黑名单/锁定项变化时向小组件层
/// 窗口 emit `media:sessions`（签名去抖，内容不变不重发）——替代前端每 3s
/// 的 get_media_sessions_page 轮询；事件线程每拍本就枚举全量会话，知识复用。
#[cfg(windows)]
fn emit_sessions_page_if_changed(
    app: &tauri::AppHandle,
    entries: &[SessionEntry],
    last_sig: &mut Option<String>,
) {
    let page = compose_sessions_page(entries);
    let sig = format!(
        "{:?}|{:?}",
        page.sessions
            .iter()
            .map(|s| (&s.id, s.playing, s.blocked))
            .collect::<Vec<_>>(),
        page.selected_id
    );
    if last_sig.as_deref() == Some(sig.as_str()) {
        return;
    }
    *last_sig = Some(sig);
    // R4-10：投递目标扩到设置窗——常规页「媒体行为」分区（全局开关 + 黑名单
    // 维护）消费同一份会话分页；仍不含 quick-note/taskbar-net 等最低信任层。
    let _ = app.emit_filter("media:sessions", page, |win| match win {
        tauri::EventTarget::WebviewWindow { label }
        | tauri::EventTarget::Webview { label }
        | tauri::EventTarget::Window { label }
        | tauri::EventTarget::AnyLabel { label } => {
            label.starts_with("widget-") || label == "settings"
        }
        _ => false,
    });
}

#[cfg(not(windows))]
fn list_sessions() -> Vec<MediaSessionInfo> {
    Vec::new()
}

/// Tauri command: W-123 枚举当前可用的媒体会话（应用）。
#[tauri::command]
pub async fn list_media_sessions(window: tauri::Window) -> Vec<MediaSessionInfo> {
    // 隐私闸门（S4）：媒体会话名（正在听什么 / 用什么应用）属敏感枚举面。
    if !crate::trusted_window(window.label()) {
        return Vec::new();
    }
    // 第四轮候选 09：并入 [`blocking_msg`] 单一入口；JoinError 仍按空表应答。
    blocking_msg(|| Ok::<_, String>(list_sessions()))
        .await
        .unwrap_or_default()
}

/// Tauri command: W-123 锁定/解锁媒体会话。`id = None` 恢复自动模式。
#[tauri::command]
pub fn select_media_session(window: tauri::Window, id: Option<String>) -> Result<(), String> {
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    // R7（审计）：写锁中毒时静默丢弃选择会让"锁定会话"永远不生效。
    let mut guard = SELECTED_SESSION.write().unwrap_or_else(|p| p.into_inner());
    *guard = id.filter(|s| !s.is_empty());
    Ok(())
}

/// 合并载荷：会话列表 + 当前锁定 id（前端 3s 轮询单命令单往返）。
#[derive(Clone, Debug, Serialize)]
pub struct MediaSessionsPage {
    pub sessions: Vec<MediaSessionInfo>,
    pub selected_id: Option<String>,
}

/// Tauri command: 一次往返返回会话列表与锁定 id——此前前端轮询器每 3s 发
/// list_media_sessions + get_selected_media_session 两条 IPC。
#[tauri::command]
pub async fn get_media_sessions_page(window: tauri::Window) -> MediaSessionsPage {
    // R4-11：整条命令按同族闸门（trusted_window）收口。此前只在
    // list_media_sessions 内拦列表，`selected_id` 直出——注入的低信任窗
    // （snip / taskbar-net）仍能拿到用户锁定的会话 AUMID，与
    // get_selected_media_session 的闸门也不一致。
    if !crate::trusted_window(window.label()) {
        return MediaSessionsPage {
            sessions: Vec::new(),
            selected_id: None,
        };
    }
    MediaSessionsPage {
        sessions: list_media_sessions(window).await,
        selected_id: selected_session_id(),
    }
}

/// Tauri command: W-131 写入媒体监控行为偏好（前端 settings.general.media
/// 变更时推送；持久化在前端设置层，Rust 只保存运行期副本）。
#[tauri::command]
pub fn set_media_behavior(
    window: tauri::Window,
    pause_others: bool,
    blocked_sessions: Vec<String>,
) -> Result<(), String> {
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    PAUSE_OTHERS.store(pause_others, Ordering::Relaxed);
    let mut guard = BLOCKED_SESSIONS.lock().unwrap_or_else(|p| p.into_inner());
    *guard = blocked_sessions
        .into_iter()
        .filter(|s| !s.trim().is_empty())
        .collect();
    Ok(())
}

/// Tauri command: W-131 当前媒体监控行为偏好（前端回显/对账）。
#[tauri::command]
pub fn get_media_behavior(window: tauri::Window) -> Result<MediaBehavior, String> {
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    Ok(MediaBehavior {
        pause_others: pause_others_enabled(),
        blocked_sessions: blocked_sessions(),
    })
}

/// AUMID → 播放器**进程集合**（W-131）。sysinfo 枚举进程，exe 文件名（去
/// 扩展名、小写）与 AUMID 分段比对——与 pick_session 的前台匹配同一套
/// 变体口径。返回全部匹配而非首个：浏览器是几十个同名进程（renderer/
/// utility 混杂），音频会话可能挂在其中任意一个上——首个命中很可能没有
/// 音频会话，滚轮音量会静默失效。结果缓存 2s：滚轮调音量/唤起是高频
/// 动作，进程全量枚举不能每次都跑。
#[cfg(windows)]
fn resolve_media_pids(aumid: &str) -> Vec<u32> {
    use std::time::Instant;
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    static CACHE: std::sync::OnceLock<Mutex<(System, Instant)>> = std::sync::OnceLock::new();
    let cell = CACHE.get_or_init(|| {
        Mutex::new((
            System::new(),
            Instant::now() - std::time::Duration::from_secs(3600),
        ))
    });
    let mut guard = cell.lock().unwrap_or_else(|p| p.into_inner());
    if guard.1.elapsed() >= std::time::Duration::from_secs(2) {
        guard.0.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_exe(UpdateKind::Always),
        );
        guard.1 = Instant::now();
    }
    let variants = aumid_variants(aumid);
    if variants.is_empty() {
        return Vec::new();
    }
    guard
        .0
        .processes()
        .values()
        .filter(|p| {
            p.exe()
                .and_then(|path| path.file_stem())
                .map(|stem| {
                    let stem = stem.to_string_lossy().to_ascii_lowercase();
                    variants.iter().any(|v| v == &stem)
                })
                .unwrap_or(false)
        })
        .map(|p| p.pid().as_u32())
        .collect()
}

//
#[tauri::command]
pub async fn open_media_player(
    window: tauri::Window,
    aumid: String,
    title: Option<String>,
) -> Result<bool, String> {
    // 窗口闸门：唤起第三方应用窗口是真实系统副作用（与传输控制同标准）。
    // P2 收窄（require_cap 收口）：调用方是音乐小组件（widget-*）与沉浸页，
    // 定档 Cap::Ui——snip / taskbar-net 不操作媒体窗口，不该因在 trusted
    // 名单里顺带获得「把任意 AUMID 的窗口拉到前台」的能力。
    crate::require_cap(&window, crate::Cap::Ui)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]；JoinError 仍按「没唤起来」
    // = false 应答（线上形状不变）。
    Ok(
        blocking_msg(move || Ok::<_, String>(open_media_player_blocking(&aumid, title.as_deref())))
            .await
            .unwrap_or(false),
    )
}

/// Tauri command: W-131 相对调整当前媒体应用的会话音量（`delta` 叠加在当前
/// 值上，结果钳 0–1），返回调整后的音量；会话不存在时 None。
#[tauri::command]
pub async fn adjust_media_app_volume(
    window: tauri::Window,
    aumid: String,
    delta: f64,
) -> Result<Option<f64>, String> {
    // 窗口闸门：改系统音频会话音量是真实系统副作用（与传输控制同标准）。
    // P2 收窄：调用方是音乐小组件（widget-*），定档 Cap::Ui。
    crate::require_cap(&window, crate::Cap::Ui)?;
    // 第四轮候选 09：并入 [`blocking_msg`] 单一入口。闭包回 `Option<f64>`，
    // 原 `?` 的「无会话」短路改写为 `let ... else`（语义与线上 `null` 不变）。
    Ok(blocking_msg(move || {
        let pids = resolve_media_pids(&aumid);
        if pids.is_empty() {
            return Ok(None);
        }
        let Some(current) = crate::audio::media_session_volume(&pids, None) else {
            return Ok(None);
        };
        Ok(crate::audio::media_session_volume(
            &pids,
            Some(current + delta),
        ))
    })
    .await
    .ok()
    .flatten())
}

/**/
#[cfg(windows)]
fn pause_all_playing_sessions() -> Vec<String> {
    use windows::Media::Control::{
        GlobalSystemMediaTransportControlsSessionManager,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus,
    };
    with_com(|| {
        let manager = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
            .ok()?
            .join()
            .ok()?;
        let sessions = manager.GetSessions().ok()?;
        let count = sessions.Size().ok()?;
        let mut paused = Vec::new();
        for i in 0..count {
            let Ok(session) = sessions.GetAt(i) else {
                continue;
            };
            let Ok(aumid) = session.SourceAppUserModelId() else {
                continue;
            };
            let id = aumid.to_string();
            if id.is_empty() || is_blocked(&id) {
                continue;
            }
            let playing = session
                .GetPlaybackInfo()
                .ok()
                .and_then(|info| info.PlaybackStatus().ok())
                .map(|s| s == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing)
                .unwrap_or(false);
            if !playing {
                continue;
            }
            // TryPauseAsync 成功才记账：失败（应用已挂起等）不留幽灵条目。
            if session
                .TryPauseAsync()
                .ok()
                .and_then(|op| op.join().ok())
                .is_some()
            {
                paused.push(id);
            }
        }
        Some(paused)
    })
    .unwrap_or_default()
}

#[cfg(not(windows))]
fn pause_all_playing_sessions() -> Vec<String> {
    Vec::new()
}

/// 恢复指定 AUMID 的会话（仅当其状态为 Paused——Playing 的跳过，避免双重
/// 播放指令），返回实际恢复的 AUMID。
#[cfg(windows)]
fn resume_media_sessions(aumids: &[String]) -> Vec<String> {
    use windows::Media::Control::{
        GlobalSystemMediaTransportControlsSessionManager,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus,
    };
    if aumids.is_empty() {
        return Vec::new();
    }
    with_com(|| {
        let manager = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
            .ok()?
            .join()
            .ok()?;
        let sessions = manager.GetSessions().ok()?;
        let count = sessions.Size().ok()?;
        let mut resumed = Vec::new();
        for i in 0..count {
            let Ok(session) = sessions.GetAt(i) else {
                continue;
            };
            let Ok(aumid) = session.SourceAppUserModelId() else {
                continue;
            };
            let id = aumid.to_string();
            if !aumids.iter().any(|a| a == &id) {
                continue;
            }
            let paused = session
                .GetPlaybackInfo()
                .ok()
                .and_then(|info| info.PlaybackStatus().ok())
                .map(|s| s == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Paused)
                .unwrap_or(false);
            if !paused {
                continue;
            }
            if session
                .TryPlayAsync()
                .ok()
                .and_then(|op| op.join().ok())
                .is_some()
            {
                resumed.push(id);
            }
        }
        Some(resumed)
    })
    .unwrap_or_default()
}

#[cfg(not(windows))]
fn resume_media_sessions(_aumids: &[String]) -> Vec<String> {
    Vec::new()
}

//
#[tauri::command]
pub async fn pomodoro_media_pause_all(window: tauri::Window) -> CommandResult<Vec<String>> {
    // 拒绝走 Err（M2 统一语义）：空表与「闸门拒绝」对前端不再不可分。
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    // R-8：JoinError（工作线程 panic）不再 unwrap_or_default 静默吞——空表会
    // 让前端 auto_paused 账本记「什么都没暂停」，专注结束时不恢复任何媒体，
    // 账本与真实状态错位。panic 场景返回 Err 由前端走用户可见的失败路径。
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，panic 仍落 Err（文案由
    // command_result 统一给）；日志保留 worker 失败线索。
    let result = blocking_msg(|| Ok::<_, String>(pause_all_playing_sessions())).await;
    if let Err(e) = &result {
        log::error!("pomodoro_media_pause_all worker failed: {e}");
    }
    result
}

//
#[tauri::command]
pub async fn pomodoro_media_resume(
    window: tauri::Window,
    aumids: Vec<String>,
) -> CommandResult<Vec<String>> {
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，panic 仍落 Err（文案由
    // command_result 统一给）；日志保留 worker 失败线索。
    let result = blocking_msg(move || Ok::<_, String>(resume_media_sessions(&aumids))).await;
    if let Err(e) = &result {
        log::error!("pomodoro_media_resume worker failed: {e}");
    }
    result
}

/// 进程映像文件的 exe 名（去扩展名、小写）。OpenProcess 失败（权限/退出）
/// 返回 None。前台匹配（[`foreground_process_hint`]）与窗口枚举共用。
#[cfg(windows)]
fn pid_process_stem(pid: u32) -> Option<String> {
    let stem = crate::win_probe::process_info(pid)?
        .stem
        .to_ascii_lowercase();
    if stem.is_empty() {
        None
    } else {
        Some(stem)
    }
}

/// 进程的 Application User Model ID（AUMID）。
///
/// P3（R4-02 后续修复）：此前经 `GetPropW(hwnd, "AppUserModelId")` 拿属性——
/// 返回的指针存活于**目标窗口所属进程**的地址空间，用本进程 `VirtualQuery`
/// 校验几乎恒为 MEM_FREE，AUMID 精确/包族匹配路径事实上不可达；UWP 播放器
/// （窗口属 ApplicationFrameHost.exe）只剩 exe 名兜底，「打开播放器」聚焦
/// 失败或开错窗。改走官方跨进程安全 API：`OpenProcess`
/// (PROCESS_QUERY_LIMITED_INFORMATION) + `GetApplicationUserModelId`，
/// 全程无跨进程指针解引用；所有分支都释放进程句柄。未打包进程
/// （APPMODEL_ERROR_NO_PACKAGE）、权限不足或进程已退出时返回 None，由调用
/// 方的 exe 名分段匹配兜底。
#[cfg(windows)]
fn process_aumid(pid: u32) -> Option<String> {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Storage::Packaging::Appx::GetApplicationUserModelId;
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    if pid == 0 {
        return None;
    }
    // SAFETY: 只打开查询句柄，缓冲区按第一次探测返回的长度分配，句柄在
    // 每条路径上都经 CloseHandle 释放。
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        // 第一次调用探测所需长度（字符数，含结尾 NUL）；未打包进程在这里
        // 就以 APPMODEL_ERROR_NO_PACKAGE 失败，len 保持 0。
        let mut len = 0u32;
        let _ = GetApplicationUserModelId(handle, &mut len, None);
        if len == 0 || len > 512 {
            // AUMID 上限 512 字符；超限视为异常进程，不当作可读。
            let _ = CloseHandle(handle);
            return None;
        }
        let mut buf = vec![0u16; len as usize];
        let ok = GetApplicationUserModelId(handle, &mut len, Some(PWSTR(buf.as_mut_ptr()))).is_ok();
        let _ = CloseHandle(handle);
        if !ok {
            return None;
        }
        let end = buf.iter().position(|&c| c == 0).unwrap_or(len as usize);
        let text = String::from_utf16_lossy(&buf[..end]);
        if text.is_empty() {
            None
        } else {
            Some(text)
        }
    }
}

/// AUMID 匹配判定（纯函数，窗口枚举与测试共用）。`candidate` 是窗口所属
/// 进程的 AUMID（见 [`process_aumid`]），`target` 是媒体会话（GSMTC）报出
/// 的 AUMID。规则：
///  - None / 空串 / target 为空 → 不匹配（由调用方 exe 名兜底）；
///  - 精确相等（ASCII 大小写不敏感：shell 的 AUMID 约定不区分大小写，
///    GSMTC 与进程查询两条链路的 casing 可能不一致）；
///  - 包族前缀：target 形如 `PackageFamilyName!Entry` 时，同包族的其它入口
///    点（UWP 播放器主窗 / 迷你窗等）AUMID 也以 `PackageFamilyName!` 开头；
///    前缀必须落在 `!` 边界上，避免 `Foo_abc` 误配 `Foo_abcd`。
#[cfg(windows)]
fn aumid_matches(candidate: Option<&str>, target: &str) -> bool {
    let Some(cand) = candidate.filter(|s| !s.is_empty()) else {
        return false;
    };
    if target.is_empty() {
        return false;
    }
    if cand.eq_ignore_ascii_case(target) {
        return true;
    }
    match target.split_once('!') {
        Some((family, _)) if !family.is_empty() => {
            cand.len() > family.len()
                && cand.as_bytes()[family.len()] == b'!'
                && cand[..family.len()].eq_ignore_ascii_case(family)
        }
        _ => false,
    }
}

/// 枚举某顶层窗口的子窗口 PID（UWP 的 ApplicationFrameHost 宿主模型）。
///
/// UWP 应用的可见顶层窗口由 `ApplicationFrameHost.exe` 持有，真正的应用
/// 进程挂在它的子窗口上；只查顶层 PID 的 AUMID 会得到 `NO_PACKAGE`。本函数
/// 只返回 PID，不读取任何跨进程内存。
#[cfg(windows)]
fn child_window_pids(hwnd: windows::Win32::Foundation::HWND) -> Vec<u32> {
    use windows::Win32::Foundation::{HWND, LPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{EnumChildWindows, GetWindowThreadProcessId};

    unsafe extern "system" fn collect(child: HWND, lparam: LPARAM) -> windows::core::BOOL {
        // SAFETY: 回调只把 HWND 追加到调用方栈上的 Vec，生命周期覆盖枚举。
        let out = unsafe { &mut *(lparam.0 as *mut Vec<HWND>) };
        out.push(child);
        true.into()
    }

    let mut children: Vec<HWND> = Vec::new();
    // SAFETY: 回调签名与 EnumChildWindows 约定一致；不向目标窗口发消息。
    unsafe {
        let _ = EnumChildWindows(
            Some(hwnd),
            Some(collect),
            LPARAM(&mut children as *mut _ as isize),
        );
    }
    children
        .into_iter()
        .filter_map(|child| {
            let mut pid = 0u32;
            // SAFETY: 只读查询。
            unsafe { GetWindowThreadProcessId(child, Some(&mut pid)) };
            (pid != 0).then_some(pid)
        })
        .collect()
}

//
#[cfg(windows)]
fn open_media_player_blocking(aumid: &str, title: Option<&str>) -> bool {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Foundation::LPARAM;
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
        IsWindowVisible, SetForegroundWindow, ShowWindow, SW_RESTORE,
    };

    // SAFETY: 回调只往调用方 Vec 里 push；EnumWindows 不向目标窗口发消息。
    unsafe fn collect_visible_windows() -> Vec<HWND> {
        unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> windows::core::BOOL {
            let out = &mut *(lparam.0 as *mut Vec<HWND>);
            out.push(hwnd);
            windows::core::BOOL(1)
        }
        let mut out: Vec<HWND> = Vec::new();
        let lparam = LPARAM(&mut out as *mut Vec<HWND> as isize);
        unsafe {
            let _ = EnumWindows(Some(cb), lparam);
        }
        out
    }

    // SAFETY: 只读窗口查询，缓冲区按返回长度分配。
    unsafe fn window_title(hwnd: HWND) -> String {
        let len = unsafe { GetWindowTextLengthW(hwnd) };
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; len as usize + 1];
        let n = unsafe { GetWindowTextW(hwnd, &mut buf) };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }

    let mut hits: Vec<HWND> = Vec::new();
    let mut title_hits: Vec<HWND> = Vec::new();
    let variants = aumid_variants(aumid);
    let needle = title
        .map(|t| t.trim().to_lowercase())
        .filter(|t| !t.is_empty());
    // 同一进程可能有多个可见窗口，AUMID 按 pid 缓存，避免重复开进程句柄。
    let mut aumid_cache: std::collections::HashMap<u32, Option<String>> =
        std::collections::HashMap::new();

    for hwnd in unsafe { collect_visible_windows() } {
        // SAFETY: 只读窗口查询。
        if unsafe { !IsWindowVisible(hwnd).as_bool() } {
            continue;
        }
        let mut pid = 0u32;
        // SAFETY: 只读。
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        let stem = pid_process_stem(pid);

        // 匹配：进程 AUMID 精确 / 包族前缀（UWP），或 exe 名分段。
        // P3（R4-02 后续修复）：不再用 GetPropW 读窗口属性——那返回的是他人
        // 进程地址空间里的指针，本进程 VirtualQuery 校验几乎恒为 MEM_FREE，
        // AUMID 匹配路径事实上不可达。改经 [`process_aumid`]（OpenProcess +
        // GetApplicationUserModelId，零跨进程指针解引用）取窗口所属进程的
        // AUMID；未打包/不可查的进程由下面的 exe 名分段匹配兜底。
        let prop_id = aumid_cache.entry(pid).or_insert_with(|| process_aumid(pid));
        let mut matched = aumid_matches(prop_id.as_deref(), aumid);
        /* UWP：可见顶层窗口属于 ApplicationFrameHost.exe，真正的播放器进程
        是它的子窗口。顶层 PID 查不到 AUMID 时（AFH 自身未打包），再枚举
        子窗口 PID 查一次——两条路径都只走 OpenProcess +
        GetApplicationUserModelId，不做跨进程指针解引用。仅对 AFH 窗口做
        子枚举，避免对普通窗口逐个枚举子树的额外开销。 */
        if !matched && stem.as_deref() == Some("applicationframehost") {
            for cpid in child_window_pids(hwnd) {
                if cpid == pid {
                    continue;
                }
                let child_id = aumid_cache
                    .entry(cpid)
                    .or_insert_with(|| process_aumid(cpid));
                if aumid_matches(child_id.as_deref(), aumid) {
                    matched = true;
                    break;
                }
            }
        }
        if !matched {
            matched = stem
                .as_deref()
                .is_some_and(|s| variants.iter().any(|v| v == s));
        }
        if !matched {
            continue;
        }

        // 曲目标题匹配优先单独收集（Z 序在前者优先）。
        if needle.as_deref().is_some_and(|n| {
            // SAFETY: 只读。
            let wt = unsafe { window_title(hwnd) };
            !wt.is_empty() && wt.to_lowercase().contains(n)
        }) {
            title_hits.push(hwnd);
        } else {
            hits.push(hwnd);
        }
    }

    let winner = title_hits
        .into_iter()
        .next()
        .or_else(|| hits.into_iter().next());
    let Some(hwnd) = winner else {
        return false;
    };

    // 最小化先还原，再拉前台（从我们的窗口点击发起时本进程是前台进程，
    // SetForegroundWindow 的焦点窃取限制通常不生效）。
    // SAFETY: 窗口管理调用。
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        SetForegroundWindow(hwnd).as_bool()
    }
}

#[cfg(test)]
mod session_name_tests {
    use super::*;

    /// R4-5：AUMID 变体清洗（pick_session 前台匹配 / 唤起播放器的进程名口径）。
    #[test]
    #[cfg(windows)]
    fn aumid_variants_splits_and_filters() {
        let v = aumid_variants("SpotifyAB.Spotify!Spotify");
        assert_eq!(v.first().map(String::as_str), Some("spotifyab"));
        assert!(v.iter().all(|x| x == "spotify" || x == "spotifyab"));
        // 噪音段（com/github/exe）与空段被过滤。
        assert_eq!(
            aumid_variants("com.github.app!exe"),
            vec!["app".to_string()]
        );
        assert!(aumid_variants("").is_empty());
    }

    /// P3（R4-02 后续修复）：AUMID 匹配纯函数——精确相等、包族前缀
    /// （`PackageFamilyName!Entry` 关系）、大小写不敏感、None/空串。
    #[test]
    #[cfg(windows)]
    fn aumid_matches_exact_family_and_edge_cases() {
        // 精确相等（含大小写不敏感）。
        assert!(aumid_matches(
            Some("SpotifyAB.Spotify!Spotify"),
            "SpotifyAB.Spotify!Spotify"
        ));
        assert!(aumid_matches(
            Some("spotifyab.spotify!spotify"),
            "SpotifyAB.Spotify!Spotify"
        ));
        // 包族前缀：同包族的另一入口点也应命中（UWP 主窗 / 迷你窗）。
        assert!(aumid_matches(
            Some("Microsoft.ZuneVideo_8wekyb3d8bbwe!Microsoft.ZuneVideo"),
            "Microsoft.ZuneVideo_8wekyb3d8bbwe!MiniPlayer"
        ));
        // 前缀必须落在 '!' 边界：更长的包族名不得误配。
        assert!(!aumid_matches(
            Some("Foo.Bar_abc123xx!App"),
            "Foo.Bar_abc123!App"
        ));
        // candidate 无 '!'（裸包族名）时不走前缀匹配——边界不成立。
        assert!(!aumid_matches(
            Some("SpotifyAB.Spotify"),
            "SpotifyAB.Spotify!Spotify"
        ));
        // None / 空串 / target 为空 / target 无 '!'：一律不匹配。
        assert!(!aumid_matches(None, "SpotifyAB.Spotify!Spotify"));
        assert!(!aumid_matches(Some(""), "SpotifyAB.Spotify!Spotify"));
        assert!(!aumid_matches(Some("SpotifyAB.Spotify!Spotify"), ""));
        assert!(!aumid_matches(Some("Foo!Bar"), "Foo"));
    }

    /// R4-5：封面 data URL 的 MIME 魔数判定（PNG / JPEG 两种变体 / 兜底）。
    #[test]
    fn thumb_data_url_mime_by_magic() {
        assert!(
            thumb_data_url(&[0x89, b'P', b'N', b'G', 1, 2]).starts_with("data:image/png;base64,")
        );
        assert!(
            thumb_data_url(&[0xff, 0xd8, 0xff, 0xe0, 5, 6]).starts_with("data:image/jpeg;base64,")
        );
        assert!(
            thumb_data_url(&[0xff, 0xd8, 0xff, 0xe1, 5, 6]).starts_with("data:image/jpeg;base64,")
        );
        assert!(thumb_data_url(&[0x00, 0x01, 0x02]).starts_with("data:image/jpeg;base64,"));
    }
}

#[cfg(test)]
mod playback_tests {
    //! 位置插值守卫：不写 LastUpdatedTime 的播放器（网易云）不得把整个
    //! FILETIME 当偏移加进进度（回归 "223914975:34" 显示）。
    use super::*;

    const DAY_100NS: i64 = 86_400 * 10_000_000;

    #[test]
    fn interpolates_when_timestamp_plausible() {
        // LastUpdatedTime 比 now 旧 5s：真实位置 = 采样值 + 5。
        let pos = interpolated_position_secs(
            120.0,
            1_000_000_000_000,
            1_000_000_000_000 + 5 * 10_000_000,
        );
        assert!((pos - 125.0).abs() < 1e-9);
        // 零偏移（恰在采样时刻）保持采样值。
        let pos = interpolated_position_secs(120.0, 1_000_000_000_000, 1_000_000_000_000);
        assert!((pos - 120.0).abs() < 1e-9);
    }

    #[test]
    fn missing_timestamp_returns_raw_position() {
        // LastUpdatedTime = 0：直接退回采样值，绝不能加 FILETIME。
        let pos = interpolated_position_secs(120.0, 0, 13_434_898_534 * 10_000_000);
        assert_eq!(pos, 120.0);
    }

    #[test]
    fn absurd_delta_falls_back_to_raw() {
        // 时间戳在未来（负偏移）或偏移超过一天：视为不可信，退回采样值。
        let future = interpolated_position_secs(120.0, 2_000_000_000_000, 1_000_000_000_000);
        assert_eq!(future, 120.0);
        let stale =
            interpolated_position_secs(120.0, 1_000_000_000_000, 1_000_000_000_000 + DAY_100NS + 1);
        assert_eq!(stale, 120.0);
    }

    #[test]
    fn clock_forward_jump_beyond_window_falls_back() {
        // 系统时钟前跳（NTP 校时/时区，分钟级到 1 小时）不得把位置推到曲长
        // 末尾：偏移超过 30 分钟插值窗口即判不可信，退回采样值 + 单调地板。
        const MIN_100NS: i64 = 60 * 10_000_000;
        let within = interpolated_position_secs(
            120.0,
            1_000_000_000_000,
            1_000_000_000_000 + 29 * MIN_100NS,
        );
        assert!(
            (within - (120.0 + 29.0 * 60.0)).abs() < 1e-6,
            "29min 仍插值: {within}"
        );
        let jumped = interpolated_position_secs(
            120.0,
            1_000_000_000_000,
            1_000_000_000_000 + 31 * MIN_100NS,
        );
        assert_eq!(jumped, 120.0, "31min（时钟前跳量级）退回采样值");
    }

    #[test]
    fn stale_sample_floors_to_expected_advance() {
        // 网易云回跳回归：采样值播放期间不推进（恒为开播值），校准拍必须
        // 取「锚点 + 预期推进」，绝不回拽。
        assert_eq!(floored_position(30.0, 5.0, 30.0), 35.0);
        assert_eq!(floored_position(30.0, 12.5, 0.0), 42.5);
    }

    #[test]
    fn fresh_sample_wins_over_expected() {
        // 播放器自更采样且略快于锚点推进：采信采样值（含 jitter 容差）。
        assert_eq!(floored_position(30.0, 5.0, 35.4), 35.4);
        // 恰好相等：两者等价。
        assert_eq!(floored_position(30.0, 5.0, 35.0), 35.0);
    }
}

#[cfg(test)]
mod palette_tests {
    //! §4.3 媒体封面取色：合成 PNG 走完整链路（解码 → palette.rs 量化 →
    //! 媒体端三色映射），锁定色相域 / 回退 / 去抖缓存语义。
    use super::*;

    fn solid_png(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        let img = image::RgbaImage::from_pixel(w, h, image::Rgba([rgb[0], rgb[1], rgb[2], 255]));
        let mut cur = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut cur, image::ImageFormat::Png)
            .expect("encode png");
        cur.into_inner()
    }

    fn oklch_of_hex(hex: &str) -> (f64, f64, f64) {
        let s = hex.trim_start_matches('#');
        let r = u8::from_str_radix(&s[0..2], 16).unwrap();
        let g = u8::from_str_radix(&s[2..4], 16).unwrap();
        let b = u8::from_str_radix(&s[4..6], 16).unwrap();
        let lab = crate::palette::rgb_to_oklab(crate::palette::Rgb8 { r, g, b });
        (lab.l, lab.chroma(), lab.hue_deg())
    }

    fn valid_hexes(p: &MediaPalette) {
        for c in [&p.primary, &p.on_primary, &p.track] {
            assert_eq!(c.len(), 7, "{c}");
            assert!(c.starts_with('#'), "{c}");
        }
    }

    #[test]
    fn saturated_cover_yields_hue_matched_palette() {
        let png = solid_png(300, 300, [20, 60, 235]); // 饱和蓝
        let p = media_palette_for("T", "A", "AL", Some(&png));
        valid_hexes(&p);
        let (l, _c, h) = oklch_of_hex(&p.primary);
        assert!(
            (220.0..=300.0).contains(&h),
            "primary hue {h:.1} 应在蓝色域"
        );
        assert!(
            (0.60..=0.80).contains(&l),
            "primary L 应被钳进 0.62–0.78 附近: {l:.2}"
        );
        // track 比 primary 暗（进度轨道是低饱和深色）。
        let (tl, tc, _) = oklch_of_hex(&p.track);
        assert!(tl < l, "track L {tl:.2} 应暗于 primary {l:.2}");
        assert!(tc < 0.10, "track 彩度应低: {tc:.3}");
        // 前景必为近黑/白之一。
        assert!(p.on_primary == "#ffffff" || p.on_primary == "#101418");
    }

    #[test]
    fn red_cover_hue_domain() {
        let p = media_palette_for("T", "A", "AL", Some(&solid_png(120, 120, [205, 40, 35])));
        let (_, _, h) = oklch_of_hex(&p.primary);
        assert!((10.0..=45.0).contains(&h), "hue {h:.1}");
    }

    #[test]
    fn gray_cover_falls_back_to_skyblue() {
        // 纯灰封面无有效候选 → 回退色板（#88d0ec 派生）。
        let p = media_palette_for("T", "A", "AL", Some(&solid_png(100, 100, [128, 128, 128])));
        let (l, _, h) = oklch_of_hex(&p.primary);
        assert!((180.0..=280.0).contains(&h), "hue {h:.1} 应为回退天蓝");
        assert!((0.60..=0.80).contains(&l), "L {l:.2}");
    }

    #[test]
    fn no_artwork_decodes_to_fallback_and_cache_dedupes() {
        let a = media_palette_for("T1", "A", "AL", None);
        let (l, _, h) = oklch_of_hex(&a.primary);
        assert!((180.0..=280.0).contains(&h) && (0.60..=0.80).contains(&l));
        // 同参数再次取色：命中缓存，值一致。
        let b = media_palette_for("T1", "A", "AL", None);
        assert_eq!(a, b);
        // 垃圾字节（解码失败）同样回退，不 panic。
        let c = media_palette_for("T2", "A", "AL", Some(&[0x89, b'P', b'N', b'G', 0x00]));
        assert_eq!(c, a, "解码失败与无封面同走回退色板");
    }

    #[test]
    fn different_covers_may_yield_different_palettes() {
        let blue = media_palette_for("TB", "A", "AL", Some(&solid_png(80, 80, [30, 100, 230])));
        let yellow = media_palette_for("TY", "A", "AL", Some(&solid_png(80, 80, [235, 200, 40])));
        assert_ne!(blue.primary, yellow.primary);
    }
}

/// RM-10：WinRT 订阅守卫的结构语义。真实会话对象不可在测试里造，故用
/// 「计数器当反注册动作」验证：恰好一次、成对（对象 + token 一起交付）、
/// 且 panic 展开路径同样触发。
#[cfg(all(test, windows))]
mod token_guard_tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    type Log = Arc<Mutex<Vec<(u32, i64)>>>;

    fn guard(tag: u32, token: i64, log: &Log) -> TokenGuard<u32> {
        let log = log.clone();
        TokenGuard::new(tag, token, move |owner: &u32, token| {
            log.lock().unwrap().push((*owner, token));
        })
    }

    #[test]
    fn drop_unregisters_exactly_once_with_owner_and_token() {
        let log: Log = Arc::new(Mutex::new(Vec::new()));
        {
            let g = guard(7, 42, &log);
            assert_eq!(g.owner(), Some(&7), "Drop 前应能取到被订阅对象");
        }
        assert_eq!(*log.lock().unwrap(), vec![(7u32, 42i64)]);
    }

    /// panic 展开（watcher 线程的 catch_unwind 路径）同样反注册——这正是
    /// RM-10 的泄漏点：此前 unwind 时 `Remove*Changed` 完全走不到。
    #[test]
    fn panic_unwind_still_unregisters() {
        let log: Log = Arc::new(Mutex::new(Vec::new()));
        let r = std::panic::catch_unwind({
            let log = log.clone();
            move || {
                let _g = guard(9, 5, &log);
                panic!("simulated handler panic");
            }
        });
        assert!(r.is_err());
        assert_eq!(*log.lock().unwrap(), vec![(9u32, 5i64)]);
    }

    /// 数组里的一组守卫（对应 Registered 的 props/timeline/play）按声明顺序
    /// 逐个反注册；提前清空容器等价于「换会话时统一退订」。
    #[test]
    fn container_drop_unregisters_every_subscription() {
        let log: Log = Arc::new(Mutex::new(Vec::new()));
        {
            let subs = [guard(1, 10, &log), guard(1, 11, &log), guard(1, 12, &log)];
            assert_eq!(subs.len(), 3);
        }
        assert_eq!(
            *log.lock().unwrap(),
            vec![(1u32, 10i64), (1, 11), (1, 12)],
            "三个 token 应逐个成对反注册"
        );
    }
}
