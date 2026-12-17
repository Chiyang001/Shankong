<p align="center"><img src="docs/assets/shankong-rounded.svg" width="88" height="88" alt="闪控 Logo"><img src="docs/assets/logo-divider.svg" width="32" height="88" alt="│"><a href="https://space.bilibili.com/404891612"><img src="docs/assets/developer-rounded.svg" width="88" height="88" alt="炽阳001开发者 Logo"></a></p>

<h1 align="center">闪控 · Shankong</h1>

<p align="center">在电脑和手机之间远程控制、共享屏幕和传输文件</p>
<p align="center"><a href="#下载安装">下载 v1.0.1</a> · <a href="#快速开始">快速开始</a> · <a href="更新说明.md">更新说明</a> · <a href="#技术报告与实测">技术报告</a> · <a href="Server/README.md">自建信令</a></p>

闪控是一款开源远程协助工具。登录同一账号，即可从设备列表连接自己的电脑或手机。临时协助他人时，双方通过 8 位一次性邀请码建立连接，由共享方确认权限。画面和操作通过 WebRTC 在设备间点对点传输。

## 下载安装

大多数 Windows 10 和 11 电脑请选择 **x64 安装版**。安卓手机请选择 **通用 APK**。从 1.0.0-PreUltra 升级时，请先手动安装一次 1.0.1。

