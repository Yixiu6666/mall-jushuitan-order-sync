/**
 * 商城 ↔ 聚水潭订单同步网站 —— 后端服务。
 *
 * 安全设计：
 * - 所有 /api/* 需要登录态（httpOnly + SameSite=Strict Cookie + 服务端会话），
   除 /api/auth/login、/api/health。
 * - 管理口令来自环境变量 SYNC_ADMIN_PASSWORD；未设置时首次启动随机生成并打印一次。
 * - 凭证 AES-256-GCM 加密存库，接口只返回 `***configured***` 掩码，绝不回显明文。
 * - 日志不打印任何凭证、token、密文。
 * - 模拟模式与真实模式物理隔离：mode=mock 时只实例化 Mock 客户端，不创建真实 fetch。
 * - 真实模式下同步默认 paused，必须显式启动。
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const { SqliteStore } = require('../src/store');
const { CredentialCipher } = require('../src/crypto');
const { WshotoClient } = require('../src/mall');
const { JushuitanClient } = require('../src/jushuitan');
const { MockMall, MockJushuitan, makePaidOrder, makeAfterSale } = require('../src/mock');
const { SyncEngine } = require('../src/engine');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MASK = '***configured***';

/** 公网出口 IP 探测服务：两个独立来源，任一成功即返回；全部失败返回 null。 */
const PUBLIC_IP_PROBES = ['https://api.ipify.org', 'https://ifconfig.me/ip'];

/**
 * 本机局域网 IP（非回环的 IPv4）。聚水潭白名单要填的是公网出口 IP，
 * 但同机房/内网直连时也可能需要这个，所以一并展示。
 * @returns {string[]} 例如 ['192.168.1.23']
 */
function localIpv4Addresses() {
  const result = [];
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const addr of addresses || []) {
      if (addr.family === 'IPv4' && !addr.internal) result.push(addr.address);
    }
  }
  return result;
}

/**
 * 探测公网出口 IP。只读、带超时、失败静默，绝不阻塞启动。
 仅真实模式调用——模拟模式承诺不发起任何外部请求。
 * @param {number} timeoutMs
 * @returns {Promise<{ip: string, source: string} | null>}
 */
function probePublicIp(timeoutMs = 4000) {
  const attempt = (url) =>
    new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      try {
        const target = new URL(url);
        const req = https.request(
          { hostname: target.hostname, path: target.pathname, method: 'GET', timeout: timeoutMs },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8').trim();
              done(/^\d{1,3}(\.\d{1,3}){3}$/.test(text) ? text : null);
            });
          },
        );
        req.on('timeout', () => {
          req.destroy();
          done(null);
        });
        req.on('error', () => done(null));
        req.end();
      } catch {
        done(null);
      }
    });

  return (async () => {
    for (const url of PUBLIC_IP_PROBES) {
      const ip = await attempt(url);
      if (ip) return { ip, source: url };
    }
    return null;
  })();
}

/**
 * 默认物流公司映射（聚水潭编码 -> 企微管家商城编码）。
 *
 * 聚水潭侧 lc_id / logistics_company 取自 ERP【物流(快递)公司及打印模板】中已配置的编码与名称。
 * 企微管家侧 express_code 必须是商城已开通的快递公司编码。
 * 常见快递在两端的编码高度一致，但并非保证一致，因此：
 *   - 内置映射只是「常见值」，可在界面覆盖或删除；
 *   - 未命中时进入待处理（UNKNOWN_EXPRESS），绝不猜测或截断匹配。
 */
const DEFAULT_EXPRESS_MAPPING = {
  SF: 'SF',
  顺丰速运: 'SF',
  顺丰快递: 'SF',
  YTO: 'YTO',
  圆通速递: 'YTO',
  ZTO: 'ZTO',
  中通快递: 'ZTO',
  STO: 'STO',
  申通快递: 'STO',
  YD: 'YD',
  韵达快递: 'YD',
  JD: 'JD',
  京东物流: 'JD',
  EMS: 'EMS',
  中国邮政EMS: 'EMS',
  JTSD: 'JTSD',
  极兔速运: 'JTSD',
  DBL: 'DBL',
  德邦快递: 'DBL',
};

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

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function contentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.json': 'application/json; charset=utf-8',
  };
  return map[ext] || 'application/octet-stream';
}

