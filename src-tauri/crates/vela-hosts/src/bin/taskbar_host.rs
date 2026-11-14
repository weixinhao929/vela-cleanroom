//! taskbar-host：注入、管道会话与恢复（M5.4 / ADR-0013）。
//!
//! 会话执行面归本进程；配置权威、状态求值与外观消息构造在主进程。
//! 强杀本进程 → DLL 侧持有的管道服务端句柄失效 → explorer 自动恢复默认外观。

use host_protocol::HostKind;

fn main() {
    vela_hosts::run_host(
        HostKind::Taskbar,
        Box::new(vela_hosts::taskbar::TaskbarHost::new()),
    );
}
