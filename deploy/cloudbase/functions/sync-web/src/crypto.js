/**
 * 凭证加密存储。
 *
 * - AES-256-GCM，随机 12 字节 IV，密文格式 `v1:<iv>:<tag>:<data>`（base64）
 * - 主密钥来自环境变量 SYNC_MASTER_KEY（32 字节 base64 或 64 位 hex）
 * - 未提供时在本机 data/ 下生成并 0600 权限保存（仅首次；生产应注入环境变量）
 * - 数据库中只存密文；接口返回时绝不回显明文，日志中绝不打印密文或明文
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ALGO = 'aes-256-gcm';
const IV_LENGTH = 12;
const KEY_LENGTH = 32;

function normalizeKey(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, 'hex');
  try {
    const buf = Buffer.from(text, 'base64');
    if (buf.length === KEY_LENGTH) return buf;
  } catch {
    /* fallthrough */
  }
  // 允许任意长度口令，派生固定长度密钥
  return crypto.createHash('sha256').update(text, 'utf8').digest();
}

function loadOrCreateKey(keyPath, cache) {
  if (cache.key) return cache.key;

  const fromEnv = normalizeKey(process.env.SYNC_MASTER_KEY);
  if (fromEnv) {
    cache.key = fromEnv;
    return cache.key;
  }

  try {
    if (fs.existsSync(keyPath)) {
      const raw = fs.readFileSync(keyPath, 'utf8').trim();
      const key = normalizeKey(raw);
      if (key) {
        cache.key = key;
        return cache.key;
      }
    }
  } catch {
    /* fallthrough to create */
  }

  const created = crypto.randomBytes(KEY_LENGTH);
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  fs.writeFileSync(keyPath, created.toString('hex'), { mode: 0o600 });
  try {
    fs.chmodSync(keyPath, 0o600);
  } catch {
    /* best effort */
  }
  cache.key = created;
  return cache.key;
}

class CredentialCipher {
  constructor({ keyPath } = {}) {
    this.keyPath = keyPath || path.join(process.cwd(), 'data', '.master.key');
    // 缓存按实例隔离：不同 keyPath 的实例互不影响
    this._cache = {};
  }

  encrypt(plainText) {
    if (plainText === null || plainText === undefined) return null;
    const text = String(plainText);
    if (text === '') return '';
    const key = loadOrCreateKey(this.keyPath, this._cache);
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGO, key, iv);
    const enc = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
  }

  decrypt(payload) {
    if (payload === null || payload === undefined) return null;
    const text = String(payload);
    if (text === '') return '';
    const parts = text.split(':');
    if (parts.length !== 4 || parts[0] !== 'v1') {
      throw new Error('凭证密文格式非法');
    }
    const key = loadOrCreateKey(this.keyPath, this._cache);
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const data = Buffer.from(parts[3], 'base64');
    const decipher = crypto.createDecipheriv(ALGO, key, iv);
    decipher.setAuthTag(tag);
    const dec = Buffer.concat([decipher.update(data), decipher.final()]);
    return dec.toString('utf8');
  }

  /** 仅用于判断「是否已配置」，不返回明文。 */
  isConfigured(payload) {
    try {
      const plain = this.decrypt(payload);
      return Boolean(plain);
    } catch {
      return false;
    }
  }
}

module.exports = { CredentialCipher, normalizeKey };
