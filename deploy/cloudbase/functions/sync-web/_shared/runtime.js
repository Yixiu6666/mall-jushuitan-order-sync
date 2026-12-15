/**
 * 云端共享运行时核心：被 sync-timer（事件函数）与 sync-web（HTTP 函数）同时复用。
 *
 * 关键事实（已逐条核验官方文档）：
 * 1. 普通事件云函数环境会自动注入 TENCENTCLOUD_SECRETID/SECRETKEY，
 *    `cloud.init({ env: SYMBOL_CURRENT_ENV })` 即可访问数据库。
 *    依据：https://docs.cloudbase.net/cloud-function/resource-integration/cloudbase
 * 2. HTTP 云函数（Web 云函数）环境**不会**注入上述凭证，必须显式传
 *    `accessKey: process.env.CLOUDBASE_APIKEY` 或 secretId+secretKey，
 *    否则所有 SDK 调用报 getCredential failed。同上文档。
 * 3. HTTP 云函数本质是监听 9000 端口的标准 Web 服务，不是 event/handler 形态。
 *    依据：https://docs.cloudbase.net/cloud-function/develop/how-to-writing-functions-code
 * 4. 定时触发器只挂在普通事件函数上（config.json 的 triggers），
 *    7 段 cron，`0 * * * * * *` = 每分钟。
 *    依据：https://docs.cloudbase.net/cloud-function/timer-trigger
 *
 * 因此部署形态是**两个函数**共享本文件与 src/engine.js：
 *   - sync-timer：每分钟被唤醒，读 nextRunAt 判断是否到期
 *   - sync-web：9000 端口 HTTP 服务，提供与本地 server/index.js 同形的 API
 * 二者读写同一组云数据库集合，因此界面配置与后台轮询用的是同一份真实后端状态。
 */

const path = require('path');
const crypto = require('crypto');
const cloud = require('@cloudbase/node-sdk');

// 本文件位于 functions/<fn>/_shared/，src/ 副本在 functions/<fn>/src/
const ROOT = path.resolve(__dirname, '..');
const { SyncEngine } = require(path.join(ROOT, 'src', 'engine'));
const { CredentialCipher } = require(path.join(ROOT, 'src', 'crypto'));
const { WshotoClient } = require(path.join(ROOT, 'src', 'mall'));
const { JushuitanClient } = require(path.join(ROOT, 'src', 'jushuitan'));
const { CloudBaseStore } = require('./store');

const MASK = '***configured***';
const LOCK_TTL_MS = 10 * 60 * 1000;

/**
 * 初始化 CloudBase 实例。
 *
 * 事件函数（timer）运行环境自动注入临时密钥，无需显式凭证；
 * HTTP 函数（web）必须显式配置，优先 CLOUDBASE_APIKEY，其次腾讯云密钥对。
 * 缺少凭证时抛出明确错误，而不是让每个 SDK 调用各自报 getCredential failed。
 */
function initCloudBase({ kind }) {
  const config = { env: process.env.TCB_ENV || cloud.SYMBOL_CURRENT_ENV };

  if (kind === 'web') {
    if (process.env.CLOUDBASE_APIKEY) {
      config.accessKey = process.env.CLOUDBASE_APIKEY;
    } else if (process.env.TENCENTCLOUD_SECRETID && process.env.TENCENTCLOUD_SECRETKEY) {
      config.secretId = process.env.TENCENTCLOUD_SECRETID;
      config.secretKey = process.env.TENCENTCLOUD_SECRETKEY;
    } else {
      throw new Error(
        'HTTP 云函数缺少 SDK 凭证：请在函数环境变量配置 CLOUDBASE_APIKEY（推荐）或 TENCENTCLOUD_SECRETID/SECRETKEY',
      );
    }
  }

  return cloud.init(config);
}

function createRuntime({ kind }) {
  const app = initCloudBase({ kind });
  const db = app.database();
  const store = new CloudBaseStore(db);
  return { app, db, store };
}

function scopeOf(mode) {
  return mode === 'mock' ? 'mock' : 'real';
}

