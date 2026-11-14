# 图标源与移动端产物

- `../app-icon-source.jpg`：应用图标源文件，`npm run tauri icon` 从这里重新生成全部尺寸。
- `android/`、`ios/`：`tauri icon` 一并生成的移动端图标（35 个、约 382KB）。本产品是
  Windows-only（`tauri.conf.json` 的 `bundle.icon` 只列 Windows/macOS 图标），运行时
  与 NSIS/MSI 打包都不消费它们；移到这里只为保留「重新生成」的参考，**不要**再接进
  `bundle.icon`。