| 平台 | 下载 | 适用场景 |
| --- | --- | --- |
| Windows 10 / 11 x64 | [安装版 EXE](https://github.com/Chiyang001/Shankong/releases/download/v1.0.1/Shankong-1.0.1-Windows-x64-Setup.exe) | 含虚拟显示驱动，支持虚拟屏和超级屏 |
| Windows 10 / 11 x64 | [便携版 ZIP](https://github.com/Chiyang001/Shankong/releases/download/v1.0.1/Shankong-1.0.1-Windows-x64-Portable.zip) | 完整解压后运行 `FlashRemote.exe` |
| Windows ARM64 | [便携版 ZIP](https://github.com/Chiyang001/Shankong/releases/download/v1.0.1/Shankong-1.0.1-Windows-arm64-Portable.zip) | ARM 架构电脑 |
| Android 8.0 及以上 | [通用 APK](https://github.com/Chiyang001/Shankong/releases/download/v1.0.1/Shankong-1.0.1-Android-Universal.apk) | 可覆盖安装同签名的正式版 |
| Windows 7 SP1 64 位 | [兼容安装版 EXE](https://github.com/Chiyang001/Shankong/releases/download/v1.0.1/Shankong-1.0.1-Windows-Win7-x64-Setup.exe) | 需要 .NET Framework 4.8 |
| Windows 7 SP1 32 位 | [兼容安装版 EXE](https://github.com/Chiyang001/Shankong/releases/download/v1.0.1/Shankong-1.0.1-Windows-Win7-x86-Setup.exe) | 需要 .NET Framework 4.8 |

[全部发布文件](https://github.com/Chiyang001/Shankong/releases/tag/v1.0.1) · [SHA-256 校验清单](https://github.com/Chiyang001/Shankong/releases/download/v1.0.1/SHA256SUMS.txt)

Win7 兼容版使用已停止维护的 Electron 22，建议只连接可信设备。虚拟显示、隐私屏保和远程终端等功能仅在常规版提供。详见 [Windows 兼容说明](Windows/README.md)。

## 1.0.1 新变化

- **设备与协助分开。** 首页可以搜索、收藏设备，在卡片和紧凑列表之间切换。临时协助有独立入口。
- **两端共用蓝色主题和新版图标。** Windows 将标题栏与导航合并，Android 使用底部导航。两端都能从 12 款动物头像中选择或随机更换。
- **远控操作更集中。** Windows 控制中心整合画质、声音和窗口设置，修复全屏与截图快捷键。Windows 被控时默认使用 DXGI 桌面复制，保留共享状态和断开入口。
- **更新由你确认。** 两端启动时检查 GitHub Release，确认后再下载和校验。可勾选「不再提醒」，或在「设置 → 关于」手动检查。Android 由系统安装器确认安装。

<p align="center"><img src="docs/assets/release-desktop.png" alt="Windows 设备首页，支持搜索、切换视图和立即连接" width="920"></p>
<p align="center"><img src="docs/assets/release-mobile.png" alt="Android 设备列表" width="29%"> <img src="docs/assets/release-assist.png" alt="Android 邀请码协助" width="29%"> <img src="docs/assets/release-avatars.png" alt="Android 头像库" width="29%"></p>

## 快速开始

1. 在两端安装并打开闪控。连接自己的设备时，在两端登录同一账号，找到在线设备并选择「立即连接」。
2. 临时协助时，在共享端打开「远程协助」并生成邀请码。对方输入邀请码后，由共享端确认观看或控制权限。
3. 共享 Android 屏幕时，让闪控保持在前台并确认系统授权。需要允许远程操作手机时，在系统无障碍设置中启用「闪控远程触控」。

使用自建服务时，双方需要在设置中填写同一个 WSS 信令地址。

## 技术报告与实测

以下数据来自此前版本的测试。报告在同一对 Windows 笔记本上对照了 **网易 UU 远程、ToDesk 和贝锐向日葵**，记录了开窗、拖动、关窗和持续运动的可见反馈，并附有测试截图、个人免费档位对照和参考链接。

| 报告 | PDF | Word |
| --- | --- | --- |
| 闪控产品技术报告 | [中文 PDF](docs/reports/shankong-technical-report-zh.pdf) | [中文 DOCX](docs/reports/shankong-technical-report-zh.docx) |
| Shankong Product Technical Report | [English PDF](docs/reports/shankong-technical-report-en.pdf) | [English DOCX](docs/reports/shankong-technical-report-en.docx) |

在这组局域网持续运动测试中，闪控的可见更新频率为 **30.1 次/秒**，更新间隔 **P95 为 53 ms**，两项均为四款实测客户端中的最佳值。闪控八轮拖动的反馈中位数为 **112.5 ms**，接近 ToDesk 的 112 ms。开窗和关窗的中位反馈更长，详细读数及各会话的采样差异可在报告和 [逐次测量数据 CSV](docs/reports/benchmark-data.csv) 中查看。

<img src="docs/assets/continuity-benchmark-zh.png" alt="持续运动实测柱状图，比较闪控、网易 UU 远程、ToDesk 与贝锐向日葵的可见更新频率及 P95 更新间隔" width="860">

## 主要功能

| 使用场景 | 功能 |
| --- | --- |
| 观看与操作 | 观看模式、鼠标键盘、手机触控、系统声音、全屏和小窗 |
| 协助与文件 | 截图、录屏、实时批注、双向文件传输和跨设备文字剪贴板 |
| 设备管理 | 同账号设备、收藏、重命名、局域网唤醒及会话快捷键 |
| Windows 被控 | 可配置会话提醒、隐私屏保、虚拟屏、超级屏和物理显示器管理 |

虚拟屏、超级屏和物理显示器管理需要被控电脑支持相应的 x64 虚拟显示驱动。同账号连接还可使用终端等工具，具体权限由被控端设置决定。

## 传输与视频

信令服务负责账号、设备在线状态和连接协商。HTTP / SOCKS5 代理用于登录和信令，视频和操作沿用 WebRTC P2P，无法建立直连时会提示连接失败。

Windows 电脑间远控优先协商 H.265，并可通过数据通道发送由 Media Foundation 编码的 HEVC 画面。会话可选择双方支持的 H.264 等兼容编码，Windows 远控排除 VP 系列编码。Windows 的连接详情和 Android 的网络信息可查看采集方式、编码和播放统计。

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
