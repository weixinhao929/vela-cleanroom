//! C10：设置键的**类别**与调用方权限（唯一权威）。
//!
//! 此前「这个键算不算凭据」在五处各自判定：`set_setting` 的 `email:` 拒绝
//! 名单、`delete_setting` 的 `email:` 前缀测试、工厂重置的 SQL 删除条件、
//! 备份/导出的允许名单（`repositories::is_restorable_setting_key`），以及
//! `email.rs` / `todoist.rs` 里绕过全部检查的裸 SQL 写入。任何一处口径漂移
//! 都会让「凭据只能经管线管理」的承诺失效。
//!
//! 现在只有这里定义：**键 → 类别**（[`KeyClass`]）与**类别 × 操作 × 调用方
//! → 放行/拒绝**（[`permits`]）。set / delete / import / export / reset 五条
//! 路径都只问这张表；凭据**写入**收敛到 [`SettingsRepo::put_credential`]。
//!
//! 调用方档位不是第二套窗口能力表：`Caller::of_label` 直接问 C9 的真值表
//! （是否持有 `Cap::Settings`），只在「设置窗 / 其它受信窗 / 后端线程」这一
//! 键权限轴上取值。

use crate::db::{DbError, DbResult};
use crate::Cap;

/// 设置键的类别。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum KeyClass {
    /// 凭据（DPAPI 密文）：`email:*` 全部与 `todoist:token`。
    ///
    /// 只能由凭据管线写入/删除（[`SettingsRepo::put_credential`] /
    /// [`SettingsRepo::delete_credential`]），不进备份与导出。
    Credential,
    /// 设置镜像 JSON（`app:settings:v1`，含 `extra.updateEndpoint` 信任基点）。
    Mirror,
    /// 桌面层布局镜像（`widget:*`：布局 / 视图 / 分组 / 停靠 / 时间轴）。
    Layout,
    /// Focus 域整值状态（`app:pomodoro-config:v1` / `app:habits:v1`）：M6 起
    /// 从 localStorage 迁到 SQLite 的两个 JSON 键。与 Layout 同级——任何
    /// 受信窗口可写，进备份，工厂重置清空。
    Focus,
    /// 前端 localStorage 镜像（`lsmirror:*`）。
    LocalStorage,
    /// 其余键：`todoist:sync_token`（远端增量游标）与任何未登记的新键。
    Other,
}

/// TODOIST 凭据键（与 `todoist.rs` 的 `TOKEN_KEY` 同源）。
pub(crate) const TODOIST_TOKEN_KEY: &str = "todoist:token";
/// TODOIST 增量游标键（与 `todoist.rs` 的 `SYNC_TOKEN_KEY` 同源）。
pub(crate) const TODOIST_SYNC_KEY: &str = "todoist:sync_token";
/// 邮件账户族前缀（`email:accounts` 新键 / `email:account` 旧键）。
pub(crate) const EMAIL_PREFIX: &str = "email:";
/// 邮件账户列表键（DPAPI 密文数组）。
pub(crate) const EMAIL_ACCOUNTS_KEY: &str = "email:accounts";
/// 旧版单账户键（迁移源，只读）。
pub(crate) const EMAIL_ACCOUNT_KEY: &str = "email:account";
/// 设置镜像键（与 `settings_mirror::MIRROR_KEY` 同源）。
pub(crate) const MIRROR_KEY: &str = "app:settings:v1";
/// 桌面层布局镜像前缀。
pub(crate) const LAYOUT_PREFIX: &str = "widget:";
/// Focus 域整值键（番茄配置 / 习惯），与 `focus::service` 的常量同源。
pub(crate) const FOCUS_POMODORO_CONFIG_KEY: &str = "app:pomodoro-config:v1";
pub(crate) const FOCUS_HABITS_KEY: &str = "app:habits:v1";
pub(crate) const FOCUS_POMODORO_CONTROL_KEY: &str = "app:pomodoro-control:v1";
/// localStorage 镜像前缀（与 `repositories::LS_MIRROR_PREFIX` 同源）。
pub(crate) const LOCAL_STORAGE_PREFIX: &str = "lsmirror:";
/// TOdoist 命名空间前缀（游标与凭据同族）。
pub(crate) const TODOIST_PREFIX: &str = "todoist:";

