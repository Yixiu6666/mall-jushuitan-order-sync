/**
 * CloudBase 部署 smoke test。
 *
 * 目的：在不真实安装 @cloudbase/node-sdk、不联网、不碰任何云端资源的前提下，
 * 验证两个云函数的模块可加载、路径自包含、鉴权与到期判断正确、
 * 并用内存版数据库 stub 跑通 timer → engine → store 的完整持久化链路。
 *
 * 运行：node test/deploy-smoke.js
 */

const assert = require('assert');
const http = require('http');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const TIMER_DIR = path.join(ROOT, 'deploy', 'cloudbase', 'functions', 'sync-timer');
const WEB_DIR = path.join(ROOT, 'deploy', 'cloudbase', 'functions', 'sync-web');

const results = [];
let timerMemory = null;

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error: error.message });
    console.log(`  ✗ ${name}\n      ${error.message}`);
  }
}

/**
 * 内存版云数据库，实现 CloudBaseStore 用到的全部 SDK 形态。
 * runTransaction 用互斥锁串行化，模拟事务的读-判-写原子性。
 */
function createMemoryDb() {
  const collections = new Map();
  let txChain = Promise.resolve();

  function col(name) {
    if (!collections.has(name)) collections.set(name, new Map());
    return collections.get(name);
  }

  function makeCollection(map, { transactional = false } = {}) {
    let filter = null;
    let orderField = null;
    let orderDir = 'asc';
    let limitN = Infinity;

    function matches(doc) {
      if (!filter) return true;
      return Object.entries(filter).every(([key, expected]) => {
        if (expected && expected.__op === 'in') return expected.values.includes(doc[key]);
        return doc[key] === expected;
      });
    }

    function readAll() {
      let docs = Array.from(map.values()).filter(matches);
      if (orderField) {
        docs.sort((a, b) => {
          const av = a[orderField] ?? 0;
          const bv = b[orderField] ?? 0;
          const cmp = av < bv ? -1 : av > bv ? 1 : 0;
          return orderDir === 'desc' ? -cmp : cmp;
        });
      }
      return docs.slice(0, limitN);
    }

    const api = {
      doc(id) {
        return {
          async get() {
            const doc = map.get(String(id));
            return { data: doc ? [doc] : [] };
          },
          async set(data) {
            map.set(String(id), { ...data });
            return { updated: 1 };
          },
          async update(patch) {
            const current = map.get(String(id));
            if (current) map.set(String(id), { ...current, ...patch });
            return { updated: current ? 1 : 0 };
          },
        };
      },
      where(cond) {
        filter = cond;
        return api;
      },
      orderBy(field, dir) {
        orderField = field;
        orderDir = dir || 'asc';
        return api;
      },
      limit(n) {
        limitN = n;
        return api;
      },
      async get() {
        return { data: readAll() };
      },
      async count() {
        return { total: readAll().length };
      },
      async add({ data }) {
        const id = `auto_${map.size + 1}_${Date.now()}`;
        map.set(id, { ...data });
        return { id };
      },
      async remove() {
        for (const doc of readAll()) map.delete(doc._id ?? doc.id);
        return { deleted: 1 };
      },
    };
    return api;
  }

  const db = {
    command: {
      in: (values) => ({ __op: 'in', values }),
    },
    collection(name) {
      return makeCollection(col(name));
    },
    async createCollection(name) {
      if (!collections.has(name)) collections.set(name, new Map());
    },
    runTransaction(callback) {
      const run = txChain.then(async () => {
        const tx = {
          collection(name) {
            return makeCollection(col(name), { transactional: true });
          },
        };
        return callback(tx);
      });
      txChain = run.catch(() => {});
      return run;
    },
  };
  return { db, collections };
}

let stubState = null;

