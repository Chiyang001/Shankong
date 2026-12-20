import { createHash, createHmac, ECDH, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import nodemailer from 'nodemailer';

const derive = promisify(scrypt);
const MINUTE = 60_000;
const CODE_LIFETIME = 10 * MINUTE;
const SESSION_LIFETIME = 30 * 24 * 60 * MINUTE;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const DEVICE_ID = /^[A-Za-z0-9_-]{22}$/;
const PUBLIC_KEY = /^[A-Za-z0-9_-]{87}$/;
const MAC_ADDRESS = /^(?:[\dA-F]{2}:){5}[\dA-F]{2}$/;
const EMAIL = /^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const randomToken = () => randomBytes(32).toString('base64url');
const tokenHash = token => createHash('sha256').update(token).digest('base64url');
const normalizeEmail = email => typeof email === 'string' ? email.trim().toLowerCase() : '';
const validEmail = email => email.length <= 254 && email.indexOf('@') <= 64 && EMAIL.test(email);
const validPassword = password => typeof password === 'string' && password.length >= 8 && Buffer.byteLength(password, 'utf8') <= 256;

export class AccountError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function createMailTransport({ host, port, user, password }) {
  return nodemailer.createTransport({
    host, port, secure: port === 465, requireTLS: true,
    auth: { user, pass: password },
    connectionTimeout: 8000, greetingTimeout: 6000, socketTimeout: 10000,
    disableFileAccess: true, disableUrlAccess: true
  });
}

function makeSender(config) {
  if (!config) return null;
  const transport = createMailTransport(config);
  return (email, code, purpose) => {
    const action = purpose === 'reset' ? '重置密码' : '注册';
    return transport.sendMail({
      from: { name: '闪控', address: config.user },
      to: email,
      subject: `闪控${action}验证码`,
      text: `你的闪控${action}验证码为 ${code}，10 分钟内有效。请勿向他人透露验证码。若你未发起此操作，可以忽略此邮件。`
    });
  };
}

function validDeviceKey(value) {
  if (typeof value !== 'string' || !PUBLIC_KEY.test(value)) return false;
  try {
    const key = Buffer.from(value, 'base64url');
    ECDH.convertKey(key, 'prime256v1');
    return key[0] === 4 && key.toString('base64url') === value;
  } catch {
    return false;
  }
}

function deviceDetails(value, platform) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const details = {};
  const clean = (text, limit) => typeof text === 'string'
    ? text.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, limit) : '';
  const fields = platform === 'android'
    ? [['model', 80], ['manufacturer', 80], ['androidVersion', 32]]
    : [['motherboard', 160], ['cpu', 160], ['network', 160], ['os', 160], ['gpu', 320]];
  for (const [key, limit] of fields) {
    const text = clean(value[key], limit);
    if (text) details[key] = text;
  }
  if (platform === 'android') {
    if (['phone', 'tablet'].includes(value.formFactor)) details.formFactor = value.formFactor;
    return Object.keys(details).length ? JSON.stringify(details) : null;
  }
  for (const key of ['networkMac', 'mac']) {
    const mac = typeof value[key] === 'string' ? value[key].toUpperCase() : '';
    if (MAC_ADDRESS.test(mac) && mac !== '00:00:00:00:00:00') details[key] = mac;
  }
  if (Number.isSafeInteger(value.memoryMb) && value.memoryMb > 0 && value.memoryMb <= 64 * 1024 * 1024) {
    details.memoryMb = value.memoryMb;
  }
  if (Array.isArray(value.apps)) {
    const apps = new Map();
    for (const entry of value.apps.slice(0, 192)) {
      const name = clean(entry?.name, 80);
      if (name && typeof entry.id === 'string' && DEVICE_ID.test(entry.id)) apps.set(entry.id, { id: entry.id, name });
    }
    details.apps = [...apps.values()];
  }
  return JSON.stringify(details);
}

function readDevice(row) {
  if (!row) return row;
  const { details, ...entry } = row;
  return { ...entry, ...(details ? { details: JSON.parse(details) } : {}) };
}

