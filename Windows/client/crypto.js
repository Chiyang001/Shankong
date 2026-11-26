(() => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const protocol = 'flash-control/v1';
  const assistAlphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const hexId = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();

  function encode(bytes) {
    const chunks = [];
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
    }
    return btoa(chunks.join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function decode(text) {
    if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) throw new Error('无效的编码');
    return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), character => character.charCodeAt(0));
  }

  function newInvite() {
    const id = hexId(crypto.getRandomValues(new Uint8Array(6)));
    const secret = crypto.getRandomValues(new Uint8Array(16));
    return { id, secret, code: `${id}-${encode(secret)}` };
  }

  function parseInvite(input) {
    const match = /^([A-Fa-f\d]{12})-([\w-]{22})$/.exec(input.trim());
    if (!match) throw new Error('请输入对方分享的完整邀请码，邀请码区分大小写。');
    const secret = decode(match[2]);
    if (secret.length !== 16 || encode(secret) !== match[2]) throw new Error('请输入对方分享的完整邀请码。');
    return { id: match[1].toUpperCase(), secret };
  }

  async function deriveAssistInvite(code) {
    const key = await crypto.subtle.importKey('raw', encoder.encode(code), 'PBKDF2', false, ['deriveBits']);
    const material = new Uint8Array(await crypto.subtle.deriveBits({
      name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(`${protocol}/assist-code`), iterations: 600_000
    }, key, 176));
    return { id: hexId(material.subarray(0, 6)), secret: material.subarray(6), code };
  }

  function newAssistInvite() {
    let code = '';
    // 252 is the largest multiple of the alphabet size that fits in one byte.
    while (code.length < 8) {
      for (const byte of crypto.getRandomValues(new Uint8Array(8 - code.length))) {
        if (byte < 252) code += assistAlphabet[byte % assistAlphabet.length];
      }
    }
    return deriveAssistInvite(code);
  }

  function parseAssistInvite(input) {
    const code = input.trim();
    if (/^[A-Za-z0-9]{8}$/.test(code)) return deriveAssistInvite(code.toUpperCase());
    if (code.length === 35) return parseInvite(code);
    throw new Error('请输入 8 位邀请码，只包含字母和数字。');
  }

  async function makeCipher(invite, role) {
    const { id, secret } = invite;
    const baseKey = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey', 'deriveBits']);
    const salt = encoder.encode(`${protocol}/${id}`);
    const derive = label => ({ name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(label) });
    const other = role === 'host' ? 'controller' : 'host';
    const deriveKey = direction => crypto.subtle.deriveKey(derive(`signal/${direction}`), baseKey, { name: 'AES-GCM', length: 256 }, false, [direction === role ? 'encrypt' : 'decrypt']);
    const [proof, outgoing, incoming] = await Promise.all([
      crypto.subtle.deriveBits(derive('join-proof'), baseKey, 256),
      deriveKey(role),
      deriveKey(other),
    ]);
    const aad = (direction, seq) => encoder.encode(`${protocol}/${id}/${direction}/${seq}`);
    let sendSeq = 0;
    let recvSeq = 0;
    return {
      proof: encode(new Uint8Array(proof)),
      async seal(message) {
        const seq = ++sendSeq;
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(role, seq) }, outgoing, encoder.encode(JSON.stringify(message)));
        return { type: 'signal', seq, iv: encode(iv), data: encode(new Uint8Array(encrypted)) };
      },
      async open({ seq, iv, data }) {
        if (!Number.isSafeInteger(seq) || seq !== recvSeq + 1 || !/^[A-Za-z0-9_-]{16}$/.test(iv) || typeof data !== 'string' || data.length > 92 * 1024) {
          throw new Error('无法验证会话消息。');
        }
        const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(iv), additionalData: aad(other, seq) }, incoming, decode(data));
        const message = JSON.parse(decoder.decode(decrypted));
        if (!message || typeof message.type !== 'string') throw new Error('无法验证会话消息。');
        recvSeq = seq;
        return message;
      },
    };
  }

  globalThis.FlashCrypto = Object.freeze({ newInvite, parseInvite, newAssistInvite, parseAssistInvite, makeCipher });
})();
