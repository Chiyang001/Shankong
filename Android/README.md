# 闪控 Android

Android 8.0（API 26）及以上可安装。连接需要支持 WebRTC 和 Web Crypto 的 Android System WebView。Android 使用独立的移动界面，与 Windows 共用账号和连接协议代码。

## 构建与安装

保留 `Android`、`Windows` 和 `Server` 目录的相对位置。准备 JDK 17 或 21 和 Android SDK Platform 36，并设置 `ANDROID_HOME` 或在 Android Studio 中配置 SDK。进入 `Android` 目录运行：

```powershell
.\gradlew.bat :app:assembleDebug :app:lintDebug
adb install -r .\app\build\outputs\apk\debug\app-debug.apk
```

在 Android Studio 中可以直接打开 `Android` 目录。对外分发需使用自己的发布密钥签名，密钥和密码应留在发布环境。发布版信令仅使用 `wss://`。调试版还允许通过设备回环地址联调，例如先运行 `adb reverse tcp:8787 tcp:8787`，再在客户端输入 `ws://127.0.0.1:8787/ws`，端口与本地信令服务保持一致。

构建时可用 `SHANKONG_SIGNAL_URL` 指定预设的 WSS 信令地址。`SHANKONG_SIGNAL_CONNECT_HOST` 可选，作用与 Windows 构建一致。源码构建默认通过应用设置填写信令地址。

## Android 连接方式

- **设备**。用邮箱和密码登录，注册时需要邮箱验证码。设备列表支持收藏、最近连接、重命名和移除。选择同账号下的在线 Windows 电脑，可进入远控或观看模式。
- **协助**。输入 Windows 端生成的一次性邀请码。被控端确认共享后即可查看画面，是否允许控制由被控端决定。
- **设置**。管理登录状态和信令地址，并选择跟随系统、浅色或深色外观。
- **远程会话**。工具栏支持旋转、沉浸显示、系统小窗、画面缩放、画质和音量调节，以及截图、录屏、批注和网络诊断。电脑允许控制时，可以使用手机输入法、触控、外接键鼠和虚拟电脑键盘。
- **双指缩放**。在远程画面上张开双指放大，捏合缩小，放大后双指拖动可平移画面。触屏模式下，原尺寸时双指同向滑动仍可滚动远端页面。开启平板触控后，多指手势传给电脑。
- **跨设备工具**。支持双向文件传输和文本剪贴板。文件、截图和录屏保存到手机的下载目录。终端、直接浏览电脑目录、虚拟屏和隐私屏保需要同账号连接，并由 Windows 端的能力和设置决定。

Android 作为控制端，Windows 可作为控制端或被控端。画面和操作通过 WebRTC P2P 直连传输。若当前网络无法建立 P2P 连接，应用会提示连接失败。
