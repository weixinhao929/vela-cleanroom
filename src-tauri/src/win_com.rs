//! COM 套间守卫（P2-8）：`CoInitializeEx` / `CoUninitialize` 的唯一入口。
//!
//! 语义（与既有各模块逐条一致）：
//! - S_OK / S_FALSE：本次调用增加了线程 COM 引用计数 → guard Drop 时配对
//!   `CoUninitialize`；
//! - `RPC_E_CHANGED_MODE`：线程已是另一种套间，COM **可用**但本次没有初始化
//!   → 返回 guard 但不配对 uninit（否则会提前拆掉别的任务仍在用的套间）；
//! - 其他失败 → None（调用方按不可用降级）。
//!
//! 调用方必须把 guard 声明在所有 COM 接口对象之前（Rust 逆序析构保证接口先释放）。

#[cfg(windows)]
#[derive(Clone, Copy)]
pub(crate) enum Apartment {
    Sta,
    Mta,
}

#[cfg(windows)]
pub(crate) struct ComGuard {
    uninit: bool,
}

#[cfg(windows)]
impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.uninit {
            unsafe { windows::Win32::System::Com::CoUninitialize() };
        }
    }
}

/// 进入 COM 套间；返回 guard 与「是否可用」标志。
#[cfg(windows)]
pub(crate) fn enter(apt: Apartment) -> Option<ComGuard> {
    use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows::Win32::System::Com::{
        CoInitializeEx, COINIT_APARTMENTTHREADED, COINIT_MULTITHREADED,
    };

    let mode = match apt {
        Apartment::Sta => COINIT_APARTMENTTHREADED,
        Apartment::Mta => COINIT_MULTITHREADED,
    };
    let hr = unsafe { CoInitializeEx(None, mode) };
    if hr.is_ok() {
        return Some(ComGuard { uninit: true });
    }
    if hr == RPC_E_CHANGED_MODE {
        return Some(ComGuard { uninit: false });
    }
    None
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn enter_is_idempotent_and_reentrant() {
        // 同一线程连续进入：第二次应是 S_FALSE（仍返回 guard），两次 Drop
        // 各配对一次 CoUninitialize；进入另一种套间应拿到不配对的 guard。
        let sta = enter(Apartment::Sta).expect("STA 套间可用");
        let sta_again = enter(Apartment::Sta).expect("同套间重复进入应成功");
        let mta = enter(Apartment::Mta).expect("跨套间请求应返回可用 guard");
        drop(mta);
        drop(sta_again);
        drop(sta);
    }

    #[test]
    fn enter_after_full_drop_succeeds() {
        {
            let guard = enter(Apartment::Sta).expect("first enter");
            drop(guard);
        }
        let guard = enter(Apartment::Sta).expect("re-enter after uninit");
        drop(guard);
    }
}
