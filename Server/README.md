# 闪控服务端

服务端提供邮箱账号、设备在线状态和 WebRTC 信令。屏幕和输入经设备之间的 WebRTC 连接传输。服务端公布 STUN 地址，负责帮助设备发现公网地址。对端未能直连时，客户端提示“无法建立 P2P 连接”。

## 本机运行

需要 Node.js 22.13 或更高版本。在 `Server` 目录执行 `npm ci`、`npm test` 和 `npm start`。默认监听 `127.0.0.1:8787`，Windows 客户端和 Android 调试版可使用 `ws://127.0.0.1:8787/ws`。

账号数据库默认保存在 `accounts.sqlite`。设置 `SMTP_USER` 和 `SMTP_PASSWORD_FILE` 后可发送验证码。后者指向存有发件授权码的本机文件。发件服务器默认是 `smtp.qq.com:465`，可用 `SMTP_HOST` 和 `SMTP_PORT` 更改。

## Linux 部署

1. 为自己的信令服务配置公网域名。下文以 `signal.example.com` 为示例，请在部署时替换成实际域名。
2. 复制 `.env.example` 为 `.env`，填写 `STUN_LISTEN_IP` 和 `SMTP_USER`。创建 `data/` 和 `smtp.secret`，将账号数据目录的写权限和 SMTP 机密文件的读权限授予 `SERVICE_UID:SERVICE_GID`。
3. 将 `Caddyfile.example` 中的站点导入 Caddy。运行 `docker compose up -d --build --remove-orphans`。Caddy 监听 TCP 80、443，STUN 监听 UDP 3478。客户端使用 `wss://signal.example.com/ws`。
4. 确认 `docker compose ps`、`https://signal.example.com/healthz` 和公网 UDP STUN Binding 响应。部署时保留现有 `data/` 和 `smtp.secret`。

## WebSocket 协议

客户端将 JSON 文本发送到 `/ws`。错误为 `{type:"error",code,message}`。以下路由共享同一公网入口。

- **注册或登录**。用 `{type:"account",action:"send-code",purpose:"register"|"login",email,password}` 请求发信。响应含 `challengeId` 和 `expiresIn`。提交 `{type:"account",action:"verify",challengeId,code}` 后获得 `email`、`token` 和毫秒时间戳 `expires`。验证码 10 分钟内有效，成功验证后立即失效。
- **设备列表与登记**。用 `type:"account"`、`token` 以及 `action:"devices"` 获取设备及 `online`、`busy` 状态。加上 `includeControllers: true` 可一并获取 Android 手机。`action:"register-device"` 接收 `id`、`name`、`platform` 和 `publicKey`。Android 登记沿用 `controllerOnly: true` 字段，支持手机共享的服务端会在登记结果返回 `androidHost: true`。设备 ID 为 16 个随机字节，公钥为未压缩的 P-256 公钥，两者均使用无填充 base64url。客户端本地保管设备私钥。
- **账号设备连接**。设备使用持久 Socket 发送 `{type:"listen-device",token,deviceId}` 登记在线，支持被控的 Android 客户端加上 `androidHost: true`。主控发送 `{type:"connect-device",token,deviceId,id,proof,publicKey,iv,data}`。服务端向同账号设备转发 `{type:"device-request",requestId,inviteId,publicKey,iv,data}`，其中 `data` 是仅目标设备可以解密的会话凭据。设备在新的 Socket 送出 `{type:"accept-device",token,requestId,proof}` 后开始配对，或在在线 Socket 送出 `{type:"decline-device",requestId}`。
- **邀请码连接**。使用原有 `create` 和 `join` 消息，各带 12 位十六进制 `id` 和 43 位 base64url `proof`。
- **配对后**。被控端收到 `created`、`peer`，主控收到 `joined`，连接方收到的 ICE 列表只包含 STUN。服务器在双方之间转发 `{type:"signal",seq,iv,data}` 密文。结束后对端收到 `left`。Android 共享画面需要系统授权，邀请码协助需要被控端选择共享方式。
- **退出**。用 `{type:"account",action:"logout",token}` 撤销当前会话。所有账号请求使用一次性 Socket，成功时返回 `type:"account-result"` 后关闭。

账号、登录会话和设备保存在 SQLite。当前在线状态和等待中的连接保存在进程内存中。
