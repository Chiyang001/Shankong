import { readFileSync } from 'node:fs';

function integer(env, key, fallback, min, max) {
  const value = env[key] ?? String(fallback);
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new Error(`${key} 必须在 ${min} 到 ${max} 之间。`);
  }
  return Number(value);
}

function flag(env, key) {
  const value = env[key] ?? '0';
  if (value !== '0' && value !== '1') {
    throw new Error(`${key} 必须为 0 或 1。`);
  }
  return value === '1';
}

function urls(env, key, protocol) {
  const values = (env[key] ?? '').split(',').map(value => value.trim()).filter(Boolean);
  if (values.length > 6 || values.some(value => !protocol.test(value))) {
    throw new Error(`${key} 包含无效的 ICE 服务地址。`);
  }
  return values;
}

const address = String.raw`(?:[A-Za-z0-9.-]+|\[[A-Fa-f0-9:]+\])(?::\d{1,5})?`;
const stunAddress = new RegExp(`^stuns?:${address}$`);
export function readConfig(env = process.env) {
  const stunUrls = urls(env, 'STUN_URLS', stunAddress);
  const smtpUser = env.SMTP_USER ?? '';
  const smtpPassword = env.SMTP_PASSWORD_FILE
    ? readFileSync(env.SMTP_PASSWORD_FILE, 'utf8').trim()
    : env.SMTP_PASSWORD ?? '';
  if (Boolean(smtpUser) !== Boolean(smtpPassword)) {
    throw new Error('请同时配置 SMTP_USER 和 SMTP_PASSWORD_FILE。');
  }

  const host = env.HOST ?? '127.0.0.1';
  const trustLoopbackProxy = flag(env, 'TRUST_LOOPBACK_PROXY');
  const requireProxyTls = flag(env, 'REQUIRE_PROXY_TLS');
  if (trustLoopbackProxy && host !== '127.0.0.1' && host !== '::1') {
    throw new Error('信任代理时 HOST 必须是回环地址。');
  }
  if (requireProxyTls && !trustLoopbackProxy) {
    throw new Error('启用 REQUIRE_PROXY_TLS 时请同时启用 TRUST_LOOPBACK_PROXY。');
  }

  return {
    host,
    port: integer(env, 'PORT', 8787, 1, 65535),
    maxConnections: integer(env, 'MAX_CONNECTIONS', 512, 4, 8192),
    maxConnectionsPerIp: integer(env, 'MAX_CONNECTIONS_PER_IP', 32, 2, 8192),
    attemptsPerIp: integer(env, 'ATTEMPTS_PER_IP', 48, 4, 10000),
    invitationMs: integer(env, 'INVITATION_SECONDS', 600, 30, 1800) * 1000,
    sessionMs: integer(env, 'SESSION_SECONDS', 7200, 60, 86400) * 1000,
    waitForActionMs: 12000,
    heartbeatMs: 15000,
    trustLoopbackProxy,
    requireProxyTls,
    stunUrls,
    accountDb: env.ACCOUNT_DB ?? 'accounts.sqlite',
    smtp: smtpUser ? {
      user: smtpUser,
      password: smtpPassword,
      host: env.SMTP_HOST ?? 'smtp.qq.com',
      port: integer(env, 'SMTP_PORT', 465, 1, 65535)
    } : null
  };
}
