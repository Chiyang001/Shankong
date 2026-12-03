# 闪控 Windows 客户端

Windows 客户端可以连接同账号的在线 Windows 电脑和 Android 手机。点击设备的整块屏幕预览即可发起连接。Android 需要确认系统屏幕共享授权，启用「闪控远程触控」后可接受点按和滑动。跨账号的临时协助使用邀请码。画面与操作使用 WebRTC P2P 直连。

开启「登录 Windows 时启动」后，闪控登录时在系统托盘运行。点击托盘图标或再次打开闪控即可显示主窗口。

在「设置 → 安全」可以调整主控会话的无操作断开时间，以及被控时的右下角会话提醒。关闭提醒后，系统托盘仍显示会话状态并提供停止共享的入口。同账号远控时可在工具栏的「安全与权限」停用实体显示器，该功能需要被控电脑的 x64 虚拟显示驱动。

HTTP 或 SOCKS5 代理可在「设置 → 网络」配置，用于登录与信令。「设置 → 常规」可在资源管理器打开崩溃日志目录。

## 使用

1. 在 x64 被控电脑上运行闪控安装程序，按 Windows 提示允许安装虚拟显示驱动。驱动安装可能需要管理员授权。可在「设置 → 网络」填写信令地址。
2. 在「我的设备」用邮箱、密码和验证码注册或登录。同一账号下启用了远程接入的在线电脑可以直接连接。设备菜单支持刷新、收藏、重命名和删除设备。移除本机后，可通过「重新添加本机」恢复账号接入。
3. 使用「开始协助」生成 8 位一次性邀请码，可分享给使用同一信令服务器的协助者。被控端在闪控里确认一次，可选择仅共享画面或开放操作。
4. 控制中心提供观看模式、显示器选择、画质、窗口缩放、小窗、系统声音、截图、录屏、画面批注和连接状态。两台新版 Windows 电脑间的批注可实时显示在被控屏幕上。可直接互传文件或在文件资源管理器里粘贴文件。
5. 共享时可在本机客户端或系统托盘中停止共享。在「设置」中可以管理接入权限、系统声音共享、会话快捷键、文件目录和托盘行为。

同机开发时可在「设置 → 网络」改用 `ws://127.0.0.1:8787/ws` 配合服务端的本机模式。跨设备时两个客户端使用同一个 WSS 地址。

## 构建

需要 Windows、Node.js 22.12 或更高版本、系统 .NET Framework 4.x，以及可编译 C++17 的 MinGW-w64。原生 HEVC 组件链接 Windows Media Foundation。当前架构可使用 PATH 中的 `g++`；跨架构构建可将 `LLVM_MINGW_BIN` 指向 llvm-mingw 的 `bin` 目录。输入组件使用 Windows 自带的 C# 编译器构建，客户端使用 Electron。

```powershell
npm.cmd ci
npm.cmd run check
npm.cmd start
```

```powershell
npm.cmd run package
npm.cmd run package:arm64
```

x64 和 ARM64 便携目录分别生成在 `dist/FlashRemote-win32-x64` 和 `dist/FlashRemote-win32-arm64`。分发时保留各自目录下的全部文件，启动目录内的 `FlashRemote.exe`。首次构建会下载对应的 Electron 运行时。

生成内置虚拟显示驱动的 x64 安装程序需要 [NSIS 3.11 或更新版本](https://nsis.sourceforge.io/Download)。可通过环境变量 `MAKENSIS` 指定 `makensis.exe` 的完整路径。

```powershell
npm.cmd run package:installer
```

安装程序生成在 `dist/闪控-1.0.0-PreUltra-x64-安装程序.exe`。打包时会校验驱动原包的 SHA-256。

构建时可用 `SHANKONG_SIGNAL_URL` 指定预设的 WSS 信令地址。`SHANKONG_SIGNAL_CONNECT_HOST` 可选，用于同一服务的直连地址，客户端仍按原 WSS 域名验证 TLS。源码构建默认由用户在客户端填写连接地址。

无人值守安装可使用 `/S`。如无需创建快捷方式，可加上 `/NO_SHORTCUTS`。部署时以管理员身份运行，返回码 `3010` 表示安装完成并需要重启。

## 兼容范围

Windows 客户端面向 64 位 Windows 10 和 Windows 11，提供 x64 与 ARM64 便携构建。系统输入通过 `SendInput` 注入普通桌面应用。在同账号、同局域网且被控端已启用 Windows 远程桌面与网络级别身份验证的情况下，连接锁屏电脑时可自动打开 Windows 系统登录窗口。Windows 登录、UAC 安全桌面和高权限窗口遵循系统权限。

被控端显示实时批注需要 Windows 10 2004 或更新版本。共享从主显示器开始，显示器配置变化可能结束会话。局域网唤醒需要两台电脑处于同一局域网，且目标电脑支持 Wake-on-LAN。


### 虚拟显示

超级屏和虚拟屏共用 Amyuni Technologies 的 USB Mobile Monitor Virtual Display 驱动，适用于 x64 Windows 被控端。x64 安装程序内置官方原包，可离线完成驱动安装。安装器会复用已正常运行的驱动。如果 Windows 要求重启，重启后即可使用这两种模式。x64 便携版需系统已安装该驱动，ARM64 被控端暂不支持这两种模式。厂商许可随包保存在 `resources/usbmmidd_v2/License.txt`。[Amyuni 官方驱动原包](https://www.amyuni.com/downloads/usbmmidd_v2.zip)

每个会话可创建一块扩展屏。首次创建该会话的虚拟屏时，请在被控电脑上确认 Windows 的管理员权限请求。超级屏仅输出至该虚拟屏，断开后恢复先前的显示配置。隐私屏保支持本机 Ctrl + Alt + Shift + F12 结束共享。