export function createAccounts(config, sendCode = makeSender(config.smtp)) {
  const db = new DatabaseSync(config.accountDb);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS accounts (
      email TEXT PRIMARY KEY, salt TEXT NOT NULL, password_hash TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sessions (
      hash TEXT PRIMARY KEY, email TEXT NOT NULL REFERENCES accounts(email), expires INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS session_expiry ON sessions(expires);
    CREATE TABLE IF NOT EXISTS devices (
      email TEXT NOT NULL REFERENCES accounts(email), id TEXT NOT NULL, name TEXT NOT NULL,
      platform TEXT NOT NULL, publicKey TEXT NOT NULL, lastSeen INTEGER NOT NULL, removed INTEGER NOT NULL DEFAULT 0, details TEXT,
      PRIMARY KEY (email, id)
    ) STRICT;
  `);
  const deviceColumns = new Set(db.prepare('PRAGMA table_info(devices)').all().map(column => column.name));
  if (!deviceColumns.has('removed')) {
    db.exec('ALTER TABLE devices ADD COLUMN removed INTEGER NOT NULL DEFAULT 0');
  }
  if (!deviceColumns.has('details')) db.exec('ALTER TABLE devices ADD COLUMN details TEXT');
  if (!deviceColumns.has('phoneTag')) db.exec('ALTER TABLE devices ADD COLUMN phoneTag TEXT');
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS android_phone_tag ON devices(email,phoneTag) WHERE platform='android' AND removed=0");
  const priorPhone = db.prepare("SELECT id FROM devices WHERE email=? AND phoneTag=? AND platform='android' AND removed=0");
  const restorePhone = db.prepare("UPDATE devices SET id=?, publicKey=?, details=COALESCE(?,details), lastSeen=? WHERE email=? AND id=? AND platform='android' AND removed=0");
  const tagPhone = db.prepare("UPDATE devices SET phoneTag=? WHERE email=? AND id=? AND platform='android'");
  const getAccount = db.prepare('SELECT salt, password_hash FROM accounts WHERE email = ?');
  const insertAccount = db.prepare('INSERT INTO accounts VALUES (?, ?, ?)');
  const updatePassword = db.prepare('UPDATE accounts SET salt = ?, password_hash = ? WHERE email = ? AND salt = ?');
  const getSession = db.prepare('SELECT email, expires FROM sessions WHERE hash = ? AND expires > ?');
  const insertSession = db.prepare('INSERT INTO sessions VALUES (?, ?, ?)');
  const deleteSession = db.prepare('DELETE FROM sessions WHERE hash = ?');
  const deleteAccountSessions = db.prepare('DELETE FROM sessions WHERE email = ?');
  const expiredSessions = db.prepare('DELETE FROM sessions WHERE expires <= ?');
  const getDevices = db.prepare(`SELECT id, name, platform, publicKey, lastSeen, details FROM devices
    WHERE email = ? AND (platform = 'windows' OR ?) AND removed = 0 ORDER BY lastSeen DESC`);
  const getDevice = db.prepare('SELECT id, name, platform, publicKey, lastSeen, removed, details FROM devices WHERE email = ? AND id = ?');
  const setDeviceName = db.prepare('UPDATE devices SET name = ? WHERE email = ? AND id = ? AND removed = 0');
  const markDeviceRemoved = db.prepare("UPDATE devices SET removed = 1, name = '', details = NULL WHERE email = ? AND id = ? AND removed = 0");
  const touchDevice = db.prepare('UPDATE devices SET lastSeen = ? WHERE email = ? AND id = ?');
  const saveDevice = db.prepare(`
    INSERT INTO devices (email, id, name, platform, publicKey, lastSeen, details) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(email, id) DO UPDATE SET lastSeen = excluded.lastSeen, details = COALESCE(excluded.details, devices.details)
  `);

  const challenges = new Map();
  const byEmail = new Map();
  const limits = new Map();
  const codeKey = randomBytes(32);
  const defaultSalt = randomBytes(16).toString('hex');
  let nextSweep = 0;

  function limit(key, maximum, interval, now = Date.now()) {
    let current = limits.get(key);
    if (!current || current.expires <= now) {
      if (!current && limits.size >= 16_384) throw new AccountError('RATE_LIMIT', '请求过多，请稍后再试。');
      current = { count: 0, expires: now + interval };
      limits.set(key, current);
    }
    if (current.count >= maximum) throw new AccountError('RATE_LIMIT', '请求过多，请稍后再试。');
    current.count++;
  }

  const codeHash = (id, code) => createHmac('sha256', codeKey).update(id).update(code).digest();

  function discard(id, entry) {
    challenges.delete(id);
    const key = `${entry.purpose}:${entry.email}`;
    if (byEmail.get(key) === id) byEmail.delete(key);
  }

  function issueCode(email, purpose, details) {
    limit(`send:${purpose}:email:${email}`, 1, MINUTE);
    limit('send:global', 100, 60 * MINUTE);
    const id = randomToken();
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    const key = `${purpose}:${email}`;
    const previousId = byEmail.get(key);
    if (previousId) challenges.delete(previousId);
    const entry = {
      ...details, email, purpose, hash: codeHash(id, code), expires: Date.now() + CODE_LIFETIME, attempts: 0, sent: false
    };
    byEmail.set(key, id);
    challenges.set(id, entry);
    return { id, code, entry, response: { challengeId: id, expiresIn: CODE_LIFETIME / 1000 } };
  }

  async function deliverCode({ id, code, entry }) {
    try {
      await sendCode(entry.email, code, entry.purpose);
      entry.sent = true;
    } catch {
      discard(id, entry);
      throw new AccountError('MAIL_UNAVAILABLE', '验证码发送失败，请稍后重试。');
    }
  }

  async function requestCode({ purpose, email, password }, ip, directLogin = false) {
    if (purpose === 'register' && !sendCode) throw new AccountError('MAIL_UNAVAILABLE', '邮箱验证暂不可用。');
    email = normalizeEmail(email);
    if (!['register', 'login'].includes(purpose) || !validEmail(email) || !validPassword(password)) {
      throw new AccountError('INVALID_CREDENTIALS', '请输入有效的邮箱和至少 8 位的密码。');
    }
    limit(`request:ip:${ip}`, 12, 10 * MINUTE);
    limit(`request:email:${email}`, 8, 10 * MINUTE);
    const existing = getAccount.get(email);
    if (purpose === 'register' && existing) throw new AccountError('EMAIL_IN_USE', '此邮箱已注册，请登录。');
    const salt = existing?.salt ?? (purpose === 'register' ? randomBytes(16).toString('hex') : defaultSalt);
    const passwordHash = await derive(password, salt, 64);
    if (purpose === 'login') {
      const expected = Buffer.from(existing?.password_hash ?? '0'.repeat(128), 'hex');
      if (!timingSafeEqual(passwordHash, expected) || !existing || getAccount.get(email)?.salt !== salt) {
        throw new AccountError('INVALID_CREDENTIALS', '邮箱或密码不正确。');
      }
      if (!directLogin) throw new AccountError('UPDATE_REQUIRED', '请更新闪控后使用邮箱和密码登录。');
      const token = randomToken();
      const expires = Date.now() + SESSION_LIFETIME;
      insertSession.run(tokenHash(token), email, expires);
      return { email, token, expires };
    }
    if (getAccount.get(email)) throw new AccountError('EMAIL_IN_USE', '此邮箱已注册，请登录。');
    const challenge = issueCode(email, 'register', { salt, passwordHash: passwordHash.toString('hex') });
    await deliverCode(challenge);
    return challenge.response;
  }

  function requestPasswordReset({ email }, ip) {
    if (!sendCode) throw new AccountError('MAIL_UNAVAILABLE', '邮箱验证暂不可用。');
    email = normalizeEmail(email);
    if (!validEmail(email)) throw new AccountError('INVALID_EMAIL', '请输入有效的邮箱地址。');
    limit(`reset:ip:${ip}`, 12, 10 * MINUTE);
    limit(`reset:email:${email}`, 8, 10 * MINUTE);
    const oldSalt = getAccount.get(email)?.salt;
    const challenge = issueCode(email, 'reset', { oldSalt });
    // A request returns the same result before SMTP work, whether or not the account exists.
    if (oldSalt) setImmediate(() => {
      void deliverCode(challenge).catch(() => console.error('密码重置验证码发送失败。'));
    });
    return challenge.response;
  }

  const invalidCode = () => new AccountError('INVALID_CODE', '验证码无效或已过期。');

  function verifyCode({ challengeId, code }, ip, purpose) {
    limit(`verify:ip:${ip}`, 30, 10 * MINUTE);
    const entry = typeof challengeId === 'string' && TOKEN.test(challengeId) ? challenges.get(challengeId) : null;
    if (!entry || entry.purpose !== purpose || !entry.sent || entry.expires <= Date.now() ||
        typeof code !== 'string' || !/^\d{6}$/.test(code)) throw invalidCode();
    if (!timingSafeEqual(entry.hash, codeHash(challengeId, code))) {
      if (++entry.attempts >= 5) discard(challengeId, entry);
      throw invalidCode();
    }
    discard(challengeId, entry);
    return entry;
  }

  function verify(fields, ip) {
    const entry = verifyCode(fields, ip, 'register');
    const token = randomToken();
    const expires = Date.now() + SESSION_LIFETIME;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (getAccount.get(entry.email)) throw new AccountError('EMAIL_IN_USE', '此邮箱已注册，请登录。');
      insertAccount.run(entry.email, entry.salt, entry.passwordHash);
      insertSession.run(tokenHash(token), entry.email, expires);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return { email: entry.email, token, expires };
  }

  async function resetPassword(fields, ip) {
    if (!validPassword(fields.password)) throw new AccountError('INVALID_PASSWORD', '新密码至少 8 个字符，且长度不能超过 256 字节。');
    const entry = verifyCode(fields, ip, 'reset');
    const salt = randomBytes(16).toString('hex');
    const passwordHash = (await derive(fields.password, salt, 64)).toString('hex');
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!updatePassword.run(salt, passwordHash, entry.email, entry.oldSalt).changes) throw invalidCode();
      deleteAccountSessions.run(entry.email);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const id = byEmail.get(`reset:${entry.email}`);
    if (id) discard(id, challenges.get(id));
    return entry.email;
  }

  function authenticate(token) {
    const hash = typeof token === 'string' && TOKEN.test(token) ? tokenHash(token) : null;
    const account = hash && getSession.get(hash, Date.now());
    if (!account) throw new AccountError('AUTH_REQUIRED', '登录已失效，请重新登录。');
    return { ...account, hash };
  }

  function registerDevice(email, { id, name, platform, publicKey, details, controllerOnly, phoneTag }) {
    name = typeof name === 'string' ? name.trim() : '';
    if (typeof id !== 'string' || !DEVICE_ID.test(id) || !name || name.length > 60 ||
        /[\u0000-\u001f\u007f]/.test(name) ||
        !(platform === 'windows' || platform === 'android' && controllerOnly === true) || !validDeviceKey(publicKey)) {
      throw new AccountError('INVALID_DEVICE', '设备信息无效。');
    }
    const existing = getDevice.get(email, id);
    if (existing && (existing.publicKey !== publicKey || existing.platform !== platform)) {
      throw new AccountError('INVALID_DEVICE', '设备密钥与已登记设备不匹配。');
    }
    if (existing?.removed) {
      throw new AccountError('DEVICE_REMOVED', '此设备已从账号移除。');
    }
    const tag = platform === 'android' && typeof phoneTag === 'string' && /^[A-Za-z0-9_-]{43}$/.test(phoneTag) ? phoneTag : null;
    if (tag) {
      const prior = priorPhone.get(email, tag);
      if (prior && prior.id !== id && !existing) {
        restorePhone.run(id, publicKey, deviceDetails(details, platform), Date.now(), email, prior.id);
        return;
      }
    }
    if (!existing && getDevices.all(email, 1).length >= 50) {
      throw new AccountError('DEVICE_LIMIT', '此账号已达到设备数量上限。');
    }
    saveDevice.run(email, id, name, platform, publicKey, Date.now(), deviceDetails(details, platform));
    if (tag && !priorPhone.get(email, tag)) tagPhone.run(tag, email, id);
  }

  function renameDevice(email, id, name) {
    name = typeof name === 'string' ? name.trim() : '';
    if (!name || name.length > 60 || /[\u0000-\u001f\u007f]/.test(name)) {
      throw new AccountError('INVALID_DEVICE_NAME', '请输入 1 到 60 个字符的设备名称。');
    }
    if (!setDeviceName.run(name, email, id).changes) {
      throw new AccountError('DEVICE_NOT_FOUND', '此设备已不在你的账号列表中。');
    }
    return name;
  }

  function sweep(now) {
    if (now < nextSweep) return;
    nextSweep = now + MINUTE;
    for (const [id, entry] of challenges) if (entry.expires <= now) discard(id, entry);
    for (const [key, entry] of limits) if (entry.expires <= now) limits.delete(key);
    expiredSessions.run(now);
  }

  return {
    requestCode, verify, requestPasswordReset, resetPassword, authenticate, registerDevice, renameDevice, sweep,
    removeDevice: (email, id) => markDeviceRemoved.run(email, id).changes > 0,
    wasDeviceRemoved: (email, id) => getDevice.get(email, id)?.removed === 1,
    device: (email, id) => {
      const device = getDevice.get(email, id);
      return device?.removed === 0 ? readDevice(device) : null;
    },
    devices: (email, includeControllers = false) => getDevices.all(email, Number(includeControllers)).map(readDevice),
    seen: (email, id) => touchDevice.run(Date.now(), email, id),
    revoke: hash => deleteSession.run(hash),
    close: () => db.close()
  };
}