/**
 * 读取配置。secrets 字段为 AES-256-GCM 密文，解密仅在构造真实客户端时发生。
 * 云函数无安全本地磁盘，主密钥必须来自环境变量 SYNC_MASTER_KEY。
 */
async function loadSettings(store) {
  const raw = await store.getAllSettings();
  return {
    mode: raw.mode || 'mock',
    running: raw.running === true,
    intervalMinutes: Number(raw.intervalMinutes || 5),
    backfillMinutes: Number(raw.backfillMinutes || 0),
    jstShopId: raw.jstShopId ? String(raw.jstShopId) : '',
    expressMapping: raw.expressMapping || {},
    skuMapping: raw.skuMapping || {},
    allowPassThroughExpress: raw.allowPassThroughExpress === true,
    allowUids: Array.isArray(raw.allowUids) ? raw.allowUids : [],
    secrets: raw.secrets || {},
  };
}

function cipherForCloud() {
  if (!process.env.SYNC_MASTER_KEY) {
    throw new Error('云端缺少 SYNC_MASTER_KEY 环境变量，无法加解密凭证');
  }
  // 云函数只读文件系统，keyPath 仅作兜底；实际密钥来自 SYNC_MASTER_KEY
  return new CredentialCipher({ keyPath: '/tmp/.sync-master-key' });
}

/**
 * 构造两端客户端。mock 模式绝不实例化真实客户端，不发任何外部请求。
 */
function buildClients(settings) {
  if (settings.mode === 'mock') {
    const { MockMall, MockJushuitan } = require(path.join(ROOT, 'src', 'mock'));
    return { mall: new MockMall({}), jst: new MockJushuitan({}), mode: 'mock' };
  }

  const cipher = cipherForCloud();
  const decrypt = (value) => {
    if (!value) return '';
    try {
      return cipher.decrypt(value);
    } catch {
      return '';
    }
  };

  const appId = decrypt(settings.secrets.mallAppId);
  const mallAppSecret = decrypt(settings.secrets.mallAppSecret);
  const appKey = decrypt(settings.secrets.jstAppKey);
  const appSecret = decrypt(settings.secrets.jstAppSecret);
  const accessToken = decrypt(settings.secrets.jstAccessToken);
  const refreshToken = decrypt(settings.secrets.jstRefreshToken);

  const mall = appId && mallAppSecret ? new WshotoClient({ appId, appSecret: mallAppSecret }) : null;
  const jst =
    appKey && appSecret && accessToken
      ? new JushuitanClient({
          appKey,
          appSecret,
          accessToken,
          refreshToken,
          tokenObtainedAt: Number(settings.jstTokenObtainedAt || 0),
        })
      : null;
  return { mall, jst, mode: 'real' };
}

/**
 * 令牌自动续期后的持久化回调（云端版）。
 * 新令牌立即加密写回 sync_settings，供下一次冷启动的函数实例使用。
 */
function tokenPersister(store) {
  return async (renewed) => {
    const cipher = cipherForCloud();
    const raw = await store.getAllSettings();
    await store.saveSettings({
      secrets: {
        ...(raw.secrets || {}),
        jstAccessToken: cipher.encrypt(renewed.accessToken),
        jstRefreshToken: cipher.encrypt(renewed.refreshToken),
      },
      jstTokenObtainedAt: renewed.obtainedAt,
    });
  };
}

function buildEngine({ store, settings, clients, onTokenRenewed }) {
  return new SyncEngine({
    store,
    settings,
    clients,
    onTokenRenewed,
    logger: {
      info: (message) => console.log(`[info] ${message}`),
      warn: (message) => console.warn(`[warn] ${message}`),
      error: (message) => console.error(`[error] ${message}`),
    },
  });
}

/**
 * 到期判断：nextRunAt 由上一轮执行结束时写入（now + intervalMinutes）。
 * 每分钟被唤醒一次，只有真正到期才执行，从而支持任意 N 分钟间隔。
 * 注意：到期判断与引擎内部的分布式锁共同保证并发安全，
 * 即使多个实例同时被唤醒也只有一个能真正执行。
 */
