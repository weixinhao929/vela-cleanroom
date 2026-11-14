//! display-host：DDC/CI 与 WMI 亮度（M5.3 / ADR-0013）。
//!
//! 只做硬件事实（枚举 / 读 / 写）；防抖、槽位映射与降级事件在主进程。

use host_protocol::{HostKind, HostOp, HostOutcome};

struct DisplayHost;

impl vela_hosts::HostHandler for DisplayHost {
    fn handle(&self, _ctx: &vela_hosts::HostCtx, op: HostOp) -> HostOutcome {
        match op {
            HostOp::ListDisplays => match vela_hosts::display::list_displays() {
                Ok(displays) => HostOutcome::Displays { displays },
                Err(message) => HostOutcome::Err { message },
            },
            HostOp::SetBrightness { key, value } => {
                match vela_hosts::display::set_brightness(&key, value) {
                    Ok(()) => HostOutcome::Ok,
                    Err(message) => HostOutcome::Err { message },
                }
            }
            other => HostOutcome::Err {
                message: format!("display-host 不支持该能力: {other:?}"),
            },
        }
    }
}

fn main() {
    vela_hosts::run_host(HostKind::Display, Box::new(DisplayHost));
}
