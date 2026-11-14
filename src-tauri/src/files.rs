//! Desktop file browsing for the File Browser widget.
//!
//! Exposes commands that list a directory (defaulting to the user's Desktop),
//! returning each entry's name, path, kind, size and modified time, and that
//! open a file/folder in the system.
//!
//! 本文件现在是**门面**：实现按 seam 拆到 `files/` 下，公开路径
//! （`files::list_directory` 等）由下面的 `pub use` 原样保留，
//! `lib.rs` 的 `generate_handler![...]` 与其它模块的 `crate::files::…`
//! 调用一处都不用改。

mod app_icon;
mod apps;
mod browse;
mod classify;
mod common;
mod image;
mod open;
mod picker;
mod recycle;
mod search;
mod sketch;
mod thumb;
mod transfer;

/* 跨上下文依赖的唯一出口：`lint:contexts` 的边键按**文件路径**登记，子模块
经 `super::shell_open` 访问，既有的 `files.rs -> shell_open.rs` 边保持不变。 */
pub(crate) use crate::shell_open;

pub use app_icon::*;
pub use apps::*;
pub use browse::*;
pub use classify::*;
pub use common::*;
pub use image::*;
pub use open::*;
pub use picker::*;
pub use recycle::*;
pub use search::*;
pub use sketch::*;
pub use thumb::*;
pub use transfer::*;
