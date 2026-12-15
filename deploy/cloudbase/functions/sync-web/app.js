/**
 * sync-web：HTTP 云函数（Web 云函数），监听 9000 端口的标准 Web 服务。
 *
 * 官方定义：「HTTP 云函数本质是一个标准 Web 服务，需在 9000 端口上监听 HTTP 请求」，
 * 且必须提供 scf_bootstrap 启动脚本。本文件只依赖 Node 内置 http，
 * 不引入 Express，减少部署时的依赖与启动风险。
 *
 * 鉴权（依据官方「开启 HTTP 身份认证」）：
 * 在云开发控制台 → HTTP 网关 → 路由管理，对本服务的 /api/* 打开「身份认证」开关。
 * 网关验证通过后把用户信息以 x-cloudbase-context（Base64 JSON，含 uid）注入请求头，
 * 本服务再校验 uid 是否在 sync_settings.allowUids 白名单内。
 * 未开启网关鉴权时，没有该请求头 → 一律 401，不会放行匿名请求。
 *
 * SDK 凭证：HTTP 云函数环境不自动注入密钥，必须配置 CLOUDBASE_APIKEY
 * （或 TENCENTCLOUD_SECRETID/SECRETKEY），见 _shared/runtime.js 的 initCloudBase。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const {
  MASK,
  createRuntime,
  loadSettings,
  buildClients,
  buildEngine,
  runSync,
  scopeOf,
  authenticate,
  cipherForCloud,
  tokenPersister,
} = require('./_shared/runtime');

// public/ 随函数一起打包到 functions/sync-web/public/
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = 9000;

// 惰性初始化：便于在无 SDK 凭证的本地环境做 smoke test，
// 真正部署时首个请求即初始化，缺凭证会在该请求返回明确错误。
let runtime;
function getRuntime() {
  if (!runtime) runtime = createRuntime({ kind: 'web' });
  return runtime;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function contentType(filePath) {
  const map = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.json': 'application/json; charset=utf-8',
  };
  return map[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function serveStatic(res, pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const target = path.join(PUBLIC_DIR, relative);
  if (!target.startsWith(PUBLIC_DIR)) {
    sendJson(res, 403, { error: 'forbidden' });
    return;
  }
  fs.readFile(target, (error, data) => {
    if (error) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType(target), 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

async function handleApi(req, res, pathname, url) {
  const method = String(req.method || 'GET').toUpperCase();
  const store = getRuntime().store;

  // 健康检查：不需要登录，且不返回任何业务数据
  if (method === 'GET' && pathname === '/api/health') {
    const settings = await loadSettings(store);
    return sendJson(res, 200, { ok: true, mode: settings.mode, running: settings.running });
  }

  // 其余 /api/* 全部需要鉴权
  const auth = await authenticate({ store, headers: req.headers });
  if (!auth.ok) {
    return sendJson(res, 401, { error: '未授权', reason: auth.reason });
  }

  if (method === 'GET' && pathname === '/api/me') {
    return sendJson(res, 200, { uid: auth.uid });
  }

  const settings = await loadSettings(store);

  if (method === 'GET' && pathname === '/api/state') {
    const scope = scopeOf(settings.mode);
    return sendJson(res, 200, {
      settings: {
        mode: settings.mode,
        running: settings.running,
        intervalMinutes: settings.intervalMinutes,
        backfillMinutes: settings.backfillMinutes,
        jstShopId: settings.jstShopId,
        expressMapping: settings.expressMapping,
        skuMapping: settings.skuMapping,
        allowPassThroughExpress: settings.allowPassThroughExpress,
        allowUids: settings.allowUids,
        credentials: {
          mallAppId: settings.secrets.mallAppId ? MASK : '',
          mallAppSecret: settings.secrets.mallAppSecret ? MASK : '',
          jstAppKey: settings.secrets.jstAppKey ? MASK : '',
          jstAppSecret: settings.secrets.jstAppSecret ? MASK : '',
          jstAccessToken: settings.secrets.jstAccessToken ? MASK : '',
          jstRefreshToken: settings.secrets.jstRefreshToken ? MASK : '',
        },
        jstToken: (() => {
          if (settings.mode === 'mock') {
            return { level: 'missing', message: '模拟模式无需真实令牌' };
          }
          if (!settings.secrets.jstAccessToken) {
            return { level: 'missing', message: '未配置聚水潭 access_token' };
          }
          const clients = buildClients(settings);
          if (!clients.jst) return { level: 'missing', message: '聚水潭凭证不完整' };
          const status = clients.jst.tokenStatus();
          return {
            level: status.level,
            reason: status.reason,
            message: status.message,
            expiresIn: status.expiresIn,
            canRefresh: status.level === 'expiring' || status.level === 'ok',
          };
        })(),
      },
      state: {
        mode: settings.mode,
        running: settings.running,
        lastRunAt: await store.getState(`lastRunAt:${scope}`, null),
        nextRunAt: settings.running ? await store.getState(`nextRunAt:${scope}`, null) : null,
        mallCursor: await store.getState(`mallCursor:${scope}`, 0),
      },
      counts: {
        uploaded: await store.countByActionStatus('upload', 'success'),
        delivered: await store.countByActionStatus('shipback', 'success'),
        failed:
          (await store.countByActionStatus('upload', 'failed')) +
          (await store.countByActionStatus('shipback', 'failed')),
        pending: (await store.listOrderLinksByStatus(['pending_action'], { limit: 1000 })).length,
      },
    });
  }

  if (method === 'POST' && pathname === '/api/settings') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const patch = {};
    for (const key of [
      'mode',
      'intervalMinutes',
      'backfillMinutes',
      'jstShopId',
      'expressMapping',
      'skuMapping',
      'allowPassThroughExpress',
      'allowUids',
    ]) {
      if (key in body) patch[key] = body[key];
    }
    if (patch.mode && !['mock', 'real'].includes(patch.mode)) {
      return sendJson(res, 400, { error: 'mode 只能是 mock 或 real' });
    }
    if (patch.intervalMinutes !== undefined) {
      const minutes = Number(patch.intervalMinutes);
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) {
        return sendJson(res, 400, { error: 'intervalMinutes 取值范围 1-1440' });
      }
      patch.intervalMinutes = minutes;
    }

    // 凭证：留空或掩码表示保持不变；只有显式新值才加密入库
    const cipher = cipherForCloud();
    const creds = body.credentials || {};
    const secrets = { ...settings.secrets };
    const apply = (field) => {
      const value = creds[field];
      if (typeof value === 'string' && value && value !== MASK) {
        secrets[field] = cipher.encrypt(value);
      }
    };
    ['mallAppId', 'mallAppSecret', 'jstAppKey', 'jstAppSecret', 'jstAccessToken', 'jstRefreshToken'].forEach(apply);
    if (creds.jstAccessToken && creds.jstAccessToken !== MASK) {
      patch.jstTokenObtainedAt = Math.floor(Date.now() / 1000);
    }

    await store.saveSettings({ ...patch, secrets });
    return sendJson(res, 200, { ok: true });
  }

  /**
   * 主动续期聚水潭令牌（官方 docId=23）。
   * 必须在到期前 12 小时内、且距获取满 15 天才有效；过期未续只能重新授权。
   */
  if (method === 'POST' && pathname === '/api/token/refresh') {
    if (settings.mode !== 'real') {
      return sendJson(res, 400, { error: '仅真实模式可续期聚水潭令牌' });
    }
    const clients = buildClients(settings);
    if (!clients.jst) {
      return sendJson(res, 400, { error: '聚水潭客户端未就绪' });
    }
    const status = clients.jst.tokenStatus();
    if (status.level !== 'expiring' && status.level !== 'ok') {
      return sendJson(res, 409, { error: `当前不可续期：${status.message}` });
    }
    try {
      const renewed = await clients.jst.refreshToken();
      const cipher = cipherForCloud();
      const secrets = {
        ...settings.secrets,
        jstAccessToken: cipher.encrypt(renewed.accessToken),
        jstRefreshToken: cipher.encrypt(renewed.refreshToken),
      };
      await store.saveSettings({
        secrets,
        jstTokenObtainedAt: renewed.obtainedAt,
      });
      return sendJson(res, 200, { ok: true, expiresIn: renewed.expiresIn });
    } catch (error) {
      return sendJson(res, 502, { error: `聚水潭续期失败：${error.message}` });
    }
  }

  if (method === 'POST' && pathname === '/api/control') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const scope = scopeOf(settings.mode);
    const action = String(body.action || '');

    if (action === 'start') {
      const clients = buildClients(settings);
      if (settings.mode === 'real' && (!clients.mall || !clients.jst)) {
        return sendJson(res, 400, { error: '真实模式缺少两端凭证，无法启动' });
      }
      await store.saveSettings({ running: true });
      await store.saveState({
        [`running:${scope}`]: true,
        [`nextRunAt:${scope}`]: Math.floor(Date.now() / 1000),
      });
      return sendJson(res, 200, { ok: true, running: true });
    }

    if (action === 'pause') {
      await store.saveSettings({ running: false });
      await store.saveState({ [`running:${scope}`]: false, [`nextRunAt:${scope}`]: null });
      return sendJson(res, 200, { ok: true, running: false });
    }

    if (action === 'run') {
      const clients = buildClients(settings);
      if (settings.mode === 'real' && (!clients.mall || !clients.jst)) {
        return sendJson(res, 400, { error: '真实模式缺少两端凭证，无法执行' });
      }
      const engine = buildEngine({ store, settings, clients, onTokenRenewed: tokenPersister(store) });
      const result = await engine.runOnce({ trigger: 'manual', force: true });
      return sendJson(res, 200, { ok: true, result });
    }

    return sendJson(res, 400, { error: '未知操作' });
  }

  if (method === 'POST' && pathname === '/api/check') {
    const body = JSON.parse((await readBody(req)) || '{}');
    return sendJson(res, 200, await checkConnectivity({ settings, target: String(body.target || 'all') }));
  }

  if (method === 'GET' && pathname === '/api/runs') {
    return sendJson(res, 200, { runs: await store.listRuns({ limit: 50 }) });
  }

  if (method === 'GET' && pathname === '/api/logs') {
    return sendJson(res, 200, { logs: await store.listLogs({ limit: 300 }) });
  }

  if (method === 'GET' && pathname === '/api/orders') {
    return sendJson(res, 200, { orders: await store.listOrderLinks({ limit: 500 }) });
  }

  if (method === 'GET' && pathname === '/api/aftersales') {
    const syncStatus = url.searchParams.get('syncStatus') || undefined;
    return sendJson(res, 200, {
      afterSales: await store.listAfterSaleLinks({ limit: 500, syncStatus }),
    });
  }

  return sendJson(res, 404, { error: '接口不存在' });
}