function serveStatic(req, res, pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const target = path.join(PUBLIC_DIR, relative);
  // 目录穿越防护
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
    res.writeHead(200, {
      'Content-Type': contentType(target),
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

class App {
  constructor({ dataDir, mode = 'mock', host, cookieSecure, port, probeIp, quietIpGuide = false } = {}) {
    // 可注入的公网 IP 探测函数，供测试替换，避免测试真的联网
    this.probeIp = probeIp || probePublicIp;
    // 测试时关闭 IP 引导输出，避免污染测试日志
    this.quietIpGuide = quietIpGuide;
    this.dataDir = dataDir || path.join(__dirname, '..', 'data');
    fs.mkdirSync(this.dataDir, { recursive: true });

    this.store = new SqliteStore(path.join(this.dataDir, 'sync.db'));
    this.cipher = new CredentialCipher({ keyPath: path.join(this.dataDir, '.master.key') });

    // 监听地址：默认 127.0.0.1（仅本机），设 0.0.0.0 供自有服务器/反向代理场景使用。
    // 显式配置而不自动探测，避免在开发者本机意外暴露到局域网。
    this.host = host !== undefined ? String(host) : process.env.SYNC_HOST || '127.0.0.1';
    this.port = Number(port !== undefined ? port : process.env.PORT || 8787);
    // Cookie Secure：自有服务器走 HTTPS 时置 true。
    // 不读 X-Forwarded-Proto 自动判断——前面可能是不可信代理，伪造该头会让 Cookie 被错误标记。
    const secureFlag = cookieSecure !== undefined ? cookieSecure : process.env.SYNC_COOKIE_SECURE;
    this.cookieSecure = secureFlag === true || String(secureFlag).toLowerCase() === 'true';

    const settings = this.store.getAllSettings();
    this.settings = {
      mode: settings.mode || mode,
      running: settings.running === true,
      intervalMinutes: Number(settings.intervalMinutes || 5),
      backfillMinutes: Number(settings.backfillMinutes || 0),
      jstShopId: settings.jstShopId ? String(settings.jstShopId) : '',
      expressMapping: settings.expressMapping === undefined ? { ...DEFAULT_EXPRESS_MAPPING } : settings.expressMapping,
      skuMapping: settings.skuMapping || {},
      allowPassThroughExpress: settings.allowPassThroughExpress === true,
    };

    // 凭证（密文存库）
    this.secrets = {
      mallAppId: settings.mall?.appId || '',
      mallAppSecret: settings.mall?.appSecret || '',
      jstAppKey: settings.jst?.appKey || '',
      jstAppSecret: settings.jst?.appSecret || '',
      jstAccessToken: settings.jst?.accessToken || '',
      jstRefreshToken: settings.jst?.refreshToken || '',
    };
    // 令牌获取时间（秒）明文存库：不含敏感信息，用于计算到期与可续期窗口
    this.jstTokenObtainedAt = Number(settings.jstTokenObtainedAt || 0);

    this.sessions = new Map();
    // 管理员口令优先级：环境变量 > 上次生成并加密存库的口令 > 本次新生成。
    // 关键：随机生成的口令必须持久化，否则用户记下后重启服务就登录不上。
    this.adminPassword = process.env.SYNC_ADMIN_PASSWORD || null;
    this.passwordGenerated = false;
    if (!this.adminPassword) {
      const stored = settings.adminPassword ? this.safeDecrypt(settings.adminPassword) : null;
      if (stored) {
        this.adminPassword = stored;
      } else {
        this.adminPassword = crypto.randomBytes(6).toString('base64url');
        this.passwordGenerated = true;
        try {
          this.store.saveSettings({ adminPassword: this.cipher.encrypt(this.adminPassword) });
        } catch {
          /* 存不下也继续：本次会话内仍可登录，下次启动会重新生成 */
        }
        this.writeInitialPasswordFile();
      }
    }

    this.mockMall = new MockMall({ stateFile: path.join(this.dataDir, 'mock-mall.json') });
    this.mockJst = new MockJushuitan({ stateFile: path.join(this.dataDir, 'mock-jst.json') });

    // 首次启动时写入默认物流映射；用户保存后以其配置为准（可为空对象，表示不映射）
    if (settings.expressMapping === undefined) {
      this.store.saveSettings({ expressMapping: this.settings.expressMapping });
    }

    this.realMall = null;
    this.realJst = null;
    this.engine = null;
    this.timer = null;
    this.logger = {
      info: (m) => console.log(`[info] ${m}`),
      warn: (m) => console.warn(`[warn] ${m}`),
      error: (m) => console.error(`[error] ${m}`),
    };
    this.rebuildClients();
  }

  /** 按当前设置与模式重建客户端，保证模拟/真实隔离。 */
  rebuildClients() {
    if (this.settings.mode === 'mock') {
      this.realMall = null;
      this.realJst = null;
      // 模拟模式不要求用户先填店铺编号，否则首次体验会全部落到待处理。
      // 这里只给引擎一个占位值，真实模式仍严格要求用户显式配置。
      const mockSettings = { ...this.settings, jstShopId: this.settings.jstShopId || '1' };
      this.engine = new SyncEngine({
        store: this.store,
        settings: mockSettings,
        clients: { mall: this.mockMall, jst: this.mockJst, mode: 'mock' },
        logger: this.logger,
      });
      return;
    }

    const decryptOrEmpty = (cipherText) => {
      if (!cipherText) return '';
      try {
        return this.cipher.decrypt(cipherText);
      } catch {
        return '';
      }
    };

    const appId = decryptOrEmpty(this.secrets.mallAppId);
    const mallAppSecret = decryptOrEmpty(this.secrets.mallAppSecret);
    const appKey = decryptOrEmpty(this.secrets.jstAppKey);
    const appSecret = decryptOrEmpty(this.secrets.jstAppSecret);
    const accessToken = decryptOrEmpty(this.secrets.jstAccessToken);
    const refreshToken = decryptOrEmpty(this.secrets.jstRefreshToken);

    this.realMall = appId && mallAppSecret ? new WshotoClient({ appId, appSecret: mallAppSecret }) : null;
    this.realJst =
      // 只要 App Key + App Secret 就能创建客户端：accessToken 为空时引擎会自动调
      // getInitToken 获取（官方 docId=23 的 code 是自定义六位串，不需要用户填）。
      // 库里已有加密 token 则继续复用，不丢。
      appKey && appSecret
        ? new JushuitanClient({
            appKey,
            appSecret,
            accessToken: accessToken || undefined,
            refreshToken: refreshToken || undefined,
            tokenObtainedAt: this.jstTokenObtainedAt,
          })
        : null;
    const persistRenewedToken = async (renewed) => {
      this.secrets.jstAccessToken = this.cipher.encrypt(renewed.accessToken);
      this.secrets.jstRefreshToken = this.cipher.encrypt(renewed.refreshToken);
      this.jstTokenObtainedAt = renewed.obtainedAt;
      this.saveSettings({});
    };
    this.engine = new SyncEngine({
      store: this.store,
      settings: this.settings,
      clients: { mall: this.realMall, jst: this.realJst, mode: 'real' },
      onTokenRenewed: persistRenewedToken,
      logger: this.logger,
    });
  }

  publicSettings() {
    const configured = (v) => Boolean(v);
    return {
      mode: this.settings.mode,
      running: this.settings.running,
      intervalMinutes: this.settings.intervalMinutes,
      backfillMinutes: this.settings.backfillMinutes,
      jstShopId: this.settings.jstShopId,
      expressMapping: this.settings.expressMapping,
      skuMapping: this.settings.skuMapping,
      allowPassThroughExpress: this.settings.allowPassThroughExpress,
      credentials: {
        mallAppId: configured(this.secrets.mallAppId) ? MASK : '',
        mallAppSecret: configured(this.secrets.mallAppSecret) ? MASK : '',
        jstAppKey: configured(this.secrets.jstAppKey) ? MASK : '',
        jstAppSecret: configured(this.secrets.jstAppSecret) ? MASK : '',
        jstAccessToken: configured(this.secrets.jstAccessToken) ? MASK : '',
        jstRefreshToken: configured(this.secrets.jstRefreshToken) ? MASK : '',
      },
      jstToken: this.jstTokenStatus(),
    };
  }

  /** 聚水潭令牌到期状态：只输出剩余时间与原因，不含任何明文令牌。 */
  jstTokenStatus() {
    if (!this.realJst) {
      return { level: 'missing', message: this.settings.mode === 'mock' ? '模拟模式无需真实令牌' : '未配置聚水潭 access_token' };
    }
    const status = this.realJst.tokenStatus();
    return {
      level: status.level,
      reason: status.reason,
      message: status.message,
      expiresIn: status.expiresIn,
      obtainedAt: this.jstTokenObtainedAt || null,
      canRefresh: status.level === 'expiring' || status.level === 'ok',
    };
  }

  saveSettings(patch) {
    this.settings = { ...this.settings, ...patch };
    this.store.saveSettings({
      mode: this.settings.mode,
      running: this.settings.running,
      intervalMinutes: this.settings.intervalMinutes,
      backfillMinutes: this.settings.backfillMinutes,
      jstShopId: this.settings.jstShopId,
      expressMapping: this.settings.expressMapping,
      skuMapping: this.settings.skuMapping,
      allowPassThroughExpress: this.settings.allowPassThroughExpress,
      mall: {
        appId: this.secrets.mallAppId,
        appSecret: this.secrets.mallAppSecret,
      },
      jst: {
        appKey: this.secrets.jstAppKey,
        appSecret: this.secrets.jstAppSecret,
        accessToken: this.secrets.jstAccessToken,
        refreshToken: this.secrets.jstRefreshToken,
      },
      jstTokenObtainedAt: this.jstTokenObtainedAt,
    });
    this.rebuildClients();
    this.reschedule();
  }

  start() {
    const port = this.port;
    this.server = http.createServer((req, res) => this.handle(req, res));
    this.server.listen(port, this.host, () => {
      const shown = this.host === '0.0.0.0' ? '0.0.0.0（全部网卡）' : this.host;
      console.log(`订单同步服务已启动: http://${this.host}:${port}（监听 ${shown}）`);
      this.printIpGuide();
      if (this.host === '0.0.0.0') {
        console.log('  提示：已监听全部网卡，请确认已配置防火墙与反向代理/HTTPS。');
      }
      if (this.cookieSecure) {
        console.log('  提示：Cookie 已带 Secure，只能通过 HTTPS 下发；本机 HTTP 访问会登录不上。');
      }
      if (this.passwordGenerated) {
        console.log(`首次启动，本次管理员口令: ${this.adminPassword}`);
        const file = path.join(this.dataDir, 'INITIAL_PASSWORD.txt');
        if (fs.existsSync(file)) console.log(`  口令也已写入: ${file}（权限 0600，登录后可自行删除）`);
        console.log('  （设置环境变量 SYNC_ADMIN_PASSWORD 可固定口令）');
      }
    });
    this.reschedule();
    return this.server;
  }

  /**
   * 打印聚水潭 IP 白名单引导。
   * 聚水潭开放平台校验调用方出口 IP，本地部署的用户需要知道往白名单里填什么。
   * 模拟模式不发起任何外部请求，所以只给出手动查询命令；真实模式自动探测并打印。
   */
  printIpGuide() {
    if (this.quietIpGuide) return;
    const local = localIpv4Addresses();
    console.log('');
    console.log('聚水潭开放平台需要配置 IP 白名单，否则真实接口会被拒绝。');
    if (local.length) {
      console.log(`  本机局域网 IP：${local.join('、')}`);
    }
    if (this.settings.mode === 'real') {
      // 探测是异步的，让口令等同步日志先打完，结果追加在最后
      setImmediate(() => {
        this.probeIp()
          .then((found) => {
            if (found) {
              this.publicIp = found.ip;
              console.log(`  公网出口 IP：${found.ip}   ← 把这个填进聚水潭白名单`);
            } else {
              console.log('  公网出口 IP：自动探测失败，请手动执行 curl -s https://api.ipify.org');
            }
            console.log('  注意：家庭宽带与部分公司网络的出口 IP 会变，变了要同步更新白名单。');
          })
          .catch(() => {
            console.log('  公网出口 IP：自动探测失败，请手动执行 curl -s https://api.ipify.org');
          });
      });
    } else {
      console.log('  公网出口 IP：模拟模式不探测。切到真实模式后启动时会自动显示，');
      console.log('                或手动执行 curl -s https://api.ipify.org');
    }
    console.log('');
  }

  /**
   * 首次启动引导：把随机生成的管理员口令写入 data/INITIAL_PASSWORD.txt（0600）。
   *
   * 规则：
   * - 仅在「未设 SYNC_ADMIN_PASSWORD」且「口令文件不存在」时写，绝不覆盖已有文件。
   *   已有 data 目录但文件被删的情况不重新生成，避免覆盖用户已保存的口令导致登录不上。
   * - 登录成功后不自动删除（用户可能还没记下来），README 说明可自行清理。
   */
  writeInitialPasswordFile() {
    const file = path.join(this.dataDir, 'INITIAL_PASSWORD.txt');
    if (fs.existsSync(file)) return null;
    try {
      fs.writeFileSync(
        file,
        [
          '这是本工具首次启动时自动生成的管理员口令。',
          '请登录后自行删除本文件，或改用环境变量 SYNC_ADMIN_PASSWORD 固定口令。',
          '',
          `口令: ${this.adminPassword}`,
          '',
        ].join('\n'),
        { mode: 0o600 },
      );
      // 显式再设一次权限：writeFileSync 的 mode 在文件已存在时不会生效
      fs.chmodSync(file, 0o600);
      return file;
    } catch {
      return null;
    }
  }

  /** 数据目录是否可写：实际写一个临时探针文件再删除，而不是只看权限位。 */
  isDataDirWritable() {
    const probe = path.join(this.dataDir, `.probe-${process.pid}-${Date.now()}`);
    try {
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
      return true;
    } catch {
      return false;
    }
  }

  /** 解密存库口令；密钥不匹配或密文损坏时返回 null（由调用方重新生成，不抛错）。 */
  safeDecrypt(payload) {
    try {
      const plain = this.cipher.decrypt(payload);
      return plain ? String(plain) : null;
    } catch {
      return null;
    }
  }

  /** 把新获取/续期的聚水潭令牌加密落库，并同步到内存中的客户端。 */
  applyJstToken(token) {
    this.secrets.jstAccessToken = this.cipher.encrypt(token.accessToken);
    this.secrets.jstRefreshToken = this.cipher.encrypt(token.refreshToken);
    this.jstTokenObtainedAt = token.obtainedAt;
    if (this.realJst) {
      this.realJst.accessToken = token.accessToken;
      this.realJst.refreshTokenValue = token.refreshToken;
      this.realJst.tokenObtainedAt = token.obtainedAt;
    }
    this.saveSettings({});
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.server) this.server.close();
    this.store.close();
  }

  /**
   * 调度：每 20 秒检查一次 nextRunAt 是否到期。
   * 这样 setInterval 只负责「唤醒」，真正的执行频率由数据库里的 nextRunAt 决定，
   * 支持任意 N 分钟间隔，且进程重启后从数据库恢复。
   */
  reschedule() {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), 20_000);
    this.timer.unref?.();
  }

  async tick() {
    if (!this.settings.running) return;
    if (!this.engine) return;
    // 与引擎使用同一套按模式隔离的键，避免 mock/real 游标互相覆盖
    const next = Number(this.store.getState(this.engine.stateKeys.nextRunAt, 0));
    const now = Math.floor(Date.now() / 1000);
    if (next && now < next) return;
    try {
      await this.engine.runOnce({ trigger: 'timer' });
    } catch (error) {
      this.logger.error(`[timer] ${error.message}`);
    }
  }

  // ---------- 认证 ----------

  parseCookies(req) {
    const header = req.headers.cookie || '';
    const out = {};
    for (const part of header.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
    return out;
  }

  authenticate(req) {
    const cookies = this.parseCookies(req);
    const sid = cookies.sync_session;
    if (!sid) return false;
    const session = this.sessions.get(sid);
    if (!session) return false;
    if (session.expiresAt < Date.now()) {
      this.sessions.delete(sid);
      return false;
    }
    return true;
  }

  // ---------- 路由 ----------

  async handle(req, res) {
    const parsed = new URL(req.url, 'http://localhost');
    const pathname = parsed.pathname;

    if (req.method === 'GET' && pathname === '/api/health') {
      // 只读探活信息：供启动脚本/同事自查。绝不返回口令、密钥、token、密文。
      return sendJson(res, 200, {
        ok: true,
        status: 'ok',
        mode: this.settings.mode,
        running: this.settings.running === true,
        nodeVersion: process.version,
        dataDirWritable: this.isDataDirWritable(),
        uptimeSeconds: Math.round(process.uptime()),
        // 聚水潭白名单引导用的网络信息，均为本机只读信息，不含凭证
        network: {
          localIpv4: localIpv4Addresses(),
          publicIp: this.publicIp || null,
        },
      });
    }

    if (!pathname.startsWith('/api/')) {
      return serveStatic(req, res, pathname);
    }

    try {
      if (req.method === 'POST' && pathname === '/api/auth/login') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const given = String(body.password || '');
        if (given !== this.adminPassword) {
          await new Promise((r) => setTimeout(r, 400)); // 轻微限速，降低爆破速率
          return sendJson(res, 401, { error: '口令错误' });
        }
        const sid = crypto.randomBytes(24).toString('base64url');
        this.sessions.set(sid, { expiresAt: Date.now() + 12 * 3600_000 });
        res.setHeader(
          'Set-Cookie',
          `sync_session=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${this.cookieSecure ? '; Secure' : ''}`,
        );
        return sendJson(res, 200, { ok: true });
      }

      if (!this.authenticate(req)) {
        return sendJson(res, 401, { error: '未登录', reason: 'NEED_PASSWORD' });
      }

      if (req.method === 'POST' && pathname === '/api/auth/logout') {
        const sid = this.parseCookies(req).sync_session;
        if (sid) this.sessions.delete(sid);
        res.setHeader(
          'Set-Cookie',
          `sync_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${this.cookieSecure ? '; Secure' : ''}`,
        );
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'GET' && pathname === '/api/me') {
        return sendJson(res, 200, { ok: true, uid: 'local-admin', via: 'password' });
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        const keys = this.engine ? this.engine.stateKeys : null;
        const cursorKey = this.engine ? this.engine.cursorKey : 'mallCursor:mock';
        return sendJson(res, 200, {
          settings: this.publicSettings(),
          state: {
            running: this.settings.running,
            mode: this.settings.mode,
            lastRunAt: keys ? this.store.getState(keys.lastRunAt, null) : null,
            nextRunAt: this.settings.running && keys ? this.store.getState(keys.nextRunAt, null) : null,
            mallCursor: this.store.getState(cursorKey, 0),
          },
          counts: {
            uploaded: this.store.countByActionStatus('upload', 'success'),
            delivered: this.store.countByActionStatus('shipback', 'success'),
            failed: this.store.countByActionStatus('upload', 'failed')
              + this.store.countByActionStatus('shipback', 'failed'),
            pending: this.store.listOrderLinksByStatus(['pending_action'], { limit: 5000 }).length,
          },
        });
      }

      if (req.method === 'POST' && pathname === '/api/settings') {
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
        ]) {
          if (key in body) patch[key] = body[key];
        }
        if (patch.mode && !['mock', 'real'].includes(patch.mode)) {
          return sendJson(res, 400, { error: 'mode 只能是 mock 或 real' });
        }
        if (patch.intervalMinutes !== undefined) {
          const n = Number(patch.intervalMinutes);
          if (!Number.isFinite(n) || n < 1 || n > 1440) {
            return sendJson(res, 400, { error: 'intervalMinutes 取值范围 1-1440' });
          }
          patch.intervalMinutes = n;
        }
        if (patch.backfillMinutes !== undefined) {
          const n = Number(patch.backfillMinutes);
          if (!Number.isFinite(n) || n < 0 || n > 43200) {
            return sendJson(res, 400, { error: 'backfillMinutes 取值范围 0-43200' });
          }
          patch.backfillMinutes = n;
        }

        // 物流映射：传空对象表示「清空」，传 undefined 表示保持不变
        if (body.expressMapping !== undefined) patch.expressMapping = body.expressMapping;
        if (body.skuMapping !== undefined) patch.skuMapping = body.skuMapping;

        // 凭证：只有显式传入非空且非掩码时才更新；空值表示「保持不变」
        const creds = body.credentials || {};
        const applyCred = (field, key) => {
          const value = creds[field];
          if (typeof value === 'string' && value && value !== MASK) {
            this.secrets[key] = this.cipher.encrypt(value);
          }
        };
        applyCred('mallAppId', 'mallAppId');
        applyCred('mallAppSecret', 'mallAppSecret');
        applyCred('jstAppKey', 'jstAppKey');
        applyCred('jstAppSecret', 'jstAppSecret');
        // 令牌不再由用户填写：官方 docId=23 的 getInitToken 的 code 是调用方
        // 自定义的六位字符串，程序可自动获取。这里显式忽略传入的 token 字段，
        // 避免把用户误填的值覆盖掉程序已获取的令牌。
        // 库里已有加密 token 时继续复用（见 rebuildClients），不丢。

        this.saveSettings(patch);
        return sendJson(res, 200, { ok: true, settings: this.publicSettings() });
      }

      /**
       * 主动获取/续期聚水潭令牌。
       *
       * - 无令牌或已过期：调 getInitToken 重新获取（code 为自定义六位串，无需人工授权）
       * - 有令牌且满 15 天：调 refreshToken 续期
       * - 有令牌但未满 15 天：平台拒绝刷新，直接返回当前状态
       */
      if (req.method === 'POST' && pathname === '/api/token/refresh') {
        if (this.settings.mode !== 'real') {
          return sendJson(res, 400, { error: '仅真实模式可连接聚水潭' });
        }
        if (!this.realJst) {
          return sendJson(res, 400, { error: '请先填写聚水潭 App Key 与 App Secret 并保存' });
        }
        const status = this.realJst.tokenStatus();
        const needInit = !this.realJst.accessToken || status.level === 'missing' || status.level === 'expired';
        if (needInit) {
          try {
            const token = await this.realJst.initToken();
            this.applyJstToken(token);
            return sendJson(res, 200, { ok: true, action: 'acquired', token: this.jstTokenStatus() });
          } catch (error) {
            return sendJson(res, 502, {
              error: `获取聚水潭令牌失败：${error.message}。请检查 App Key / App Secret 是否正确，以及本机出口 IP 是否已加入聚水潭 IP 白名单。`,
              token: this.jstTokenStatus(),
            });
          }
        }
        if (status.level === 'fresh') {
          return sendJson(res, 200, { ok: true, action: 'not-needed', token: this.jstTokenStatus() });
        }
        try {
          const renewed = await this.realJst.refreshToken();
          this.applyJstToken(renewed);
          return sendJson(res, 200, { ok: true, action: 'refreshed', token: this.jstTokenStatus() });
        } catch (error) {
          return sendJson(res, 502, { error: `续期聚水潭令牌失败：${error.message}`, token: this.jstTokenStatus() });
        }
      }

      if (req.method === 'POST' && pathname === '/api/control') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const action = String(body.action || '');
        if (action === 'start') {
          if (this.settings.mode === 'real' && (!this.realMall || !this.realJst)) {
            return sendJson(res, 400, { error: '真实模式缺少两端凭证，无法启动' });
          }
          this.saveSettings({ running: true });
          const keys = this.engine.stateKeys;
          this.store.saveState({ [keys.running]: true, [keys.nextRunAt]: Math.floor(Date.now() / 1000) });
          return sendJson(res, 200, { ok: true, running: true });
        }
        if (action === 'pause') {
          this.saveSettings({ running: false });
          const keys = this.engine.stateKeys;
          this.store.saveState({ [keys.running]: false, [keys.nextRunAt]: null });
          return sendJson(res, 200, { ok: true, running: false });
        }
        if (action === 'run') {
          if (!this.engine) return sendJson(res, 400, { error: '客户端未就绪' });
          if (this.settings.mode === 'real' && (!this.realMall || !this.realJst)) {
            return sendJson(res, 400, { error: '真实模式缺少两端凭证，无法执行' });
          }
          const result = await this.engine.runOnce({ trigger: 'manual', force: true });
          return sendJson(res, 200, { ok: true, result });
        }
        return sendJson(res, 400, { error: '未知操作' });
      }

      if (req.method === 'POST' && pathname === '/api/network/probe') {
        if (this.settings.mode !== 'real') {
          return sendJson(res, 400, { error: '模拟模式不发起外部请求，无需探测公网 IP' });
        }
        const found = await this.probeIp();
        if (found) this.publicIp = found.ip;
        return sendJson(res, 200, {
          ok: true,
          network: { localIpv4: localIpv4Addresses(), publicIp: found ? found.ip : null },
        });
      }

    if (req.method === 'GET' && pathname === '/api/runs') {
        return sendJson(res, 200, { runs: this.store.listRuns({ limit: 50 }) });
      }

      if (req.method === 'GET' && pathname === '/api/logs') {
        const limit = Math.min(Number(parsed.searchParams.get('limit') || 300), 1000);
        const runId = parsed.searchParams.get('runId') || undefined;
        return sendJson(res, 200, { logs: this.store.listLogs({ limit, runId }) });
      }

      if (req.method === 'GET' && pathname === '/api/orders') {
        return sendJson(res, 200, { orders: this.store.listOrderLinks({ limit: 500 }) });
      }

      if (req.method === 'GET' && pathname === '/api/aftersales') {
        const syncStatus = parsed.searchParams.get('syncStatus') || undefined;
        return sendJson(res, 200, {
          afterSales: this.store.listAfterSaleLinks({ limit: 500, syncStatus }),
        });
      }

      if (req.method === 'POST' && pathname === '/api/check') {
        const body = JSON.parse((await readBody(req)) || '{}');
        return sendJson(res, 200, await this.checkConnectivity(String(body.target || 'all')));
      }

      // 模拟数据注入（仅 mock 模式可用，真实模式直接拒绝）
      if (req.method === 'POST' && pathname === '/api/mock/seed') {
        if (this.settings.mode !== 'mock') {
          return sendJson(res, 403, { error: '仅模拟模式允许注入测试数据' });
        }
        const body = JSON.parse((await readBody(req)) || '{}');
        const orders = [];
        const count = Math.min(Math.max(Number(body.count || 3), 1), 20);
        for (let i = 0; i < count; i += 1) {
          orders.push(
            makePaidOrder({
              orderCode: `MOCK${Date.now()}${String(i).padStart(3, '0')}`,
              unitYuan: 39 + i,
              qty: 1,
              freightYuan: 8,
            }),
          );
        }
        this.mockMall.seed(orders);
        return sendJson(res, 200, { ok: true, seeded: orders.map((o) => o.order_code) });
      }

      if (req.method === 'POST' && pathname === '/api/mock/ship') {
        if (this.settings.mode !== 'mock') {
          return sendJson(res, 403, { error: '仅模拟模式允许操作模拟发货' });
        }
        const body = JSON.parse((await readBody(req)) || '{}');
        const soId = String(body.soId || '');
        // 未显式传 items 时，按商城订单明细构造整单发货，和真实 ERP 的回传结构一致。
        // 留空会让引擎以 JST_ITEMS_MISSING 拦截，那是给「明细缺失」场景准备的保护。
        const mockOrder = soId ? this.mockMall.orders.get(soId) : null;
        const derivedItems = mockOrder
          ? (mockOrder.detail_list || []).map((item) => ({
              outer_oi_id: String(item.order_detail_id),
              sku_id: String(item.sku_no || item.sku_id || ''),
              qty: Number(item.goods_num || 1),
            }))
          : [];
        const rows = body.rows || [
          {
            so_id: soId,
            shop_id: Number(this.settings.jstShopId || 1),
            send_date: '2026-12-15 12:00:00',
            lc_id: body.lcId || 'SF',
            logistics_company: body.company || '顺丰速运',
            l_id: body.lId || 'SF1234567890123',
            items: body.items || derivedItems,
          },
        ];
        this.mockJst.markShipped(soId, rows);
        return sendJson(res, 200, { ok: true });
      }

      // 模拟售后单注入（仅 mock 模式）：在指定订单上创建一张售后单
      if (req.method === 'POST' && pathname === '/api/mock/aftersale') {
        if (this.settings.mode !== 'mock') {
          return sendJson(res, 403, { error: '仅模拟模式允许注入模拟售后' });
        }
        const body = JSON.parse((await readBody(req) || '{}'));
        const orderCode = String(body.orderCode || '');
        const order = orderCode ? this.mockMall.orders.get(orderCode) : null;
        if (!order) return sendJson(res, 400, { error: '模拟订单不存在' });
        const item = (order.detail_list || [])[0] || {};
        const record = makeAfterSale({
          afterSaleSn: `AS${Date.now()}`,
          orderCode,
          skuId: String(item.sku_no || item.sku_id || 'SKU001'),
          orderDetailId: String(item.order_detail_id || ''),
          goodsNum: Number(item.goods_num || 1),
          refundPrice: Math.round(Number(body.refundYuan || item.pay_price || 0) * 100),
          payPrice: Math.round(Number(order.pay_price || 0) * 100),
          freightPrice: Math.round(Number(order.freight_price || 0) * 100),
          returnType: Number(body.returnType || 1),
          refundStatus: Number(body.refundStatus || 1),
        });
        this.mockMall.seedAfterSale([record]);
        return sendJson(res, 200, { ok: true, afterSaleSn: record.after_sale_sn });
      }

      // 模拟 ERP 侧售后状态推进（仅 mock 模式）：让下一轮 queryRefunds 返回该结果
      if (req.method === 'POST' && pathname === '/api/mock/aftersale-status') {
        if (this.settings.mode !== 'mock') {
          return sendJson(res, 403, { error: '仅模拟模式允许操作模拟售后状态' });
        }
        const body = JSON.parse((await readBody(req)) || '{}');
        const outerAsId = String(body.afterSaleSn || '');
        const link = this.store.getAfterSaleLink(outerAsId);
        if (!link) return sendJson(res, 400, { error: '售后单不存在，请先执行一轮同步' });
        this.mockJst.seedRefund({
          as_id: link.jst_as_id ? Number(link.jst_as_id) : undefined,
          outer_as_id: outerAsId,
          so_id: link.order_code,
          status: String(body.status || 'Confirmed'),
          shop_status: String(body.shopStatus || 'SUCCESS'),
          refund: Number(body.refundYuan ?? Number(link.refund_price || 0) / 100),
          l_id: body.lId || null,
          logistics_company: body.logisticsCompany || null,
        });
        return sendJson(res, 200, { ok: true });
      }

      return sendJson(res, 404, { error: '接口不存在' });
    } catch (error) {
      this.logger.error(`[api] ${req.method} ${pathname}: ${error.message}`);
      return sendJson(res, 500, { error: '服务内部错误' });
    }
  }

  async checkConnectivity(target) {
    const result = { mode: this.settings.mode, checkedAt: new Date().toISOString(), targets: {} };

    if (this.settings.mode === 'mock') {
      result.targets.mall = { ok: true, message: '模拟模式：无需真实凭证' };
      result.targets.jst = { ok: true, message: '模拟模式：无需真实凭证' };
      return result;
    }

    if (target === 'all' || target === 'mall') {
      if (!this.realMall) {
        result.targets.mall = { ok: false, message: '缺少企微管家 appId / appSecret' };
      } else {
        try {
          const token = await this.realMall.getAccessToken({ force: true });
          result.targets.mall = { ok: true, message: `access_token 获取成功（${String(token).length} 字节）` };
        } catch (error) {
          result.targets.mall = { ok: false, message: error.message };
        }
      }
    }

    if (target === 'all' || target === 'jst') {
      if (!this.realJst) {
        result.targets.jst = { ok: false, message: '缺少聚水潭 appKey / appSecret / accessToken' };
      } else {
        try {
          const res = await this.realJst.queryLogistics({
            shopId: this.settings.jstShopId || undefined,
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
}

if (require.main === module) {
  const app = new App({ dataDir: process.env.SYNC_DATA_DIR || undefined, mode: process.env.SYNC_MODE || 'mock' });
  app.start();
  const shutdown = () => {
    app.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { App };
