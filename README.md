<p align="center"><img src="docs/assets/shankong-rounded.svg" width="88" height="88" alt="闪控 Logo"><img src="docs/assets/logo-divider.svg" width="32" height="88" alt="│"><a href="https://space.bilibili.com/404891612"><img src="docs/assets/developer-rounded.svg" width="88" height="88" alt="炽阳001开发者 Logo"></a></p>

<h1 align="center">闪控 · Shankong</h1>
<p align="center">Windows 与 Android 的跨设备远程协助工具</p>
<p align="center"><a href="https://github.com/Chiyang001/Shankong/releases/latest">下载客户端</a> · <a href="#快速开始">快速开始</a> · <a href="Server/README.md">自建服务</a></p>

闪控通过 WebRTC P2P 共享 Windows 屏幕。你可以在另一台 Windows 电脑或 Android 手机上观看和操作，通过一次性邀请码进行协助，也可以登录账号管理自己的设备。

## 下载

安装包和校验文件可以在 [GitHub Releases](https://github.com/Chiyang001/Shankong/releases/latest) 下载。

| 平台 | 下载文件 | 适用场景 |
| --- | --- | --- |
| Windows x64 | `Shankong-0.1.1-Windows-x64-Setup.exe` | 推荐安装。内置虚拟显示驱动，启动时请求管理员权限 |
| Windows x64 | `Shankong-0.1.1-Windows-x64-Portable.zip` | 解压运行。使用虚拟屏或超级屏时需预装驱动，并以管理员权限启动 |
| Windows ARM64 | `Shankong-0.1.1-Windows-arm64-Portable.zip` | Windows ARM 设备。被控端的虚拟屏和超级屏需要 x64 安装版的驱动 |
| Android | `Shankong-0.1.1-Android-Universal.apk` | Android 8.0 及以上。安装同一个 APK 即可 |

## 快速开始

1. 在被控的 Windows 电脑安装并启动闪控，按 Windows 提示完成权限确认。便携包需要完整解压，再运行 `FlashRemote.exe`。
2. 在主控的 Windows 或 Android 设备打开闪控。同账号登录可以连接在线设备，临时协助可在 Windows 端生成邀请码。
3. 主控发起连接后，被控端确认观看或控制权限。连接双方需要使用同一个信令服务。可在应用的设置中更换地址。

## 主要功能

- **屏幕与输入**　支持观看、鼠标键盘、手机触控、画质调整、系统声音和小窗。
- **远程工具**　支持截图、录屏、批注、双向文件传输及文本剪贴板。
- **设备管理**　支持账号设备列表、收藏、重命名、会话提示和快捷键。
- **Windows 显示模式**　在受支持的 x64 被控端可使用虚拟屏、超级屏和隐私屏保。同账号连接可使用终端等远程工具，具体能力由被控端设置决定。

屏幕和输入数据通过 WebRTC P2P 传输。服务端负责账号、设备在线状态和信令。如果网络无法建立直连，客户端会提示连接失败。

## 视频编码

Windows 被控端和主控端均支持 WebRTC H.265 时，闪控优先使用 H.265 视频轨。视频轨无法使用 H.265 时，如果主控端能用 WebCodecs 解码 HEVC，闪控还可通过数据通道发送 Windows Media Foundation 编码的 HEVC 码流。主控端确认解出首帧后，闪控暂停兼容视频轨的编码。HEVC 不可用时，画面使用兼容视频编码。Windows 的连接详情和 Android 的网络信息可查看当前编码。

## 从源码构建

保留 `Windows`、`Android`、`Server` 三个目录的相对位置，Android 会同步其中的共享客户端代码。源码构建首次使用时需要填写信令地址。自建服务使用同一个 WSS 地址，例如 `wss://signal.example.com/ws`。

| 模块 | 环境与入口 |
| --- | --- |
| [Windows](Windows/README.md) | Windows、Node.js 22.12+、.NET Framework 4.x、MinGW-w64。运行 `npm ci` 和 `npm run package:installer`，安装版另需 NSIS 3.11+ |
| [Android](Android/README.md) | JDK 17 或 21、Android SDK Platform 36。运行 `gradlew.bat :app:assembleRelease`，发布前使用自己的密钥签名 |
| [Server](Server/README.md) | Node.js 22.13+。运行 `npm ci` 和 `npm start`，公网配置见部署说明 |

## 第三方组件

Windows x64 使用 Amyuni Technologies 的 USB Mobile Monitor Virtual Display 驱动。安装包保留原始驱动和许可，详细说明见 [Windows 虚拟显示](Windows/README.md#虚拟显示)。Android 终端使用 xterm.js 及其适配扩展，许可随组件保存在源码目录中。

## 许可证

闪控的原创代码使用 [MIT 许可证](LICENSE)。随项目分发的第三方组件沿用各自的许可。