function installSdkStub() {
  if (stubState) return stubState;
  const originalLoad = Module._load;
  const instances = [];
  const loaded = [];
  Module._load = function load(request, parent, isMain) {
    if (request === '@cloudbase/node-sdk') {
      loaded.push(parent?.filename || 'unknown');
      return {
        SYMBOL_CURRENT_ENV: Symbol('current-env'),
        init(config) {
          if (config && config.accessKey && String(config.accessKey).includes('REJECT')) {
            throw new Error('stub: invalid accessKey');
          }
          const created = createMemoryDb();
          instances.push(created);
          return { database: () => created.db, __config: config };
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  stubState = {
    instances,
    loaded,
    restore() {
      Module._load = originalLoad;
      stubState = null;
    },
  };
  return stubState;
}

function b64Context(uid) {
  return Buffer.from(JSON.stringify({ uid })).toString('base64');
}

async function requestJson(server, { method = 'GET', pathname, headers = {}, body }) {
  const address = server.address();
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        method,
        hostname: '127.0.0.1',
        port: address.port,
        path: pathname,
        headers: {
          ...headers,
          ...(payload
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* 非 JSON 响应 */
          }
          resolve({ status: res.statusCode, json, text });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

(async () => {
  console.log('CloudBase 部署 smoke test\n');

  const stub = installSdkStub();

  // 先清掉可能影响判定的环境变量，再按需注入
  const savedEnv = {
    SYNC_MASTER_KEY: process.env.SYNC_MASTER_KEY,
    CLOUDBASE_APIKEY: process.env.CLOUDBASE_APIKEY,
    SYNC_DEV_TOKEN: process.env.SYNC_DEV_TOKEN,
    TENCENTCLOUD_SECRETID: process.env.TENCENTCLOUD_SECRETID,
    TENCENTCLOUD_SECRETKEY: process.env.TENCENTCLOUD_SECRETKEY,
  };
  delete process.env.SYNC_MASTER_KEY;
  delete process.env.CLOUDBASE_APIKEY;
  delete process.env.SYNC_DEV_TOKEN;
  delete process.env.TENCENTCLOUD_SECRETID;
  delete process.env.TENCENTCLOUD_SECRETKEY;

  try {
    await test('函数目录自包含：timer 与 web 均可 require，无越界依赖', () => {
      delete require.cache[require.resolve(path.join(TIMER_DIR, 'app.js'))];
      delete require.cache[require.resolve(path.join(WEB_DIR, 'app.js'))];
      const timer = require(path.join(TIMER_DIR, 'app.js'));
      assert.strictEqual(typeof timer.main, 'function');
      const web = require(path.join(WEB_DIR, 'app.js'));
      assert.strictEqual(typeof web.handleApi, 'function');
      assert.ok(web.server, 'web 应导出 server 供 smoke test 使用');
      web.server.close();
    });

    await test('缺 SYNC_MASTER_KEY 时 cipherForCloud 抛明确错误', () => {
      const { cipherForCloud } = require(path.join(TIMER_DIR, '_shared', 'runtime'));
      assert.throws(() => cipherForCloud(), /SYNC_MASTER_KEY/);
    });

    await test('缺 SDK 凭证时 web 初始化抛明确错误（HTTP 云函数不自动注入）', () => {
      const { createRuntime } = require(path.join(WEB_DIR, '_shared', 'runtime'));
      assert.throws(() => createRuntime({ kind: 'web' }), /CLOUDBASE_APIKEY|SECRETID/);
    });

    await test('isDue：nextRunAt=0/null 视为到期；未到期跳过；到期执行', () => {
      const { isDue } = require(path.join(TIMER_DIR, '_shared', 'runtime'));
      assert.strictEqual(isDue(0, 1000), true, '0 应视为到期');
      assert.strictEqual(isDue(null, 1000), true, 'null 应视为到期');
      assert.strictEqual(isDue(undefined, 1000), true, 'undefined 应视为到期');
      assert.strictEqual(isDue(2000, 1000), false, '未到期应跳过');
      assert.strictEqual(isDue(1000, 1000), true, '恰好到期应执行');
      assert.strictEqual(isDue(999, 1000), true, '刚过期应执行');
    });

    // ---------- 带凭证环境：跑完整 timer → engine → store 链路 ----------
    process.env.SYNC_MASTER_KEY = 'smoke-test-master-key-not-for-production';
    process.env.CLOUDBASE_APIKEY = 'smoke-test-apikey';

    const timerApp = require(path.join(TIMER_DIR, 'app.js'));

    await test('timer.main：默认暂停时跳过（真实同步默认关闭）', async () => {
      const before = stub.instances.length;
      const result = await timerApp.main({ Type: 'Timer', TriggerName: 'everyMinute' });
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.skipped, true);
      assert.strictEqual(result.reason, 'paused');
      // 暂停时仍需读 settings 才能知道已暂停，但绝不执行引擎、不写运行记录
      const memory = stub.instances[stub.instances.length - 1];
      const runs = memory.collections.get('sync_runs');
      assert.ok(!runs || runs.size === 0, '暂停时不应产生运行记录');
      assert.ok(Number.isInteger(before), '基线可比较');
    });

    // 直接写入运行状态，模拟用户在界面点击「启动」
    await test('timer.main：启动后首轮执行并持久化 nextRunAt 到云数据库', async () => {
      // timer 模块已缓存，其 runtime 已绑定首个内存库；直接在该库写入 running=true
      const memory = stub.instances[0];
      timerMemory = memory;
      const bootSettings = memory.collections.get('sync_settings');
      bootSettings.set('singleton', { _id: 'singleton', running: true, mode: 'mock', intervalMinutes: 5 });

      const result = await timerApp.main({ Type: 'Timer', TriggerName: 'everyMinute' });
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.skipped, undefined, 'running=true 时首轮不应跳过');
      const stateMap = memory.collections.get('sync_state');
      assert.ok(stateMap, 'sync_state 集合应存在');
      const stateDoc = stateMap.get('singleton');
      assert.ok(stateDoc, 'state 单例文档应存在');
      assert.ok(Number(stateDoc['nextRunAt:mock']) > 0, 'nextRunAt 应已持久化');
      const settingsMap = memory.collections.get('sync_settings');
      assert.strictEqual(settingsMap.get('singleton').running, true);
    });

    await test('timer.main：未到期时跳过且不产生新运行记录', async () => {
      const memory = timerMemory;
      const before = memory.collections.get('sync_runs')?.size || 0;
      const result = await timerApp.main({ Type: 'Timer', TriggerName: 'everyMinute' });
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.skipped, true);
      assert.strictEqual(result.reason, 'not-due');
      const after = memory.collections.get('sync_runs')?.size || 0;
      assert.strictEqual(after, before, '未到期不应新增运行记录');
    });

    await test('timer.main：售后链路写入 sync_after_sale_links（云端复用同一引擎）', async () => {
      const memory = timerMemory;
      const { MockMall, MockJushuitan, makePaidOrder, makeAfterSale } = require(path.join(TIMER_DIR, 'src', 'mock'));
      // 引擎通过 runtime.buildClients 取客户端；这里直接构造引擎实例验证云端 store + 售后段
      const { CloudBaseStore } = require(path.join(TIMER_DIR, '_shared', 'store'));
      const { SyncEngine } = require(path.join(TIMER_DIR, 'src', 'engine'));
      const store = new CloudBaseStore(memory.db);
      await store.ensureCollections();
      const mall = new MockMall({});
      const jst = new MockJushuitan({});
      mall.seed([makePaidOrder({ orderCode: 'CLOUD-AS-1' })]);
      const item = mall.orders.get('CLOUD-AS-1').detail_list[0];
      mall.seedAfterSale([
        makeAfterSale({
          afterSaleSn: 'CLOUDAS1',
          orderCode: 'CLOUD-AS-1',
          skuId: item.sku_id,
          orderDetailId: item.order_detail_id,
          refundStatus: 1,
          returnType: 1,
        }),
      ]);
      const engine = new SyncEngine({
        store,
        settings: { jstShopId: '100', intervalMinutes: 5, backfillMinutes: 60, expressMapping: {}, skuMapping: {} },
        clients: { mall, jst, mode: 'mock' },
        logger: { info() {}, warn() {}, error() {} },
      });
      const first = await engine.runOnce({ trigger: 'manual', force: true });
      assert.ok(['success', 'partial'].includes(first.status), JSON.stringify(first));
      const col = memory.collections.get('sync_after_sale_links');
      assert.ok(col, 'sync_after_sale_links 集合应存在');
      const doc = col.get('CLOUDAS1');
      assert.ok(doc, '售后单应以 after_sale_sn 为文档 id 落库');
      assert.strictEqual(doc.sync_status, 'uploaded');
      assert.strictEqual(doc.order_code, 'CLOUD-AS-1');
      assert.ok(doc.payload_hash, '应记录 payload_hash');
      // 幂等：再跑一轮不重复上传
      const uploadedBefore = jst.afterSales.size;
      await engine.runOnce({ trigger: 'manual', force: true });
      assert.strictEqual(jst.afterSales.size, uploadedBefore, '云端重复运行不得重复上传售后单');
    });

    await test('timer.main：云端售后扫描候选按窗口过滤且调用有上界', async () => {
      const memory = timerMemory;
      const { CloudBaseStore } = require(path.join(TIMER_DIR, '_shared', 'store'));
      const store = new CloudBaseStore(memory.db);
      await store.ensureCollections();
      const now = Math.floor(Date.now() / 1000);
      // 3 个很久以前上传、1 个刚上传
      for (let i = 0; i < 3; i += 1) {
        await store.upsertOrderLink({
          order_code: `CB-OLD-${i}`,
          status: 'uploaded',
          uploaded_at: now - 40 * 24 * 3600,
        });
      }
      await store.upsertOrderLink({ order_code: 'CB-NEW', status: 'uploaded', uploaded_at: now - 30 });
      const candidates = await store.listOrdersForAfterSaleScan({ windowSeconds: 24 * 3600, limit: 50 });
      const codes = candidates.map((c) => c.order_code);
      assert.ok(codes.includes('CB-NEW'), '窗口内的新订单应在候选集');
      assert.ok(!codes.includes('CB-OLD-0'), '窗口外的老订单不得进入候选集');
      assert.ok(!codes.includes('CB-OLD-1'), '窗口外的老订单不得进入候选集');
      assert.ok(!codes.includes('CB-OLD-2'), '窗口外的老订单不得进入候选集');
      const capped = await store.listOrdersForAfterSaleScan({ windowSeconds: 24 * 3600, limit: 1 });
      assert.ok(capped.length <= 1, 'limit 必须生效，保证单轮调用有上界');
    });

    await test('timer.main：暂停后一律跳过（reason=paused）', async () => {
      const memory = timerMemory;
      memory.collections.get('sync_settings').get('singleton').running = false;
      const result = await timerApp.main({ Type: 'Timer', TriggerName: 'everyMinute' });
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.skipped, true);
      assert.strictEqual(result.reason, 'paused');
    });

    // ---------- web 鉴权与 API ----------
    delete require.cache[require.resolve(path.join(WEB_DIR, 'app.js'))];
    const webApp = require(path.join(WEB_DIR, 'app.js'));

    await new Promise((resolve) => {
      if (webApp.server.listening) resolve();
      else webApp.server.once('listening', resolve);
    });

    await test('web：/api/health 无需登录，且不泄露业务数据', async () => {
      const res = await requestJson(webApp.server, { pathname: '/api/health' });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.json.ok, true);
      assert.strictEqual(res.json.mode, 'mock');
      assert.strictEqual(res.json.running, false);
      assert.ok(!('secrets' in res.json), 'health 不得包含 secrets');
      assert.ok(!('settings' in res.json), 'health 不得包含 settings');
      assert.ok(!('orders' in res.json), 'health 不得包含 orders');
    });

    await test('统一登录三条路径：匿名 / 未授权 / 授权', async () => {
      // 路径 1：匿名——无网关身份头，拒绝并说明原因
      const res = await requestJson(webApp.server, { pathname: '/api/state' });
      assert.strictEqual(res.status, 401);
      assert.strictEqual(res.json.reason, 'NO_UID');
      // 路径 2：未授权——有身份但不在白名单，拒绝
      const headers = { 'x-cloudbase-context': b64Context('intruder-999') };
      const denied = await requestJson(webApp.server, { pathname: '/api/state', headers });
      assert.strictEqual(denied.status, 401);
      assert.ok(['NO_ALLOWLIST', 'UID_NOT_ALLOWED'].includes(denied.json.reason));
      // 路径 3：授权——配置白名单后放行
      process.env.SYNC_DEV_TOKEN = 'smoke-dev-token';
      const save = await requestJson(webApp.server, {
        method: 'POST',
        pathname: '/api/settings',
        headers: { 'x-sync-dev-token': 'smoke-dev-token' },
        body: { allowUids: ['alice', 'bob'] },
      });
      assert.strictEqual(save.status, 200, JSON.stringify(save.json));
      const okHeaders = { 'x-cloudbase-context': b64Context('alice') };
      const ok = await requestJson(webApp.server, { pathname: '/api/state', headers: okHeaders });
      assert.strictEqual(ok.status, 200);
      assert.strictEqual(ok.json.settings.allowUids.includes('alice'), true);
    });

    await test('web：配置白名单后，白名单内 uid 可访问 /api/state 与 /api/me', async () => {
      const headers = { 'x-cloudbase-context': b64Context('alice') };
      // 先用 dev-token 写入白名单（测试环境启用 SYNC_DEV_TOKEN）
      process.env.SYNC_DEV_TOKEN = 'smoke-dev-token';
      const save = await requestJson(webApp.server, {
        method: 'POST',
        pathname: '/api/settings',
        headers: { 'x-sync-dev-token': 'smoke-dev-token' },
        body: { allowUids: ['alice', 'bob'] },
      });
      assert.strictEqual(save.status, 200, JSON.stringify(save.json));

      const state = await requestJson(webApp.server, { pathname: '/api/state', headers });
      assert.strictEqual(state.status, 200, JSON.stringify(state.json));
      assert.strictEqual(state.json.settings.allowUids.includes('alice'), true);
      assert.ok(!('secrets' in state.json.settings), 'settings 不得含 secrets 明文/密文');

      const me = await requestJson(webApp.server, { pathname: '/api/me', headers });
      assert.strictEqual(me.status, 200);
      assert.strictEqual(me.json.uid, 'alice');
    });

    await test('web：保存凭证后 /api/state 只回掩码，绝不回显明文', async () => {
      const headers = { 'x-cloudbase-context': b64Context('alice') };
      const plainSecret = 'super-secret-app-secret-DO-NOT-LOG';
      const save = await requestJson(webApp.server, {
        method: 'POST',
        pathname: '/api/settings',
        headers,
        body: { credentials: { mallAppId: 'wx-app-id', mallAppSecret: plainSecret } },
      });
      assert.strictEqual(save.status, 200, JSON.stringify(save.json));

      const state = await requestJson(webApp.server, { pathname: '/api/state', headers });
      assert.strictEqual(state.status, 200);
      assert.strictEqual(state.json.settings.credentials.mallAppSecret, '***configured***');
      assert.ok(!state.text.includes(plainSecret), '响应中不得出现明文');
      assert.ok(!state.text.includes('v1:'), '响应中不得出现密文');
    });

    await test('web：未知接口 404；静态首页 200', async () => {
      const headers = { 'x-cloudbase-context': b64Context('alice') };
      const missing = await requestJson(webApp.server, { pathname: '/api/not-exist', headers });
      assert.strictEqual(missing.status, 404);
      const home = await requestJson(webApp.server, { pathname: '/' });
      assert.strictEqual(home.status, 200);
      assert.ok(home.text.includes('<html'), '应返回 index.html');
    });

    await test('web：sync-web 目录含 scf_bootstrap（可执行）与 package.json', () => {
      const fs = require('fs');
      assert.ok(fs.existsSync(path.join(WEB_DIR, 'scf_bootstrap')), '缺 scf_bootstrap');
      const mode = fs.statSync(path.join(WEB_DIR, 'scf_bootstrap')).mode;
      assert.ok(mode & 0o111, 'scf_bootstrap 必须可执行');
      const pkg = JSON.parse(fs.readFileSync(path.join(WEB_DIR, 'package.json'), 'utf8'));
      assert.ok(pkg.dependencies['@cloudbase/node-sdk'], 'package.json 应声明 SDK 依赖');
    });

    await test('timer：config.json 的定时触发器为每分钟 7 段 cron', () => {
      const fs = require('fs');
      const config = JSON.parse(fs.readFileSync(path.join(TIMER_DIR, 'config.json'), 'utf8'));
      assert.strictEqual(config.runtime, 'Nodejs18');
      assert.strictEqual(config.handler, 'app.main');
      const trigger = config.triggers.find((item) => item.type === 'timer');
      assert.ok(trigger, '应有 timer 触发器');
      assert.strictEqual(trigger.config, '0 * * * * * *');
      assert.strictEqual(trigger.config.split(' ').length, 7, 'CloudBase cron 为 7 段');
    });

    webApp.server.close();
  } finally {
    stub.restore();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  const passed = results.filter((item) => item.ok).length;
  console.log(`\n${passed}/${results.length} 通过`);
  if (passed !== results.length) {
    console.log('\n失败项：');
    for (const item of results.filter((entry) => !entry.ok)) {
      console.log(`  - ${item.name}: ${item.error}`);
    }
    process.exit(1);
  }
})();
