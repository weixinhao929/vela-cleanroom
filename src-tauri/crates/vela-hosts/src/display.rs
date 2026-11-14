//! display-host 能力面：DDC/CI 与 WMI 亮度（M5.3 / ADR-0013）。
//!
//! 这段代码原来在主进程 `brightness.rs` 里。下沉的理由是 ADR-0013 的「可挂起」
//! 一类：DDC/CI 走显示器 I2C，硬件层面可以无限期不返回；WMI 在服务异常时也会
//! 长时间阻塞。挂在主进程里，一次无响应的外接屏就能把状态权威一起拖住。
//!
//! 主进程保留的是**决策面**：300ms 重启式防抖、`brightness:write-failed`
//! 降级事件、物理屏 → 槽位映射（那是 `monitor.rs` 的持久化概念）。host 只做
//! 硬件事实：枚举、读、写。
//!
//! 失败纪律（沿用主进程时期）：任何一层失败都收敛为「该屏 supported=false」
//! 或一条可读 Err，绝不 panic——host 崩了虽然有监督器重拉，但用户会丢掉整个
//! 亮度面而不是一块屏。

use host_protocol::DisplayEntry;

/// VCP 0x10（亮度）码。
const VCP_LUMINANCE: u8 = 0x10;

/// 亮度写入口标识反解：`wmi:<InstanceName>` | `ddc:<\\.\DISPLAYn>#<序号>`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WriteChannel {
    Wmi { instance: String },
    Ddc { gdi: String, index: usize },
}

pub fn parse_write_key(key: &str) -> Option<WriteChannel> {
    if let Some(instance) = key.strip_prefix("wmi:") {
        return Some(WriteChannel::Wmi {
            instance: instance.to_string(),
        });
    }
    let rest = key.strip_prefix("ddc:")?;
    let (gdi, idx) = rest.rsplit_once('#')?;
    if gdi.is_empty() {
        return None;
    }
    Some(WriteChannel::Ddc {
        gdi: gdi.to_string(),
        index: idx.parse().unwrap_or(0),
    })
}

/// VCP 值域换算：读取侧归一到 0–100。
pub fn vcp_to_percent(cur: u32, max: u32) -> Result<u32, String> {
    if max == 0 {
        return Err("VCP 0x10 值域为 0".to_string());
    }
    Ok((cur.saturating_mul(100) / max).min(100))
}

/// 写回侧按显示器真实 max 放大。
pub fn percent_to_vcp(value: u32, max: u32) -> u32 {
    if max == 0 {
        return value;
    }
    // 0% 直写 VCP 0（用户要能把外接屏调灭）；非零输入保底 1，避免四舍五入灭屏。
    if value == 0 {
        return 0;
    }
    (value.min(100).saturating_mul(max) / 100).max(1)
}

