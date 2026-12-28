# 小黑笔记 Android 壳（`cn.babelgo.heinote`）

极薄原生 Kotlin WebView 壳，直接连接用户自托管的小黑笔记站点或局域网桌面服务，保持 Web 前端与服务端唯一真源。

## 核心能力

- **多站点连接与切换（`ServerStore` + `ServerSetupView`）**：
  - 首次打开可手动输入或离线扫码连接自托管地址（支持 HTTPS 公网与 HTTP 局域网桌面服务，并支持识别电脑端一次性免密登录二维码直入账号），自动探测连通性并记住历史站点；
  - 可在「账号设置 → 应用」或长按桌面图标快捷方式一键切换服务器。
- **同源隔离原生桥（`AndroidBridge` ↔ `src/platform/android-bridge.ts`）**：
  - 仅在当前已配置受信任站点顶层页面通过 `DOCUMENT_START_SCRIPT` + 单次随机密钥懒绑定 `window.__heinoteAndroid`，不暴露给 iframe 或外链；
  - 全面屏 Edge-to-Edge 安全区与浅/深主题状态栏同步；
  - 系统返回手势逐层退栈（`layer-stack` 弹窗/抽屉 → 应用内历史 → 双击退出）；
  - 系统分享面板接收（`ACTION_SEND` / `ACTION_SEND_MULTIPLE`）直通闪念输入；
  - 导出与附件分块直写系统 `Download/HeiNote/`（`MediaStore`，单文件上限 64 MiB、最多 4 并发）；
  - 离线原生扫码（CameraX + ZXing，无 Google Play Services 依赖）；
  - 受信任站点按需授权麦克风/相机权限（支持闪念语音录制与图片上传）与 `heinote://` 深链、长按图标快捷方式。

## 构建与安装

需准备 JDK 17、Gradle 8.11+ 与 Android SDK（`platforms;android-35`、`build-tools;35.0.0`）：

```bash
# 运行 Kotlin 单元测试
npm run test:android

# 编译 Debug APK
npm run build:android

# 安装到已连接 ADB 的安卓手机
npm run build:android -- --install

# 编译正式签名 Release APK（自动加载 ~/.config/heinote/android-signing.env）
npm run build:android -- --variant release --require-signing
```

Release 签名配置（环境变量优先，其次自动读取 `~/.config/heinote/android-signing.env`，均不提交进仓库）：
- `HEINOTE_ANDROID_KEYSTORE`（推荐放 `~/.config/heinote/android-release.jks`，权限 `0600`）
- `HEINOTE_ANDROID_KEYSTORE_PASSWORD`
- `HEINOTE_ANDROID_KEY_ALIAS`
- `HEINOTE_ANDROID_KEY_PASSWORD`
