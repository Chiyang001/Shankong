<p align="center"><img src="docs/assets/shankong-rounded.svg" width="88" height="88" alt="闪控 Logo"><img src="docs/assets/logo-divider.svg" width="32" height="88" alt="│"><a href="https://space.bilibili.com/404891612"><img src="docs/assets/developer-rounded.svg" width="88" height="88" alt="炽阳001开发者 Logo"></a></p>

<h1 align="center">闪控 · Shankong</h1>
<p align="center">在 Windows 与 Android 之间远程控制、共享屏幕和传输文件</p>
<p align="center"><a href="https://github.com/Chiyang001/Shankong/releases/latest">下载安装</a> · <a href="#这次升级带来了什么">本次重大更新</a> · <a href="#技术报告与实测">技术报告</a> · <a href="Server/README.md">自建信令</a></p>

闪控是一款开源远程协助工具。你可以从同账号的设备列表连接自己的电脑和手机，也可以用一次性邀请码为他人提供临时协助。画面和操作通过 WebRTC P2P 在设备之间传输。

## 这次升级带来了什么

**1.0.0-PreUltra** 同步更新 Windows 与 Android 客户端。

- **改进手机控制电脑时的指针反馈。** 手机画面显示被控 Windows 桌面自带的鼠标指针。新版双方连接时，点击和拖动使用独立输入通道，Android 在前台远控时请求 Wi-Fi 低延迟模式。
- **优化远控时的画面更新。** 改进 Windows 屏幕采集、自动帧率调节和播放缓冲反馈，针对连续滚动和拖动优先保持更新连续。
- **新增邮箱密码重置入口。** 忘记密码时可获取邮箱验证码并设置新密码。此功能需要信令服务同步支持。

### PreUltra 主要功能

- **让被控端实时看到批注。** 在两台新版 Windows 电脑之间远控时，从「控制中心 → 工具 → 画面批注」开始绘制，被控电脑会同步显示笔迹，鼠标可照常使用。清除批注或断开连接后，两边的笔迹一并消失。
- **用电脑直接控制同账号的 Android 手机。** 点击设备预览即可发起连接。手机确认系统屏幕共享授权并开启「闪控远程触控」后，电脑可点按、长按、拖动和滚动。支持的 Android 版本还可接收键盘输入和回传应用播放声音。
- **画质优先保持清晰，再随链路调节。** Windows 画质默认采用 1080p 分辨率上限，帧率和码率默认自动。分辨率设为自动时，可根据网络、采集和解码负载在 720p、1080p 与 4K 档位之间选择。新版也改进了拖动输入和画面缓冲。
- **跨设备复制更自然。** 支持文字剪贴板同步。两台 Windows 电脑间复制文件时，接收端在粘贴后才开始传输，Windows 复制窗口显示进度、预计剩余时间和取消按钮。
- **全屏远控与被控端更清爽。** Windows 顶栏重新组织桌面标签和控制中心，全屏时控制中心可自动收起。被控端主窗口收进托盘，可自定义隐私屏保背景、关闭实体显示器或调整会话提醒。

代理、空闲断开、锁屏连接、手机操作面板及故障修复的完整说明见 [1.0.0-PreUltra 发布记录](https://github.com/Chiyang001/Shankong/releases/tag/v1.0.0-PreUltra)。

## 下载安装

| 平台 | 下载 | 说明 |
| --- | --- | --- |
| Windows x64 | [安装版 EXE](https://github.com/Chiyang001/Shankong/releases/download/v1.0.0-PreUltra/Shankong-1.0.0-PreUltra-Windows-x64-Setup.exe) | Windows 10 或 11，内置虚拟显示驱动 |
| Windows x64 | [便携版 ZIP](https://github.com/Chiyang001/Shankong/releases/download/v1.0.0-PreUltra/Shankong-1.0.0-PreUltra-Windows-x64-Portable.zip) | 完整解压后运行 `FlashRemote.exe` |
| Windows ARM64 | [便携版 ZIP](https://github.com/Chiyang001/Shankong/releases/download/v1.0.0-PreUltra/Shankong-1.0.0-PreUltra-Windows-arm64-Portable.zip) | Windows ARM 设备 |
| Android | [通用 APK](https://github.com/Chiyang001/Shankong/releases/download/v1.0.0-PreUltra/Shankong-1.0.0-PreUltra-Android-Universal.apk) | Android 8.0 及以上，可覆盖安装原签名版本 |

可使用 [SHA256SUMS.txt](https://github.com/Chiyang001/Shankong/releases/download/v1.0.0-PreUltra/SHA256SUMS.txt) 验证下载文件。

## 快速开始

1. 在两端安装并打开闪控。连接自己的设备时，两端登录同一账号，在主控端点击在线设备的屏幕预览。
2. 临时协助时，在被控端生成邀请码，由主控端输入邀请码，被控端确认观看或控制权限。
3. 当 Android 手机作为被控端时，让手机上的闪控保持在前台，并确认 Android 系统屏幕共享授权。需要控制手机时，在系统无障碍设置启用「闪控远程触控」。

使用自建服务时，双方需要在设置中填写同一个 WSS 信令地址。

## 技术报告与实测

报告在同一对 Windows 笔记本上对照了 **网易 UU 远程、ToDesk 和贝锐向日葵**，记录了开窗、拖动、关窗和持续运动的可见反馈，并附有测试截图、个人免费档位对照和参考链接。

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