impl KeyClass {
    /// 键 → 类别（纯函数，唯一分类器）。
    pub(crate) fn of(key: &str) -> Self {
        if key.starts_with(EMAIL_PREFIX) || key == TODOIST_TOKEN_KEY {
            Self::Credential
        } else if key == MIRROR_KEY {
            Self::Mirror
        } else if key.starts_with(LAYOUT_PREFIX) {
            Self::Layout
        } else if key == FOCUS_POMODORO_CONFIG_KEY
            || key == FOCUS_HABITS_KEY
            || key == FOCUS_POMODORO_CONTROL_KEY
        {
            Self::Focus
        } else if key.starts_with(LOCAL_STORAGE_PREFIX) {
            Self::LocalStorage
        } else {
            Self::Other
        }
    }

    /// 是否可进入备份 / 导出：镜像、布局与 localStorage 三类；凭据与游标
    /// 一律不进（凭据是密文库；游标倒退会让远端删除的行永远留成本地僵尸）。
    pub(crate) fn is_backupable(self) -> bool {
        matches!(
            self,
            Self::Mirror | Self::Layout | Self::Focus | Self::LocalStorage
        )
    }
}

/// 设置键上的操作（与五条命令路径一一对应）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum KeyOp {
    /// 单键写入（`set_setting` / `SettingsRepo::set`）。
    Set,
    /// 单键删除（`delete_setting` / `SettingsRepo::delete`）。
    Delete,
    /// 备份导入（`import_data` / `restore`）。
    Import,
    /// 备份导出（`export_all`）。
    Export,
    /// 工厂重置（`reset_app_data`）。
    Reset,
}

/// 调用方档位。**不是**第二套窗口能力表：`Window` / `Settings` 只由
/// [`Caller::of_label`] 从 C9 的 `Cap` 真值表派生，`Backend` 是进程内线程
/// （凭据管线、迁移）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Caller {
    /// 设置窗（持有 [`Cap::Settings`]）。
    Settings,
    /// 任何其它能调用该命令的窗口（持有命令自身的档位，但不持有 Settings）。
    Window,
    /// 不来自 webview 的后端线程。
    Backend,
}

impl Caller {
    /// 由窗口 label 派生（问 C9 的真值表，不自带判据）。
    pub(crate) fn of_label(label: &str) -> Self {
        if Cap::Settings.allows(label) {
            Self::Settings
        } else {
            Self::Window
        }
    }
}

/// 键权限拒绝（与窗口闸门同一个 `DbError::Denied` 形态；payload 只进日志）。
fn denied(key: &str) -> DbError {
    DbError::Denied(key.to_string())
}

/// 单键放行判定：[`KeyClass`] × [`KeyOp`] × [`Caller`]。
///
/// 表（行=类别，列=调用方；`-` 表示该操作对该类别不适用）：
///
/// | 类别 | Set(Settings/Window/Backend) | Delete(Settings) | Delete(Window/Backend) |
/// |------|------------------------------|------------------|------------------------|
/// | Credential | 拒绝（只走 put_credential） | 拒绝 | 拒绝 |
/// | Mirror | 放行（值变更另需设置窗，见 [`mirror_change_needs_settings`]） | 放行 | 拒绝 |
/// | Layout | 放行 | 放行 | 放行 |
/// | Focus | 放行 | 放行 | 放行 |
/// | LocalStorage | 放行 | 放行 | 放行 |
/// | Other | 放行 | 放行 | 放行 |
///
/// Import / Export 只认类别（[`KeyClass::is_backupable`]）且拒绝非设置窗
/// 调用方；Reset 见 [`wipes_on_reset`]。
pub(crate) fn permits(key: &str, op: KeyOp, caller: Caller) -> bool {
    let class = KeyClass::of(key);
    match op {
        // 凭据的写入是对所有调用方关闭的：唯一入口是 put_credential（它不
        // 经过本表，因为它是「凭据管线」，不是「通用写」）。
        KeyOp::Set => class != KeyClass::Credential,
        KeyOp::Delete => match class {
            KeyClass::Credential => false,
            // 设置镜像含 updateEndpoint 信任基点：删除等于抹掉更新链同域
            // 校验的依据，只给设置窗（与写入侧的 D-5 同级）。
            KeyClass::Mirror => caller == Caller::Settings,
            KeyClass::Layout | KeyClass::Focus | KeyClass::LocalStorage | KeyClass::Other => true,
        },
        KeyOp::Import | KeyOp::Export => class.is_backupable() && !matches!(caller, Caller::Window),
        KeyOp::Reset => wipes_on_reset(key) && !matches!(caller, Caller::Window),
    }
}