function isDue(nextRunAt, nowSeconds) {
  const next = Number(nextRunAt || 0);
  // nextRunAt 为 0/null 表示「尚未排期」，视为到期以便立即执行首轮
  if (!next) return true;
  return nowSeconds >= next;
}

/**
 * 执行一轮同步（timer 与手动共用）。
 * @returns {object} { ok, skipped?, reason?, result? }
 */
async function runSync({ store, trigger }) {
  const settings = await loadSettings(store);
  const scope = scopeOf(settings.mode);

  if (!settings.running) {
    return { ok: true, skipped: true, reason: 'paused' };
  }

  const now = Math.floor(Date.now() / 1000);
  const nextRunAt = await store.getState(`nextRunAt:${scope}`, 0);
  if (trigger !== 'manual' && !isDue(nextRunAt, now)) {
    return { ok: true, skipped: true, reason: 'not-due', nextRunAt: Number(nextRunAt || 0), now };
  }

  const clients = buildClients(settings);
  if (settings.mode === 'real' && (!clients.mall || !clients.jst)) {
    return { ok: false, error: '真实模式缺少两端凭证' };
  }

  const engine = buildEngine({ store, settings, clients, onTokenRenewed: tokenPersister(store) });
  const result = await engine.runOnce({ trigger, force: trigger === 'manual' });

  // 引擎在 runOnce 的 finally 里已写入 nextRunAt；此处仅在引擎未写时兜底
  const after = await store.getState(`nextRunAt:${scope}`, null);
  if (!after) {
    const intervalMinutes = Math.max(1, Number(settings.intervalMinutes || 5));
    await store.saveState({
      [`nextRunAt:${scope}`]: Math.floor(Date.now() / 1000) + intervalMinutes * 60,
    });
  }

  return { ok: true, result };
}

/**
 * 解析网关注入的 x-cloudbase-context（Base64 JSON），取 uid。
 * 依据：https://docs.cloudbase.net/faq/knowledge/cloudrun-authentication-integration
 * 「开启鉴权后，网关验证通过的请求会将用户信息通过请求头传递给后端服务」。
 *
 * 注意：这里不能用 `app.auth().getAuthContext({headers})`。SDK 类型
 * (types/index.d.ts:484) 明确其入参是云函数 context（IContextParam），
 * 不是 HTTP headers；传 headers 会拿不到 uid。
 */
function uidFromHeaders(headers) {
  const raw = headers?.['x-cloudbase-context'];
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
    const uid = parsed?.uid;
    return uid ? String(uid) : null;
  } catch {
    return null;
  }
}

/**
 * 鉴权：网关已验证的 uid 必须在 allowUids 白名单内。
 * 未配置白名单 → 默认拒绝（默认安全）。
 * 开发/本地联调可用 SYNC_DEV_TOKEN 走共享口令（仅显式设置时启用）。
 */
async function authenticate({ store, headers }) {
  const settings = await loadSettings(store);

  const devToken = process.env.SYNC_DEV_TOKEN;
  if (devToken) {
    const given = headers?.['x-sync-dev-token'];
    if (given && crypto.timingSafeEqual(Buffer.from(String(given)), Buffer.from(devToken))) {
      return { ok: true, uid: 'dev-token' };
    }
  }

  const uid = uidFromHeaders(headers);
  if (!uid) return { ok: false, reason: 'NO_UID' };

  if (!Array.isArray(settings.allowUids) || settings.allowUids.length === 0) {
    return { ok: false, reason: 'NO_ALLOWLIST', uid };
  }
  if (!settings.allowUids.map(String).includes(uid)) {
    return { ok: false, reason: 'UID_NOT_ALLOWED', uid };
  }
  return { ok: true, uid };
}

module.exports = {
  MASK,
  LOCK_TTL_MS,
  COLLECTIONS: require('./store').COLLECTIONS,
  createRuntime,
  loadSettings,
  buildClients,
  buildEngine,
  tokenPersister,
  runSync,
  isDue,
  scopeOf,
  authenticate,
  uidFromHeaders,
  cipherForCloud,
};
