//! 运维上下文（M5）：启动熔断与安全模式。
//!
//! 卫星进程监督器不在这里：**多个上下文都要调它**（taskbar / system / shell），
//! 属于共享基础设施，落在 `shared/host_supervisor.rs`。`startup_guard` 反过来
//! 只在启动路径用一次，留在本上下文。

pub mod startup_guard;