/// 工厂重置要清掉的键：除 [`KeyClass::Other`] 外的全部类别，外加 `todoist:`
/// 命名空间整族（游标随凭据一起清——见 `reset_app_data` 的 P2-03 注释）。
///
/// `Other` 里的非本应用键（`unrelated:key`）保留：重置清的是本应用的业务
/// 与凭据面，不是「settings 表里的一切」。
pub(crate) fn wipes_on_reset(key: &str) -> bool {
    match KeyClass::of(key) {
        KeyClass::Credential
        | KeyClass::Mirror
        | KeyClass::Layout
        | KeyClass::Focus
        | KeyClass::LocalStorage => true,
        KeyClass::Other => key.starts_with(TODOIST_PREFIX),
    }
}

/// `set_setting` 的调用方判定（被拒时返回 `DbError::Denied`）。
pub(crate) fn check_set(key: &str, caller: Caller) -> DbResult<()> {
    if permits(key, KeyOp::Set, caller) {
        Ok(())
    } else {
        Err(denied(key))
    }
}

/// `delete_setting` 的调用方判定。
pub(crate) fn check_delete(key: &str, caller: Caller) -> DbResult<()> {
    if permits(key, KeyOp::Delete, caller) {
        Ok(())
    } else {
        Err(denied(key))
    }
}

/// 备份导出/导入的键过滤。
pub(crate) fn check_backup(key: &str, op: KeyOp, caller: Caller) -> DbResult<()> {
    if permits(key, op, caller) {
        Ok(())
    } else {
        Err(denied(key))
    }
}

/// 从设置镜像 JSON 里取 `extra.updateEndpoint`（解析失败返回 None——新旧任
/// 一侧解析不出都视为「变化」，fail-closed）。
pub(crate) fn endpoint_of(value: &str) -> Option<String> {
    serde_json::from_str::<serde_json::Value>(value)
        .ok()?
        .get("extra")?
        .get("updateEndpoint")?
        .as_str()
        .map(str::to_string)
}

