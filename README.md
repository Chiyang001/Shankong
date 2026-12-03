<p align="center"><img src="docs/assets/shankong-rounded.svg" width="88" height="88" alt="闪控 Logo"><img src="docs/assets/logo-divider.svg" width="32" height="88" alt="│"><a href="https://space.bilibili.com/404891612"><img src="docs/assets/developer-rounded.svg" width="88" height="88" alt="炽阳001开发者 Logo"></a></p>

<h1 align="center">闪控 · Shankong</h1>
<p align="center">Windows 与 Android 的跨设备远程协助工具</p>
<p align="center"><a href="https://github.com/Chiyang001/Shankong/releases/latest">下载客户端</a> · <a href="#快速开始">快速开始</a> · <a href="Server/README.md">自建服务</a></p>

闪控通过 WebRTC P2P 共享屏幕。Windows 和 Android 都可连接同账号的在线 Windows 电脑，Windows 也可直接连接同账号的在线 Android 手机。临时协助使用一次性邀请码。

## 下载

安装包和校验文件可以在 [GitHub Releases](https://github.com/Chiyang001/Shankong/releases/latest) 下载。

| 平台 | 下载文件 | 适用场景 |
| --- | --- | --- |
| Windows x64 | `Shankong-1.0.0-PreUltra-Windows-x64-Setup.exe` | 推荐安装。内置虚拟显示驱动，安装驱动时可能需要管理员授权 |
| Windows x64 | `Shankong-1.0.0-PreUltra-Windows-x64-Portable.zip` | 解压运行。虚拟屏和超级屏需要预先安装虚拟显示驱动 |
| Windows ARM64 | `Shankong-1.0.0-PreUltra-Windows-arm64-Portable.zip` | Windows ARM 设备使用的便携版 |
| Android | `Shankong-1.0.0-PreUltra-Android-Universal.apk` | Android 8.0 及以上 |

## 快速开始

1. 在被控的 Windows 电脑安装并启动闪控，按 Windows 提示完成权限确认。便携包需要完整解压，再运行 `FlashRemote.exe`。
2. 在主控端选择同账号的在线设备。Windows 上可点击整块屏幕预览发起连接。临时协助由被控端生成邀请码。
3. 从 Windows 连接同账号的 Android 手机时，请让手机上的闪控保持在前台。连接时在手机上确认 Android 屏幕共享授权。需要点按和滑动时，请提前启用「闪控远程触控」。
4. 临时协助时，由被控端确认观看或控制权限。连接双方需要使用同一个信令服务。可在应用的设置中更换地址。

## 主要功能

- **屏幕与输入**　支持观看、鼠标键盘、手机触控、画质调整、系统声音和小窗。
- **远程工具**　支持截图、录屏、双向文件传输及跨设备剪贴板。两台 Windows 电脑可以实时同步画面批注。
- **设备管理**　支持账号设备列表、收藏、重命名、会话提示和快捷键。
- **Windows 显示模式**　在受支持的 x64 被控端可使用虚拟屏、超级屏和隐私屏保。同账号连接可使用终端等远程工具，具体能力由被控端设置决定。

屏幕和输入数据通过 WebRTC P2P 传输。服务端负责账号、设备在线状态和信令。如果网络无法建立直连，客户端会提示连接失败。

## 视频编码

Windows 远控优先使用 H.265，也支持通过数据通道发送由 Windows Media Foundation 编码的 HEVC 画面。HEVC 不可用时使用 H.264。Windows 的连接详情和 Android 的网络信息可查看当前编码。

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