/**
 * 鉴权连通性检查。只做只读操作，不写任何业务数据。
 */
async function checkConnectivity({ settings, target }) {
  const result = { mode: settings.mode, checkedAt: new Date().toISOString(), targets: {} };

  if (settings.mode === 'mock') {
    result.targets.mall = { ok: true, message: '模拟模式：无需真实凭证' };
    result.targets.jst = { ok: true, message: '模拟模式：无需真实凭证' };
    return result;
  }

  const clients = buildClients(settings);

  if (target === 'all' || target === 'mall') {
    if (!clients.mall) {
      result.targets.mall = { ok: false, message: '缺少企微管家 appId / appSecret' };
    } else {
      try {
        const token = await clients.mall.getAccessToken({ force: true });
        result.targets.mall = { ok: true, message: `access_token 获取成功（${String(token).length} 字节）` };
      } catch (error) {
        result.targets.mall = { ok: false, message: error.message };
      }
    }
  }

  if (target === 'all' || target === 'jst') {
    if (!clients.jst) {
      result.targets.jst = { ok: false, message: '缺少聚水潭 appKey / appSecret / accessToken' };
    } else {
      try {
        const res = await clients.jst.queryLogistics({
          shopId: settings.jstShopId || undefined,
          pageIndex: 1,
          pageSize: 1,
          modifiedBegin: new Date(Date.now() - 3600_000).toISOString().slice(0, 19).replace('T', ' '),
          modifiedEnd: new Date().toISOString().slice(0, 19).replace('T', ' '),
        });
        result.targets.jst = {
          ok: true,
          message: `连接成功，可见发货记录 ${res.dataCount ?? res.orders.length} 条`,
        };
      } catch (error) {
        result.targets.jst = { ok: false, message: error.message };
      }
    }
  }

  return result;
}

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, 'http://localhost');
  const pathname = parsed.pathname;

  try {
    const current = getRuntime();
    if (!current.ready) {
      await current.store.ensureCollections();
      current.ready = true;
    }
    if (!pathname.startsWith('/api/')) {
      return serveStatic(res, pathname);
    }
    return await handleApi(req, res, pathname, parsed);
  } catch (error) {
    console.error(`[api] ${req.method} ${pathname}: ${error.message}`);
    if (!res.headersSent) sendJson(res, 500, { error: '服务内部错误' });
    return undefined;
  }
});

// HTTP 云函数默认端口必须为 9000
server.listen(PORT, '0.0.0.0', () => {
  console.log(`sync-web 已启动，监听 ${PORT}`);
});

module.exports = { server, handleApi };