/// D-5（审查修复）：`extra.updateEndpoint` 是更新链同域校验的信任基点——
/// 被攻破的 widget 渲染层若能改它，就能把 D-1 加固后的下载域指向攻击者域。
/// 它的变更（含解析失败导致的疑似变更）只认设置窗，与 `import_data` 的
/// settings-only 收口对齐；其余字段的合法跨窗持久化不受影响。
///
/// 非镜像键永远返回 false（由 [`permits`] 负责它们）。
pub(crate) fn mirror_change_needs_settings(key: &str, old: &str, new: &str) -> bool {
    KeyClass::of(key) == KeyClass::Mirror && endpoint_of(old) != endpoint_of(new)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::repositories::SettingsRepo;

    /// 遍历用的代表性键（每个类别至少两条 + 边界形态）。
    const KEYS: &[&str] = &[
        // Credential
        "email:accounts",
        "email:account",
        "email:future-account-kind",
        TODOIST_TOKEN_KEY,
        // Mirror
        MIRROR_KEY,
        // Layout
        "widget:layout:0",
        "widget:views:1",
        "widget:",
        // Focus
        FOCUS_POMODORO_CONFIG_KEY,
        FOCUS_HABITS_KEY,
        FOCUS_POMODORO_CONTROL_KEY,
        "app:pomodoro-config:v2",
        // LocalStorage
        "lsmirror:focus-desk.notes",
        "lsmirror:",
        // Other
        TODOIST_SYNC_KEY,
        "unrelated:key",
        "app:heartbeat",
        "",
        // 近似但不同命名空间（大小写 / 别的前缀）
        "Email:accounts",
        "widget-x:y",
        "lsmirror-x:y",
        "app:settings:v2",
    ];

    const ALL_OPS: &[KeyOp] = &[
        KeyOp::Set,
        KeyOp::Delete,
        KeyOp::Import,
        KeyOp::Export,
        KeyOp::Reset,
    ];

    const ALL_CALLERS: &[Caller] = &[Caller::Settings, Caller::Window, Caller::Backend];

    #[test]
    fn classifier_is_exact() {
        assert_eq!(KeyClass::of("email:accounts"), KeyClass::Credential);
        assert_eq!(KeyClass::of("email:account"), KeyClass::Credential);
        assert_eq!(KeyClass::of("todoist:token"), KeyClass::Credential);
        assert_eq!(KeyClass::of("app:settings:v1"), KeyClass::Mirror);
        assert_eq!(KeyClass::of("widget:layout:0"), KeyClass::Layout);
        assert_eq!(KeyClass::of(FOCUS_POMODORO_CONFIG_KEY), KeyClass::Focus);
        assert_eq!(KeyClass::of(FOCUS_HABITS_KEY), KeyClass::Focus);
        assert_eq!(KeyClass::of(FOCUS_POMODORO_CONTROL_KEY), KeyClass::Focus);
        assert_eq!(KeyClass::of("app:pomodoro-config:v2"), KeyClass::Other);
        assert_eq!(KeyClass::of("lsmirror:notes"), KeyClass::LocalStorage);
        assert_eq!(KeyClass::of("todoist:sync_token"), KeyClass::Other);
        assert_eq!(KeyClass::of("unrelated:key"), KeyClass::Other);
        assert_eq!(KeyClass::of(""), KeyClass::Other);
        // 大小写敏感 / 别的前缀不串类别。
        assert_eq!(KeyClass::of("Email:accounts"), KeyClass::Other);
        assert_eq!(KeyClass::of("app:settings:v2"), KeyClass::Other);
        assert_eq!(KeyClass::of("widget-x:y"), KeyClass::Other);
    }

    /// 只读表：凭据不进备份、导出、删除与通用写入。
    #[test]
    fn credentials_never_touch_generic_paths() {
        for key in KEYS
            .iter()
            .filter(|k| KeyClass::of(k) == KeyClass::Credential)
        {
            assert!(!permits(key, KeyOp::Set, Caller::Settings), "{key}");
            assert!(!permits(key, KeyOp::Set, Caller::Window), "{key}");
            assert!(!permits(key, KeyOp::Set, Caller::Backend), "{key}");
            assert!(!permits(key, KeyOp::Delete, Caller::Settings), "{key}");
            assert!(!permits(key, KeyOp::Delete, Caller::Window), "{key}");
            assert!(!permits(key, KeyOp::Import, Caller::Settings), "{key}");
            assert!(!permits(key, KeyOp::Export, Caller::Settings), "{key}");
            assert!(!KeyClass::of(key).is_backupable(), "{key}");
            // 重置要清掉凭据（P2-03：否则「重置后 token 仍显示已保存」）。
            assert!(permits(key, KeyOp::Reset, Caller::Settings), "{key}");
            assert!(!permits(key, KeyOp::Reset, Caller::Window), "{key}");
        }
    }

    /// 设置镜像是唯一「写放行、删收缩到设置窗」的类别。
    #[test]
    fn mirror_delete_is_settings_only() {
        assert!(permits(MIRROR_KEY, KeyOp::Set, Caller::Window));
        assert!(permits(MIRROR_KEY, KeyOp::Delete, Caller::Settings));
        assert!(!permits(MIRROR_KEY, KeyOp::Delete, Caller::Window));
        assert!(!permits(MIRROR_KEY, KeyOp::Delete, Caller::Backend));
        assert!(permits(MIRROR_KEY, KeyOp::Export, Caller::Settings));
        assert!(!permits(MIRROR_KEY, KeyOp::Export, Caller::Window));
    }

    /// 布局 / localStorage / 其它键对所有调用方开放（既有行为）。
    #[test]
    fn layout_and_mirror_rows_are_open_for_trusted_windows() {
        for key in ["widget:layout:0", "lsmirror:notes", "unrelated:key"] {
            for op in [KeyOp::Set, KeyOp::Delete] {
                for caller in ALL_CALLERS {
                    assert!(permits(key, op, *caller), "{key} {op:?} {caller:?}");
                }
            }
        }
        // 但只有可备份的三类能进 import/export，且必须来自设置窗或后端。
        assert!(!permits("unrelated:key", KeyOp::Export, Caller::Settings));
        assert!(!permits(TODOIST_SYNC_KEY, KeyOp::Import, Caller::Settings));
        assert!(permits("widget:layout:0", KeyOp::Import, Caller::Backend));
        assert!(!permits("widget:layout:0", KeyOp::Import, Caller::Window));
    }

    /// 重置面：除 Other 外全清 + `todoist:` 整族。
    #[test]
    fn reset_wipes_app_owned_families_only() {
        for key in [
            MIRROR_KEY,
            "widget:layout:0",
            "lsmirror:notes",
            "email:accounts",
            TODOIST_TOKEN_KEY,
            TODOIST_SYNC_KEY,
        ] {
            assert!(wipes_on_reset(key), "{key} 必须随重置清除");
        }
        for key in ["unrelated:key", "", "app:heartbeat"] {
            assert!(!wipes_on_reset(key), "{key} 必须保留");
        }
    }

    /// 调用方档位派生自 C9 真值表（不是第二套判据）。
    #[test]
    fn caller_tier_is_derived_from_cap_table() {
        assert_eq!(Caller::of_label("settings"), Caller::Settings);
        for label in ["widget-0", "launcher", "super-panel", "snip", "taskbar-net"] {
            assert_eq!(Caller::of_label(label), Caller::Window, "{label}");
        }
        // 派生后不会与 Cap::Settings 漂移。
        for label in ["settings", "widget-0", "web-preview"] {
            assert_eq!(
                Caller::of_label(label) == Caller::Settings,
                Cap::Settings.allows(label)
            );
        }
    }

    /// 全表遍历：任何类别 × 操作 × 调用方都必须有确定结论，且凭据在
    /// Set/Delete/Import/Export 上一律为假（穷举，不抽样）。
    #[test]
    fn permission_table_is_total_and_closed_for_credentials() {
        for key in KEYS {
            for op in ALL_OPS {
                for caller in ALL_CALLERS {
                    let ok = permits(key, *op, *caller);
                    if KeyClass::of(key) == KeyClass::Credential
                        && matches!(
                            *op,
                            KeyOp::Set | KeyOp::Delete | KeyOp::Import | KeyOp::Export
                        )
                    {
                        assert!(!ok, "{key} {op:?} {caller:?} 必须拒绝");
                    }
                    // 非设置窗永远不能导出/导入/重置。
                    if *caller == Caller::Window
                        && matches!(op, KeyOp::Import | KeyOp::Export | KeyOp::Reset)
                    {
                        assert!(!ok, "{key} {op:?} window 必须拒绝");
                    }
                }
            }
        }
    }

    /// D-5：updateEndpoint 提取语义——字段变化/疑似变化（解析失败）都必须
    /// 能被 set_setting 的设置窗收口捕获。
    #[test]
    fn endpoint_extraction() {
        assert_eq!(
            endpoint_of(r#"{"extra":{"updateEndpoint":"https://a.example/x.json"}}"#).as_deref(),
            Some("https://a.example/x.json")
        );
        // 空串也是合法值（未配置更新源）
        assert_eq!(
            endpoint_of(r#"{"extra":{"updateEndpoint":""}}"#).as_deref(),
            Some("")
        );
        // 缺字段 / 缺 extra / 非 JSON → None（视为与任何旧值不同，fail-closed）
        assert_eq!(endpoint_of(r#"{"extra":{}}"#), None);
        assert_eq!(endpoint_of(r#"{"general":{"x":1}}"#), None);
        assert_eq!(endpoint_of("not json"), None);
        assert_eq!(endpoint_of(""), None);
    }

    /// 镜像键的值变更才需要设置窗；其它类别与等值写入都不触发。
    #[test]
    fn mirror_escalation_is_value_sensitive() {
        let a = r#"{"extra":{"updateEndpoint":"https://a/x.json"}}"#;
        let b = r#"{"extra":{"updateEndpoint":"https://evil/x.json"}}"#;
        assert!(mirror_change_needs_settings(MIRROR_KEY, a, b));
        assert!(!mirror_change_needs_settings(MIRROR_KEY, a, a));
        // 解析失败 = 疑似变更 → 需要设置窗（fail-closed）。
        assert!(mirror_change_needs_settings(MIRROR_KEY, a, "not json"));
        // 非镜像键不受此规则影响（由 permits 判定）。
        assert!(!mirror_change_needs_settings("widget:layout:0", a, b));
        assert!(!mirror_change_needs_settings(TODOIST_TOKEN_KEY, a, b));
    }

    /// `check_*` 与 `permits` 同源（助手不另立判据）。
    #[test]
    fn check_helpers_follow_the_table() {
        assert!(check_set("widget:layout:0", Caller::Window).is_ok());
        assert!(check_set("email:accounts", Caller::Settings).is_err());
        assert!(check_delete(MIRROR_KEY, Caller::Window).is_err());
        assert!(check_delete(MIRROR_KEY, Caller::Settings).is_ok());
        assert_eq!(
            check_delete("email:accounts", Caller::Settings)
                .unwrap_err()
                .to_string(),
            crate::DENIED_MSG
        );
    }

    /// 仓库层唯一凭据写入口：类别不对就拒绝（防止误用成通用写）。
    #[test]
    fn put_credential_refuses_non_credential_keys() {
        let conn = crate::db::in_memory(crate::db::MIGRATIONS).expect("内存库");
        assert!(SettingsRepo::put_credential(&conn, "email:accounts", "cipher").is_ok());
        assert!(SettingsRepo::put_credential(&conn, TODOIST_TOKEN_KEY, "cipher").is_ok());
        for key in ["app:settings:v1", "widget:layout:0", "lsmirror:x", "nope"] {
            assert!(
                SettingsRepo::put_credential(&conn, key, "v").is_err(),
                "{key} 不是凭据键"
            );
        }
        assert!(SettingsRepo::delete_credential(&conn, "app:settings:v1").is_err());
        assert!(SettingsRepo::delete_credential(&conn, "email:accounts").is_ok());
    }

    /// 仓库通用写/删拒绝凭据键（否则设置窗一条 `set` 就绕过整条管线）。
    #[test]
    fn generic_repo_writes_refuse_credentials() {
        let conn = crate::db::in_memory(crate::db::MIGRATIONS).expect("内存库");
        for key in ["email:accounts", TODOIST_TOKEN_KEY] {
            assert!(SettingsRepo::set(&conn, key, "v").is_err(), "{key}");
            assert!(SettingsRepo::delete(&conn, key).is_err(), "{key}");
        }
        assert!(SettingsRepo::set(&conn, "widget:layout:0", "v").is_ok());
        assert!(SettingsRepo::delete(&conn, "widget:layout:0").is_ok());
    }
}
