//! capture-host：GDI 抓屏（M5.2 / ADR-0013）。
//!
//! 只接 `Capture`：帧由本进程编码落盘，管道只回元数据。

use host_protocol::{HostKind, HostOp, HostOutcome};

struct CaptureHost;

impl vela_hosts::HostHandler for CaptureHost {
    fn handle(&self, _ctx: &vela_hosts::HostCtx, op: HostOp) -> HostOutcome {
        match op {
            HostOp::Capture {
                x,
                y,
                width,
                height,
                out_path,
            } => match vela_hosts::capture::capture_to_png(x, y, width, height, &out_path) {
                Ok(report) => HostOutcome::Capture(report),
                Err(message) => HostOutcome::Err { message },
            },
            other => HostOutcome::Err {
                message: format!("capture-host 不支持该能力: {other:?}"),
            },
        }
    }
}

fn main() {
    vela_hosts::run_host(HostKind::Capture, Box::new(CaptureHost));
}