/// 设备路径归一化到「设备实例路径」形态并大写，使两侧可精确相等：
/// - 设备接口路径 `\\?\DISPLAY#SHP1574#4&2418e718&0&UID8388688#{e6f07b5f-…}`
///   → 去 `\\?\`、`#`→`\`、砍掉 `\{GUID}` 尾段；
/// - WMI InstanceName `DISPLAY\SHP1574\4&2418e718&0&UID8388688_0`
///   → 砍掉 `_<数字>` 尾缀。
pub fn normalize_device_id(s: &str) -> String {
    let mut n = s.trim().trim_start_matches(r"\\?\").replace('#', "\\");
    if let Some(pos) = n.find("\\{") {
        n.truncate(pos);
    }
    if let Some(pos) = n.rfind('_') {
        if n[pos + 1..].chars().all(|c| c.is_ascii_digit()) && pos + 1 < n.len() {
            n.truncate(pos);
        }
    }
    n.trim_end_matches('\\').to_uppercase()
}

/// WMI InstanceName → GDI 设备名（精确归一化相等，其次互为前缀）。
pub fn match_wmi_instance(instance: &str, entries: &[(String, String)]) -> Option<String> {
    let n = normalize_device_id(instance);
    if let Some((gdi, _)) = entries.iter().find(|(_, id)| normalize_device_id(id) == n) {
        return Some(gdi.clone());
    }
    entries
        .iter()
        .find(|(_, id)| {
            let i = normalize_device_id(id);
            i.len() >= 8 && n.len() >= 8 && (n.starts_with(&i) || i.starts_with(&n))
        })
        .map(|(gdi, _)| gdi.clone())
}

/// 枚举显示器亮度通道（DDC/CI 外接屏 + WMI 内置屏）。
pub fn list_displays() -> Result<Vec<DisplayEntry>, String> {
    #[cfg(windows)]
    {
        imp::list_displays()
    }
    #[cfg(not(windows))]
    {
        Err("亮度控制仅支持 Windows".to_string())
    }
}

/// 按 `key` 写一次亮度（0–100）。未知通道与硬件失败都回 Err。
pub fn set_brightness(key: &str, value: u32) -> Result<(), String> {
    let value = value.min(100);
    #[cfg(windows)]
    {
        imp::write(key, value)
    }
    #[cfg(not(windows))]
    {
        let _ = (key, value);
        Err("亮度控制仅支持 Windows".to_string())
    }
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::collections::HashMap;

    /* ---------------- COM 守卫（与主进程 win_com 同语义） ---------------- */

    /// `CoInitializeEx` / `CoUninitialize` 配对守卫。
    ///
    /// - S_OK / S_FALSE：本次增加了线程 COM 引用计数 → Drop 配对 uninit；
    /// - `RPC_E_CHANGED_MODE`：线程已在另一种套间，COM **可用**但本次没有初始化
    ///   → 不配对 uninit（否则会拆掉同线程别的任务仍在用的套间）。
    pub(super) struct ComGuard {
        uninit: bool,
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.uninit {
                // SAFETY: 与上面的 CoInitializeEx 成功调用一一配对。
                unsafe { windows::Win32::System::Com::CoUninitialize() };
            }
        }
    }

    fn com_init() -> Result<ComGuard, String> {
        use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
        use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

        // SAFETY: 无参数；返回 HRESULT 由分支处理。
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr.is_ok() {
            return Ok(ComGuard { uninit: true });
        }
        if hr == RPC_E_CHANGED_MODE {
            return Ok(ComGuard { uninit: false });
        }
        Err("COM 初始化失败".to_string())
    }

    fn utf16_to_string(buf: &[u16]) -> String {
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..end]).trim().to_string()
    }

    /* ---------------- GDI 枚举 ---------------- */

    struct GdiEntry {
        hmon: windows::Win32::Graphics::Gdi::HMONITOR,
        gdi: String,
        device_id: String,
        device_string: String,
        x: i32,
        y: i32,
        w: u32,
        h: u32,
    }

    unsafe extern "system" fn enum_monitors_cb(
        hmon: windows::Win32::Graphics::Gdi::HMONITOR,
        _hdc: windows::Win32::Graphics::Gdi::HDC,
        rect: *mut windows::Win32::Foundation::RECT,
        lparam: windows::Win32::Foundation::LPARAM,
    ) -> windows::core::BOOL {
        // SAFETY: lparam 由调用方以 `&mut Vec<...>` 的地址传入，回调期间有效。
        let out = &mut *(lparam.0
            as *mut Vec<(windows::Win32::Graphics::Gdi::HMONITOR, i32, i32, i32, i32)>);
        // SAFETY: 系统保证 rect 指向一个有效的 RECT。
        let r = *rect;
        out.push((hmon, r.left, r.top, r.right, r.bottom));
        windows::core::BOOL::from(true)
    }

    fn gdi_name_of(hmon: windows::Win32::Graphics::Gdi::HMONITOR) -> String {
        use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MONITORINFO, MONITORINFOEXW};
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
        // SAFETY: info 是本栈上的有效结构，cbSize 已按约定填好。
        unsafe {
            if GetMonitorInfoW(hmon, &mut info as *mut _ as *mut MONITORINFO).as_bool() {
                utf16_to_string(&info.szDevice)
            } else {
                String::new()
            }
        }
    }

    /// 枚举当前所有 HMONITOR，附 GDI 设备名、监视器级 DeviceID/DeviceString 与矩形。
    fn collect_gdi_entries() -> Result<Vec<GdiEntry>, String> {
        use windows::Win32::Foundation::LPARAM;
        use windows::Win32::Graphics::Gdi::{
            EnumDisplayDevicesW, EnumDisplayMonitors, DISPLAY_DEVICEW, HMONITOR,
        };

        let mut raw: Vec<(HMONITOR, i32, i32, i32, i32)> = Vec::new();
        // SAFETY: 回调只往本栈上的 raw 追加；LPARAM 指向它且在调用期间有效。
        unsafe {
            if !EnumDisplayMonitors(
                None,
                None,
                Some(enum_monitors_cb),
                LPARAM(&mut raw as *mut _ as isize),
            )
            .as_bool()
            {
                return Err("EnumDisplayMonitors 失败".to_string());
            }
        }

        // 适配器级 + 监视器级 EnumDisplayDevices：DeviceID 取设备接口路径
        // （EDD_GET_DEVICE_INTERFACE_NAME），归一化后与 WMI InstanceName 精确相等；
        // 不带该标志拿到的是 `MONITOR\…\{class GUID}\0001`，与 WMI 无法对应。
        let mut adapter_info: HashMap<String, (String, String)> = HashMap::new();
        // SAFETY: 两次 EnumDisplayDevicesW 都只写本栈上的 DISPLAY_DEVICEW。
        unsafe {
            use windows::Win32::UI::WindowsAndMessaging::EDD_GET_DEVICE_INTERFACE_NAME;
            let mut adapter = DISPLAY_DEVICEW {
                cb: std::mem::size_of::<DISPLAY_DEVICEW>() as u32,
                ..Default::default()
            };
            let mut i = 0u32;
            while EnumDisplayDevicesW(None, i, &mut adapter, 0).as_bool() {
                let gdi = utf16_to_string(&adapter.DeviceName);
                let mut mon = DISPLAY_DEVICEW {
                    cb: std::mem::size_of::<DISPLAY_DEVICEW>() as u32,
                    ..Default::default()
                };
                if EnumDisplayDevicesW(
                    windows::core::PCWSTR(adapter.DeviceName.as_ptr()),
                    0,
                    &mut mon,
                    EDD_GET_DEVICE_INTERFACE_NAME,
                )
                .as_bool()
                {
                    adapter_info.entry(gdi).or_insert((
                        utf16_to_string(&mon.DeviceID),
                        utf16_to_string(&mon.DeviceString),
                    ));
                }
                i += 1;
            }
        }

        Ok(raw
            .into_iter()
            .map(|(hmon, l, t, r, b)| {
                let gdi = gdi_name_of(hmon);
                let (device_id, device_string) =
                    adapter_info.get(&gdi).cloned().unwrap_or_default();
                GdiEntry {
                    hmon,
                    gdi,
                    device_id,
                    device_string,
                    x: l,
                    y: t,
                    w: (r - l).max(0) as u32,
                    h: (b - t).max(0) as u32,
                }
            })
            .collect())
    }

    fn find_hmonitor_by_gdi(gdi: &str) -> Option<windows::Win32::Graphics::Gdi::HMONITOR> {
        collect_gdi_entries()
            .ok()?
            .into_iter()
            .find(|e| e.gdi == gdi)
            .map(|e| e.hmon)
    }

    /* ---------------- DDC/CI ---------------- */

    fn ddc_probe(
        hmon: windows::Win32::Graphics::Gdi::HMONITOR,
    ) -> Result<(String, u32, u32), String> {
        use windows::Win32::Devices::Display::{
            DestroyPhysicalMonitor, GetNumberOfPhysicalMonitorsFromHMONITOR,
            GetPhysicalMonitorsFromHMONITOR, GetVCPFeatureAndVCPFeatureReply, MC_VCP_CODE_TYPE,
            PHYSICAL_MONITOR,
        };

        // SAFETY: monitors 由系统填充；每条句柄都在函数末尾 DestroyPhysicalMonitor。
        unsafe {
            let mut count = 0u32;
            GetNumberOfPhysicalMonitorsFromHMONITOR(hmon, &mut count)
                .map_err(|e| format!("无物理监视器句柄: {e}"))?;
            if count == 0 {
                return Err("该屏无物理监视器".to_string());
            }
            let mut monitors = vec![PHYSICAL_MONITOR::default(); count as usize];
            GetPhysicalMonitorsFromHMONITOR(hmon, &mut monitors)
                .map_err(|e| format!("打开物理监视器失败: {e}"))?;
            let result = (|| {
                let m = &monitors[0];
                // PHYSICAL_MONITOR 是 packed 结构：先按值拷出字段再借用。
                let desc_buf = m.szPhysicalMonitorDescription;
                let desc = utf16_to_string(&desc_buf);
                let mut ty = MC_VCP_CODE_TYPE::default();
                let mut cur = 0u32;
                let mut max = 0u32;
                // dxva2 该族 API 返回裸 i32（非 0 = 成功）。
                if GetVCPFeatureAndVCPFeatureReply(
                    m.hPhysicalMonitor,
                    VCP_LUMINANCE,
                    Some(&mut ty),
                    &mut cur,
                    Some(&mut max),
                ) == 0
                {
                    return Err("DDC/CI 无响应".to_string());
                }
                Ok((desc, vcp_to_percent(cur, max)?, max))
            })();
            for m in &monitors {
                let _ = DestroyPhysicalMonitor(m.hPhysicalMonitor);
            }
            result
        }
    }

    /// 按 GDI 设备名写物理监视器 `index` 的亮度。
    /// 写入前重新枚举 + 重新读 max（拓扑可能在 list 之后变化）。
    fn ddc_write(gdi: &str, index: usize, value: u32) -> Result<(), String> {
        use windows::Win32::Devices::Display::{
            DestroyPhysicalMonitor, GetNumberOfPhysicalMonitorsFromHMONITOR,
            GetPhysicalMonitorsFromHMONITOR, GetVCPFeatureAndVCPFeatureReply, SetVCPFeature,
            MC_VCP_CODE_TYPE, PHYSICAL_MONITOR,
        };

        let hmon = find_hmonitor_by_gdi(gdi).ok_or_else(|| format!("显示器 {gdi} 不存在"))?;
        // SAFETY: 同 ddc_probe；句柄全部在末尾释放。
        unsafe {
            let mut count = 0u32;
            GetNumberOfPhysicalMonitorsFromHMONITOR(hmon, &mut count)
                .map_err(|e| format!("无物理监视器句柄: {e}"))?;
            if count == 0 || index >= count as usize {
                return Err("该屏无物理监视器".to_string());
            }
            let mut monitors = vec![PHYSICAL_MONITOR::default(); count as usize];
            GetPhysicalMonitorsFromHMONITOR(hmon, &mut monitors)
                .map_err(|e| format!("打开物理监视器失败: {e}"))?;
            let result = (|| {
                let m = &monitors[index];
                let mut ty = MC_VCP_CODE_TYPE::default();
                let mut cur = 0u32;
                let mut max = 0u32;
                if GetVCPFeatureAndVCPFeatureReply(
                    m.hPhysicalMonitor,
                    VCP_LUMINANCE,
                    Some(&mut ty),
                    &mut cur,
                    Some(&mut max),
                ) == 0
                {
                    return Err("DDC/CI 无响应".to_string());
                }
                if max == 0 {
                    return Err("VCP 0x10 值域为 0".to_string());
                }
                if SetVCPFeature(
                    m.hPhysicalMonitor,
                    VCP_LUMINANCE,
                    percent_to_vcp(value, max),
                ) == 0
                {
                    return Err("写入亮度失败".to_string());
                }
                Ok(())
            })();
            for m in &monitors {
                let _ = DestroyPhysicalMonitor(m.hPhysicalMonitor);
            }
            result
        }
    }

    /* ---------------- WMI（内置屏） ---------------- */

    /// 连接 `root\wmi`。调用方必须先持有 [`ComGuard`]。
    fn wmi_connect() -> Result<windows::Win32::System::Wmi::IWbemServices, String> {
        use windows::Win32::System::Com::{
            CoCreateInstance, CoSetProxyBlanket, CLSCTX_INPROC_SERVER, EOAC_NONE,
            RPC_C_AUTHN_LEVEL_CALL, RPC_C_IMP_LEVEL_IMPERSONATE,
        };
        use windows::Win32::System::Wmi::{IWbemLocator, IWbemServices, WbemLocator};

        // SAFETY: COM 接口调用；服务对象在返回值里移交所有权。
        unsafe {
            let locator: IWbemLocator = CoCreateInstance(&WbemLocator, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| format!("无法创建 WbemLocator: {e}"))?;
            let services: IWbemServices = locator
                .ConnectServer(
                    &windows::core::BSTR::from("ROOT\\WMI"),
                    &windows::core::BSTR::new(),
                    &windows::core::BSTR::new(),
                    &windows::core::BSTR::new(),
                    0,
                    &windows::core::BSTR::new(),
                    None,
                )
                .map_err(|e| format!("连接 root\\wmi 失败: {e}"))?;
            // WMI 惯例：代理上设置调用级认证 + 模拟，否则部分机器 ExecQuery
            // 返回 E_ACCESSDENIED。RPC_AUTHN_WINNT=10 / RPC_AUTHZ_NONE=0 按值写入。
            let _ = CoSetProxyBlanket(
                &services,
                10,
                0,
                None,
                RPC_C_AUTHN_LEVEL_CALL,
                RPC_C_IMP_LEVEL_IMPERSONATE,
                None,
                EOAC_NONE,
            );
            Ok(services)
        }
    }

    /// 读对象字符串属性（BSTR；其他类型安全降级 None）。
    unsafe fn wmi_get_string(
        obj: &windows::Win32::System::Wmi::IWbemClassObject,
        field: &str,
    ) -> Option<String> {
        use windows::Win32::System::Variant::{VariantClear, VARIANT, VT_BSTR};

        let name: Vec<u16> = field.encode_utf16().chain([0]).collect();
        let mut val = VARIANT::default();
        if obj
            .Get(
                windows::core::PCWSTR(name.as_ptr()),
                0,
                &mut val,
                None,
                None,
            )
            .is_err()
        {
            return None;
        }
        let out = if (*val.Anonymous.Anonymous).vt == VT_BSTR {
            let b = &*(*val.Anonymous.Anonymous).Anonymous.bstrVal;
            Some(b.to_string())
        } else {
            None
        };
        let _ = VariantClear(&mut val);
        out
    }

    /// 读对象数值属性（I4 / UI4；其他类型 None）。
    unsafe fn wmi_get_u32(
        obj: &windows::Win32::System::Wmi::IWbemClassObject,
        field: &str,
    ) -> Option<u32> {
        use windows::Win32::System::Variant::{VariantClear, VARIANT, VT_I4, VT_UI4};

        let name: Vec<u16> = field.encode_utf16().chain([0]).collect();
        let mut val = VARIANT::default();
        if obj
            .Get(
                windows::core::PCWSTR(name.as_ptr()),
                0,
                &mut val,
                None,
                None,
            )
            .is_err()
        {
            return None;
        }
        let vt = (*val.Anonymous.Anonymous).vt;
        let out = if vt == VT_I4 {
            Some((*val.Anonymous.Anonymous).Anonymous.lVal as u32)
        } else if vt == VT_UI4 {
            Some((*val.Anonymous.Anonymous).Anonymous.ulVal)
        } else {
            None
        };
        let _ = VariantClear(&mut val);
        out
    }

    /// 枚举 `WmiMonitorBrightness` 的 (InstanceName, CurrentBrightness)。
    fn wmi_list_brightness() -> Result<Vec<(String, u32)>, String> {
        use windows::Win32::System::Wmi::{
            IEnumWbemClassObject, WBEM_FLAG_FORWARD_ONLY, WBEM_FLAG_RETURN_IMMEDIATELY,
            WBEM_INFINITE,
        };

        // 守卫声明最先：所有 WMI 接口对象析构后才 CoUninitialize。
        let _com = com_init()?;
        let services = wmi_connect()?;
        // SAFETY: COM 接口调用；枚举对象在作用域结束时释放。
        unsafe {
            let enum_: IEnumWbemClassObject = services
                .ExecQuery(
                    &windows::core::BSTR::from("WQL"),
                    &windows::core::BSTR::from(
                        "SELECT InstanceName, CurrentBrightness FROM WmiMonitorBrightness",
                    ),
                    WBEM_FLAG_FORWARD_ONLY | WBEM_FLAG_RETURN_IMMEDIATELY,
                    None,
                )
                .map_err(|e| format!("WmiMonitorBrightness 查询失败: {e}"))?;
            let mut out = Vec::new();
            loop {
                let mut buf: [Option<windows::Win32::System::Wmi::IWbemClassObject>; 1] = [None];
                let mut got = 0u32;
                let hr = enum_.Next(WBEM_INFINITE, &mut buf, &mut got);
                if hr.is_err() || got == 0 {
                    break;
                }
                let Some(item) = buf[0].take() else { break };
                if let Some(instance) = wmi_get_string(&item, "InstanceName") {
                    out.push((
                        instance,
                        wmi_get_u32(&item, "CurrentBrightness").unwrap_or(100),
                    ));
                }
            }
            Ok(out)
        }
    }

    /// 内置屏写入：枚举 `WmiMonitorBrightnessMethods` 实例（取 `__PATH` 精确
    /// 对象路径，避免手拼 WMI 转义），匹配 InstanceName 后 ExecMethod
    /// `WmiSetBrightness(Timeout=0, Brightness=value)`。
    fn wmi_set_brightness(instance: &str, value: u32) -> Result<(), String> {
        use windows::Win32::System::Variant::{VariantClear, VariantInit, VARIANT, VT_I4};
        use windows::Win32::System::Wmi::{
            IEnumWbemClassObject, IWbemClassObject, WBEM_FLAG_FORWARD_ONLY,
            WBEM_FLAG_RETURN_IMMEDIATELY, WBEM_GENERIC_FLAG_TYPE, WBEM_INFINITE,
        };

        let _com = com_init()?;
        let services = wmi_connect()?;
        // SAFETY: COM 接口调用；所有接口对象在作用域结束时释放。
        unsafe {
            let enum_: IEnumWbemClassObject = services
                .ExecQuery(
                    &windows::core::BSTR::from("WQL"),
                    &windows::core::BSTR::from("SELECT * FROM WmiMonitorBrightnessMethods"),
                    WBEM_FLAG_FORWARD_ONLY | WBEM_FLAG_RETURN_IMMEDIATELY,
                    None,
                )
                .map_err(|e| format!("WmiMonitorBrightnessMethods 查询失败: {e}"))?;
            let mut target: Option<(String, IWbemClassObject)> = None;
            loop {
                let mut buf: [Option<IWbemClassObject>; 1] = [None];
                let mut got = 0u32;
                if enum_.Next(WBEM_INFINITE, &mut buf, &mut got).is_err() || got == 0 {
                    break;
                }
                let Some(item) = buf[0].take() else { break };
                if let Some(name) = wmi_get_string(&item, "InstanceName") {
                    if name == instance {
                        let path = wmi_get_string(&item, "__PATH")
                            .ok_or_else(|| "无法读取 WMI 对象路径".to_string())?;
                        target = Some((path, item));
                        break;
                    }
                }
            }
            let (path, _item) = target.ok_or_else(|| format!("未找到亮度方法实例: {instance}"))?;

            // 方法输入签名必须从「类定义」对象取：对实例调用 GetMethod 会得到
            // WBEM_E_INVALID_METHOD 0x8004101E（真机诊断测试抓出）。
            let mut class_obj: Option<IWbemClassObject> = None;
            services
                .GetObject(
                    &windows::core::BSTR::from("WmiMonitorBrightnessMethods"),
                    WBEM_GENERIC_FLAG_TYPE(0),
                    None,
                    Some(&mut class_obj),
                    None,
                )
                .map_err(|e| format!("无法取得 WmiMonitorBrightnessMethods 类定义: {e}"))?;
            let class = class_obj.ok_or_else(|| "类定义为空".to_string())?;
            let method_name: Vec<u16> = "WmiSetBrightness".encode_utf16().chain([0]).collect();
            let mut in_sig: Option<IWbemClassObject> = None;
            let mut out_sig: Option<IWbemClassObject> = None;
            class
                .GetMethod(
                    windows::core::PCWSTR(method_name.as_ptr()),
                    0,
                    &mut in_sig,
                    &mut out_sig,
                )
                .map_err(|e| format!("无法取得 WmiSetBrightness 签名: {e}"))?;
            let in_params = in_sig
                .and_then(|s| s.SpawnInstance(0).ok())
                .ok_or_else(|| "无法构造方法参数".to_string())?;

            let put_i4 = |obj: &IWbemClassObject, field: &str, v: i32| -> Result<(), String> {
                let name: Vec<u16> = field.encode_utf16().chain([0]).collect();
                let mut val: VARIANT = VariantInit();
                (*val.Anonymous.Anonymous).vt = VT_I4;
                (*val.Anonymous.Anonymous).Anonymous.lVal = v;
                let r = obj.Put(windows::core::PCWSTR(name.as_ptr()), 0, &val, 0);
                let _ = VariantClear(&mut val);
                r.map_err(|e| format!("写入参数 {field} 失败: {e}"))
            };
            put_i4(&in_params, "Timeout", 0)?;
            put_i4(&in_params, "Brightness", value as i32)?;

            services
                .ExecMethod(
                    &windows::core::BSTR::from(path),
                    &windows::core::BSTR::from("WmiSetBrightness"),
                    WBEM_GENERIC_FLAG_TYPE(0),
                    None,
                    &in_params,
                    None,
                    None,
                )
                .map_err(|e| format!("WmiSetBrightness 执行失败: {e}"))
        }
    }

    /* ---------------- 组装 ---------------- */

    /// WMI 内置屏枚举失败 → 按「无内置屏」降级（台式机/无权限机器是正常状态，
    /// 上抛会把外接屏亮度一起打没）；GDI 枚举失败才是硬错误。
    fn wmi_or_empty(r: Result<Vec<(String, u32)>, String>) -> Vec<(String, u32)> {
        match r {
            Ok(v) => v,
            Err(e) => {
                log::warn!("display-host: WMI 内置屏枚举失败，按「无内置屏」降级: {e}");
                Vec::new()
            }
        }
    }

    pub(super) fn list_displays() -> Result<Vec<DisplayEntry>, String> {
        let gdi_entries = collect_gdi_entries()?;

        // P2-12：WMI 与各屏 DDC 探测互相独立，串行时一块无响应屏会吃掉
        // 整次 12s 预算。这里并行探测（WMI 4s、DDC 总计 8s），单个超时只把
        // 那一路标成 supported=false。
        let (wmi_tx, wmi_rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = wmi_tx.send(wmi_list_brightness());
        });
        let wmi = match wmi_rx.recv_timeout(std::time::Duration::from_secs(4)) {
            Ok(result) => wmi_or_empty(result),
            Err(_) => {
                log::warn!("display-host: WMI 枚举超时（4s），按「无内置屏」降级");
                Vec::new()
            }
        };
        let all_ids: Vec<(String, String)> = gdi_entries
            .iter()
            .map(|e| (e.gdi.clone(), e.device_id.clone()))
            .collect();
        let wmi_gdi: Vec<Option<String>> = wmi
            .iter()
            .map(|(inst, _)| match_wmi_instance(inst, &all_ids))
            .collect();

        // 先确定每个 GDI 设备是否走 internal 通道（WMI 实例只可被消费一次）。
        let mut internal_wi: Vec<Option<usize>> = vec![None; gdi_entries.len()];
        let mut consumed_wmi: Vec<usize> = Vec::new();
        for (idx, e) in gdi_entries.iter().enumerate() {
            if let Some(wi) = wmi_gdi
                .iter()
                .position(|g| g.as_deref() == Some(e.gdi.as_str()))
            {
                if !consumed_wmi.contains(&wi) {
                    consumed_wmi.push(wi);
                    internal_wi[idx] = Some(wi);
                }
            }
        }

        // 外接屏并行探测。HMONITOR 不是 Send：只传裸值，线程内重建。
        type ProbeResult = Result<(String, u32, u32), String>;
        let (probe_tx, probe_rx) = std::sync::mpsc::channel::<(usize, ProbeResult)>();
        let mut waiting = 0usize;
        for (idx, e) in gdi_entries.iter().enumerate() {
            if internal_wi[idx].is_some() {
                continue;
            }
            waiting += 1;
            let raw = e.hmon.0 as isize;
            let tx = probe_tx.clone();
            std::thread::spawn(move || {
                let hmon = windows::Win32::Graphics::Gdi::HMONITOR(raw as *mut core::ffi::c_void);
                let _ = tx.send((idx, ddc_probe(hmon)));
            });
        }
        drop(probe_tx);
        let mut probes: Vec<Option<ProbeResult>> = gdi_entries.iter().map(|_| None).collect();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
        while waiting > 0 {
            let remain = deadline.saturating_duration_since(std::time::Instant::now());
            if remain.is_zero() {
                log::warn!("display-host: DDC 探测总预算 8s 用尽，未返回的屏幕标记为不可用");
                break;
            }
            match probe_rx.recv_timeout(remain) {
                Ok((idx, result)) => {
                    probes[idx] = Some(result);
                    waiting -= 1;
                }
                Err(_) => break,
            }
        }

        let mut out: Vec<DisplayEntry> = Vec::new();
        for (idx, e) in gdi_entries.iter().enumerate() {
            let fallback_label = if e.device_string.is_empty() {
                format!("显示器 {}", idx + 1)
            } else {
                e.device_string.clone()
            };

            if let Some(wi) = internal_wi[idx] {
                out.push(DisplayEntry {
                    key: format!("wmi:{}", wmi[wi].0),
                    label: fallback_label,
                    kind: "internal".to_string(),
                    supported: true,
                    current: Some(wmi[wi].1),
                    gdi: e.gdi.clone(),
                    x: e.x,
                    y: e.y,
                    width: e.w,
                    height: e.h,
                });
                continue;
            }

            let probe = probes[idx]
                .take()
                .unwrap_or_else(|| Err("DDC 探测超时".to_string()));
            let (supported, current, label) = match probe {
                Ok((desc, percent, _max)) => (
                    true,
                    Some(percent),
                    if desc.is_empty() {
                        fallback_label
                    } else {
                        desc
                    },
                ),
                Err(_) => (false, None, fallback_label),
            };
            out.push(DisplayEntry {
                key: format!("ddc:{}#0", e.gdi),
                label,
                kind: "ddc".to_string(),
                supported,
                current,
                gdi: e.gdi.clone(),
                x: e.x,
                y: e.y,
                width: e.w,
                height: e.h,
            });
        }

        // 未匹配到任何 GDI 设备的 WMI 实例（映射罕见的边角）→ 仍列出。
        for (wi, (inst, level)) in wmi.iter().enumerate() {
            if !consumed_wmi.contains(&wi) && wmi_gdi[wi].is_none() {
                out.push(DisplayEntry {
                    key: format!("wmi:{inst}"),
                    label: "内置显示屏".to_string(),
                    kind: "internal".to_string(),
                    supported: true,
                    current: Some(*level),
                    gdi: String::new(),
                    x: 0,
                    y: 0,
                    width: 0,
                    height: 0,
                });
            }
        }

        Ok(out)
    }

    pub(super) fn write(key: &str, value: u32) -> Result<(), String> {
        match parse_write_key(key) {
            Some(WriteChannel::Wmi { instance }) => wmi_set_brightness(&instance, value),
            Some(WriteChannel::Ddc { gdi, index }) => ddc_write(&gdi, index, value),
            None => Err(format!("未知亮度通道: {key}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_key_roundtrip() {
        assert_eq!(
            parse_write_key(r"ddc:\\.\DISPLAY1#0"),
            Some(WriteChannel::Ddc {
                gdi: r"\\.\DISPLAY1".to_string(),
                index: 0
            })
        );
        assert_eq!(
            parse_write_key(r"ddc:\\.\DISPLAY2#3"),
            Some(WriteChannel::Ddc {
                gdi: r"\\.\DISPLAY2".to_string(),
                index: 3
            })
        );
        assert_eq!(
            parse_write_key(r"wmi:DISPLAY\SHP1574\4&1&UID0_0"),
            Some(WriteChannel::Wmi {
                instance: r"DISPLAY\SHP1574\4&1&UID0_0".to_string()
            })
        );
        assert_eq!(parse_write_key("bogus"), None);
        assert_eq!(parse_write_key("ddc:"), None);
        assert_eq!(parse_write_key("ddc:\\\\.\\DISPLAY1"), None);
    }

    #[test]
    fn vcp_scaling_roundtrip() {
        assert_eq!(vcp_to_percent(50, 100).expect("ok"), 50);
        assert_eq!(vcp_to_percent(0, 100).expect("ok"), 0);
        assert_eq!(vcp_to_percent(100, 100).expect("ok"), 100);
        // 超量程按上限截断。
        assert_eq!(vcp_to_percent(255, 100).expect("ok"), 100);
        assert!(vcp_to_percent(10, 0).is_err());
        assert_eq!(percent_to_vcp(50, 100), 50);
        assert_eq!(percent_to_vcp(0, 100), 0);
        // 非零输入不得被四舍五入成灭屏。
        assert_eq!(percent_to_vcp(1, 10).max(1), 1);
        assert_eq!(percent_to_vcp(100, 255), 255);
    }

    #[test]
    fn normalize_handles_device_interface_and_wmi_forms() {
        let iface =
            r"\\?\DISPLAY#SHP1574#4&2418e718&0&UID8388688#{e6f07b5f-ee97-4a90-b076-33f57bf4eaa7}";
        let wmi = r"DISPLAY\SHP1574\4&2418e718&0&UID8388688_0";
        assert_eq!(normalize_device_id(iface), normalize_device_id(wmi));
        assert_eq!(
            normalize_device_id(iface),
            r"DISPLAY\SHP1574\4&2418E718&0&UID8388688"
        );
    }

    #[test]
    fn wmi_instance_matching_prefers_exact_then_prefix() {
        let entries = vec![
            (
                r"\\.\DISPLAY1".to_string(),
                r"\\?\DISPLAY#AAA#1#{GUID}".to_string(),
            ),
            (
                r"\\.\DISPLAY2".to_string(),
                r"\\?\DISPLAY#BBB#2#{GUID}".to_string(),
            ),
        ];
        assert_eq!(
            match_wmi_instance(r"DISPLAY\AAA\1_0", &entries),
            Some(r"\\.\DISPLAY1".to_string())
        );
        // 前缀匹配也接受（不同后缀的设备实例）。
        assert_eq!(
            match_wmi_instance(r"DISPLAY\BBB\2_1", &entries),
            Some(r"\\.\DISPLAY2".to_string())
        );
        assert_eq!(match_wmi_instance(r"DISPLAY\CCC\9_0", &entries), None);
    }
}
