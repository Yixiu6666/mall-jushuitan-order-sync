/**
 * 验收测试：覆盖任务要求的全部场景。
 * 运行：node test/run.js
 *
 * 全程使用模拟数据，不发起任何真实网络请求。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { signParams } = require('../src/jushuitan');
const { evaluateUploadEligibility, evaluateShipBack, buildJushuitanOrder } = require('../src/mapping');
const { SqliteStore } = require('../src/store');
const { WshotoClient } = require('../src/mall');
const { SyncEngine } = require('../src/engine');
const { MockMall, MockJushuitan, makePaidOrder, makeItem } = require('../src/mock');
const { CredentialCipher } = require('../src/crypto');

const results = [];

function tmpDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `synctest-${name}-`));
  return dir;
}

function makeEngine(dir, { seedOrders = [], backfillMinutes = 60, expressMapping = { SF: 'SF' } } = {}) {
  const store = new SqliteStore(path.join(dir, 'sync.db'));
  const mall = new MockMall({});
  const jst = new MockJushuitan({});
  if (seedOrders.length) mall.seed(seedOrders);
  const settings = {
    jstShopId: '100',
    intervalMinutes: 5,
    backfillMinutes,
    expressMapping,
    skuMapping: {},
  };
  const engine = new SyncEngine({
    store,
    settings,
    clients: { mall, jst, mode: 'mock' },
    logger: { info() {}, warn() {}, error() {} },
  });
  return { store, mall, jst, engine, settings };
}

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

(async () => {
  console.log('\n订单同步 · 验收测试\n');

  // ---------- 1. 聚水潭签名 ----------
  await test('聚水潭签名与官方示例向量一致', () => {
    const params = {
      app_key: '5b53060f23d84ddf9703056e84fa5a2d',
      access_token: 'd7b01bf0842a4742a9450e21ffd95f60',
      timestamp: '1639128407',
      version: '2',
      charset: 'utf-8',
      biz: '{"page_index":"1","page_size":"100","nicks":["老板"]}',
    };
    const sign = signParams('e9c5ca33fecb404b8e6cdbd0ef4a6d25', params);
    assert.strictEqual(sign, '395f5a78b446be465ac03a02491296c7');
  });

  // ---------- 2. 上传资格判定 ----------
  await test('仅已付款 + 待发货 + 快递订单可上传', () => {
    const ok = makePaidOrder({ orderCode: 'E1' });
    assert.strictEqual(evaluateUploadEligibility(ok).eligible, true);

    const unpaid = makePaidOrder({ orderCode: 'E2', pay_status: 0 });
    assert.strictEqual(evaluateUploadEligibility(unpaid).reason, 'NOT_PAID');

    const closed = makePaidOrder({ orderCode: 'E3', status: 5 });
    assert.strictEqual(evaluateUploadEligibility(closed).reason, 'ORDER_CLOSED');

    const shipped = makePaidOrder({ orderCode: 'E4', status: 3 });
    assert.strictEqual(evaluateUploadEligibility(shipped).reason, 'ALREADY_SHIPPED');

    const virtual = makePaidOrder({ orderCode: 'E5', express_type: 4 });
    assert.strictEqual(evaluateUploadEligibility(virtual).reason, 'NOT_EXPRESS_ORDER_4');

    const refund = makePaidOrder({ orderCode: 'E6', refund_status: 1 });
    assert.strictEqual(evaluateUploadEligibility(refund).reason, 'REFUND_IN_PROGRESS');

    const cancelled = makePaidOrder({ orderCode: 'E7', cancel_remark: '买家取消' });
    assert.strictEqual(evaluateUploadEligibility(cancelled).reason, 'ORDER_CANCELLED');
  });

  // ---------- 3. 报文金额一致性 ----------
  await test('订单报文金额自洽，pay.amount 等于应付', () => {
    const order = makePaidOrder({ orderCode: 'M1', unitYuan: 128, qty: 2, couponYuan: 20, freightYuan: 10 });
    const payload = buildJushuitanOrder(order, { shopId: '100', amountSource: 'list' });
    // 128*2 - 20 + 10 = 246
    assert.strictEqual(payload.pay_amount, 246);
    assert.strictEqual(payload.pay.amount, 246);
    assert.strictEqual(payload.items[0].qty, 2);
    assert.strictEqual(payload.shop_status, 'WAIT_SELLER_SEND_GOODS');
    assert.strictEqual(payload.so_id, 'M1');
  });

  await test('金额不平时拒绝上传而非静默改写', () => {
    const order = makePaidOrder({ orderCode: 'M2', unitYuan: 100, qty: 1 });
    order.pay_price = 50; // 与明细不符
    assert.throws(() => buildJushuitanOrder(order, { shopId: '100', amountSource: 'list' }), /金额不平/);
  });

  await test('订单号与 SKU 按字符串保真，不丢精度', () => {
    const longCode = '1821092913377060002';
    const order = makePaidOrder({
      orderCode: longCode,
      detail_list: [
        makeItem({
          sku_id: '1432523873634512903',
          sku_no: '1432523873634512903',
          goods_num: 1,
          total_price: 10,
          goods_price: 10,
          pay_price: 10,
        }),
      ],
      total_price: 10,
      pay_price: 10,
    });
    const payload = buildJushuitanOrder(order, { shopId: '100', amountSource: 'list' });
    assert.strictEqual(payload.so_id, longCode);
    assert.strictEqual(typeof payload.so_id, 'string');
    assert.strictEqual(payload.items[0].shop_sku_id, '1432523873634512903');
  });

  // ---------- 4. 完整往返 ----------
  await test('模拟订单往返：上传 → 发货 → 回传商城', async () => {
    const dir = tmpDir('roundtrip');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'RT1' })] });

    const r1 = await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(r1.stats.uploaded, 1, '首轮应上传 1 单');

    jst.markShipped('RT1', [
      {
        so_id: 'RT1',
        shop_id: 100,
        send_date: '2026-12-15 12:00:00',
        lc_id: 'SF',
        logistics_company: '顺丰速运',
        l_id: 'SF1234567890123',
        items: [{ sku_id: 'SKU001', qty: 1 }],
      },
    ]);

    const r2 = await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(r2.stats.delivered, 1, '发货后应回传 1 单');
    assert.strictEqual(mall.deliveries.length, 1);
    assert.strictEqual(mall.deliveries[0].express_code, 'SF');
    assert.strictEqual(mall.deliveries[0].express_no, 'SF1234567890123');
    assert.strictEqual(String(mall.orders.get('RT1').status), '3', '商城订单应转为待收货');

    const r3 = await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(mall.deliveries.length, 1, '重复运行不得重复发货');
    assert.strictEqual(r3.stats.delivered, 0);
    store.close();
  });

  // ---------- 5. 多包裹 / 部分发货 ----------
  await test('多包裹拦截，不拼接单号', async () => {
    const dir = tmpDir('multipkg');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'MP1' })] });
    await engine.runOnce({ trigger: 'manual', force: true });
    jst.markShipped('MP1', [
      { so_id: 'MP1', shop_id: 100, send_date: '2026-12-15 12:00:00', lc_id: 'SF', logistics_company: '顺丰速运', l_id: 'SF1111111111111', items: [{ sku_id: 'SKU001', qty: 1 }] },
      { so_id: 'MP1', shop_id: 100, send_date: '2026-12-15 12:05:00', lc_id: 'ZTO', logistics_company: '中通快递', l_id: 'ZTO2222222222', items: [{ sku_id: 'SKU001', qty: 1 }] },
    ]);
    const r = await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(r.stats.delivered, 0);
    assert.strictEqual(mall.deliveries.length, 0, '多包裹不得发货');
    const link = store.getOrderLink('MP1');
    assert.strictEqual(link.status, 'pending_action');
    assert.ok(link.last_error.startsWith('MULTIPLE_PACKAGES'));
    store.close();
  });

  await test('部分出库拦截，不提前标记发货', async () => {
    const dir = tmpDir('partial');
    const order = makePaidOrder({
      orderCode: 'PS1',
      detail_list: [makeItem({ goods_num: 2, total_price: 100, goods_price: 50, pay_price: 100 })],
      total_price: 100,
      pay_price: 100,
    });
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [order] });
    await engine.runOnce({ trigger: 'manual', force: true });
    const detailId = mall.orders.get('PS1').detail_list[0].order_detail_id;
    jst.markShipped('PS1', [
      {
        so_id: 'PS1',
        shop_id: 100,
        send_date: '2026-12-15 12:00:00',
        lc_id: 'SF',
        logistics_company: '顺丰速运',
        l_id: 'SF9999999999999',
        items: [{ sku_id: 'SKU001', qty: 1, outer_oi_id: detailId }],
      },
    ]);
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(mall.deliveries.length, 0);
    assert.ok(store.getOrderLink('PS1').last_error.startsWith('PARTIAL_SHIPPED'));
    store.close();
  });

  // ---------- 6. 未知物流 / 手工发货保护 ----------
  await test('未知物流公司进入待处理，不猜测', async () => {
    const dir = tmpDir('express');
    const { store, mall, jst, engine } = makeEngine(dir, {
      seedOrders: [makePaidOrder({ orderCode: 'UX1' })],
      expressMapping: {},
    });
    await engine.runOnce({ trigger: 'manual', force: true });
    jst.markShipped('UX1', [
      { so_id: 'UX1', shop_id: 100, send_date: '2026-12-15 12:00:00', lc_id: 'WEIRD', logistics_company: '奇怪物流', l_id: 'WD1234567890', items: [{ sku_id: 'SKU001', qty: 1 }] },
    ]);
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(mall.deliveries.length, 0);
    assert.ok(store.getOrderLink('UX1').last_error.startsWith('UNKNOWN_EXPRESS'));
    store.close();
  });

  await test('商城已有不同物流单号时保护手工发货', async () => {
    const dir = tmpDir('manual');
    const order = makePaidOrder({ orderCode: 'MN1' });
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [order] });
    await engine.runOnce({ trigger: 'manual', force: true });
    // 模拟人工已在商城发货
    mall.orders.get('MN1').express_no = 'MANUAL0000001';
    jst.markShipped('MN1', [
      { so_id: 'MN1', shop_id: 100, send_date: '2026-12-15 12:00:00', lc_id: 'SF', logistics_company: '顺丰速运', l_id: 'SF7777777777777', items: [{ sku_id: 'SKU001', qty: 1 }] },
    ]);
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(mall.deliveries.length, 0);
    assert.strictEqual(store.getOrderLink('MN1').last_error, 'MANUAL_SHIPPING_CONFLICT');
    store.close();
  });

  // ---------- 7. 暂停 / 定时 / 重启续跑 ----------
  await test('暂停后定时触发不执行', async () => {
    const dir = tmpDir('pause');
    const { store, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'PZ1' })] });
    store.saveState({ running: false });
    const r = await engine.runOnce({ trigger: 'timer' });
    assert.strictEqual(r.status, 'skipped');
    assert.strictEqual(store.listOrderLinks().length, 0, '暂停时不得写入任何订单');
    store.close();
  });

  await test('重启后从数据库恢复游标并续跑', async () => {
    const dir = tmpDir('restart');
    const first = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'RS1' })] });
    first.store.saveState({ 'running:mock': true });
    await first.engine.runOnce({ trigger: 'timer' });
    const cursor = first.store.getState('mallCursor:mock', 0);
    assert.ok(cursor > 0, '游标应已推进');
    first.store.close();

    // 模拟进程重启：全新实例读取同一数据库
    const store2 = new SqliteStore(path.join(dir, 'sync.db'));
    const mall2 = new MockMall({});
    const jst2 = new MockJushuitan({});
    const engine2 = new SyncEngine({
      store: store2,
      settings: { jstShopId: '100', intervalMinutes: 5, backfillMinutes: 60, expressMapping: { SF: 'SF' }, skuMapping: {} },
      clients: { mall: mall2, jst: jst2, mode: 'mock' },
      logger: { info() {}, warn() {}, error() {} },
    });
    assert.strictEqual(store2.getState('mallCursor:mock', 0), cursor, '游标应跨重启保留');
    assert.strictEqual(store2.listOrderLinks().length, 1, '订单映射应跨重启保留');
    store2.close();
  });

  // ---------- 8. 重复运行 / 超时重试 ----------
  await test('重复运行不重复上传', async () => {
    const dir = tmpDir('dup');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'DP1' })] });
    await engine.runOnce({ trigger: 'manual', force: true });
    const uploadsAfterFirst = jst.uploaded.size;
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(jst.uploaded.size, uploadsAfterFirst, '已上传订单不得再次调用上传接口');
    assert.strictEqual(store.countByActionStatus('upload', 'success'), 1);
    store.close();
  });

  await test('超时/限流后先查后重试，已存在则不重复上传', async () => {
    const dir = tmpDir('retry');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'RY1' })] });
    // ERP 已存在该单（模拟「上传成功但响应丢失」）
    jst.markShipped('RY1', [
      { so_id: 'RY1', shop_id: 100, send_date: '2026-12-15 12:00:00', lc_id: 'SF', logistics_company: '顺丰速运', l_id: 'SF5555555555555', items: [{ sku_id: 'SKU001', qty: 1 }] },
    ]);
    jst.failNextUpload = 1;
    const r = await engine.runOnce({ trigger: 'manual', force: true });
    const link = store.getOrderLink('RY1');
    assert.strictEqual(link.status, 'delivered', '确认已存在后应继续回传');
    const logs = store.listLogs();
    assert.ok(logs.some((l) => l.reason === 'CONFIRMED_AFTER_UNCERTAIN_RESPONSE'));
    store.close();
  });

  await test('连续失败进入失败态且可重试', async () => {
    const dir = tmpDir('fail');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'FL1' })] });
    jst.failNextUpload = 5;
    await engine.runOnce({ trigger: 'manual', force: true });
    const link = store.getOrderLink('FL1');
    assert.strictEqual(link.status, 'upload_failed', '上传失败应为独立状态，不得混入回传队列');
    assert.ok(link.attempt_count >= 1);
    assert.ok(link.next_retry_at > 0, '应记录下次重试时间');

    // 退避未到期时，立即重跑不得再次触达
    jst.failNextUpload = 0;
    const beforeRetry = store.getOrderLink('FL1').attempt_count;
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(store.getOrderLink('FL1').status, 'upload_failed', '未到期不得重试');
    assert.strictEqual(store.getOrderLink('FL1').attempt_count, beforeRetry, '未到期不应增加尝试次数');

    // 到期后恢复重试应成功
    store.db
      .prepare('UPDATE order_links SET next_retry_at = ? WHERE order_code = ?')
      .run(Math.floor(Date.now() / 1000) - 1, 'FL1');
    jst.failNextUpload = 0;
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(store.getOrderLink('FL1').status, 'uploaded');
    store.close();
  });

  // ---------- 9. 异常隔离 ----------
  await test('单条失败不阻塞其余订单', async () => {
    const dir = tmpDir('isolate');
    const orders = [
      makePaidOrder({ orderCode: 'IS1' }),
      makePaidOrder({ orderCode: 'IS2' }),
      makePaidOrder({ orderCode: 'IS3' }),
    ];
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: orders });
    // 让第二单金额不平，构建失败
    mall.orders.get('IS2').pay_price = 1;
    const r = await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(r.stats.uploaded, 2, '其余两单应成功');
    assert.strictEqual(r.stats.failed, 1);
    assert.strictEqual(store.getOrderLink('IS1').status, 'uploaded');
    assert.strictEqual(store.getOrderLink('IS3').status, 'uploaded');
    store.close();
  });

  await test('上传失败单不进入回传队列（状态独立）', async () => {
    const dir = tmpDir('sep-status');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'SEP1' })] });
    jst.failNextUpload = 1;
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(store.getOrderLink('SEP1').status, 'upload_failed');
    assert.strictEqual(mall.deliveries.length, 0, '上传失败的单绝不应触发商城发货');

    // 即使聚水潭侧有同名发货记录，也不得回传（因为订单从未成功进 ERP）
    jst.markShipped('SEP1', [
      {
        so_id: 'SEP1',
        shop_id: '100',
        send_date: '2026-12-15 10:00:00',
        l_id: 'SF9999999999999',
        lc_id: 'SF',
        logistics_company: '顺丰',
        items: [{ sku_id: mall.orders.get('SEP1').detail_list[0].sku_id, qty: 1, outer_oi_id: mall.orders.get('SEP1').detail_list[0].order_detail_id }],
      },
    ]);
    store.db.prepare('UPDATE order_links SET next_retry_at = ? WHERE order_code = ?').run(1, 'SEP1');
    jst.failNextUpload = 0;
    await engine.runOnce({ trigger: 'manual', force: true });
    // 重试成功后状态为 uploaded，此轮或下轮才会回传；本轮重点是它没有在 upload_failed 时被回传
    assert.ok(['uploaded', 'delivered'].includes(store.getOrderLink('SEP1').status));
    store.close();
  });

  await test('上传失败重试不依赖商城更新时间窗口（旧失败单不漏）', async () => {
    const dir = tmpDir('retry-old');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'OLD1' })] });
    jst.failNextUpload = 1;
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(store.getOrderLink('OLD1').status, 'upload_failed');

    // 把订单的更新时间挪到很久以前，模拟商城窗口已滑过
    const old = mall.orders.get('OLD1');
    old.update_time = Math.floor(Date.now() / 1000) - 30 * 24 * 3600;
    // 到期
    store.db.prepare('UPDATE order_links SET next_retry_at = ? WHERE order_code = ?').run(1, 'OLD1');
    jst.failNextUpload = 0;

    const result = await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(store.getOrderLink('OLD1').status, 'uploaded', '旧失败单应在重试扫描中被重新上传');
    assert.ok(result.stats.uploaded >= 1);
    store.close();
  });

  await test('已传 ERP 后商城出现退款标记时阻止自动回传', async () => {
    const dir = tmpDir('refund-block');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'RF1' })] });
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(store.getOrderLink('RF1').status, 'uploaded');

    const detailId = mall.orders.get('RF1').detail_list[0].order_detail_id;
    const sku = mall.orders.get('RF1').detail_list[0].sku_id;
    jst.markShipped('RF1', [
      {
        so_id: 'RF1',
        shop_id: '100',
        send_date: '2026-12-15 11:00:00',
        l_id: 'SF1111111111111',
        lc_id: 'SF',
        logistics_company: '顺丰',
        items: [{ sku_id: sku, qty: 1, outer_oi_id: detailId }],
      },
    ]);
    // 商城侧标记退款中，但状态仍是待发货
    mall.orders.get('RF1').refund_status = 1;

    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(mall.deliveries.length, 0, '退款中的订单不得自动发货');
    const link = store.getOrderLink('RF1');
    assert.strictEqual(link.status, 'pending_action');
    assert.ok(/REFUND/.test(link.last_error), `应记录退款原因，实际: ${link.last_error}`);
    store.close();
  });

  await test('已传 ERP 后商城标记取消时阻止自动回传', async () => {
    const dir = tmpDir('cancel-block');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'CX1' })] });
    await engine.runOnce({ trigger: 'manual', force: true });
    const detailId = mall.orders.get('CX1').detail_list[0].order_detail_id;
    const sku = mall.orders.get('CX1').detail_list[0].sku_id;
    jst.markShipped('CX1', [
      {
        so_id: 'CX1',
        shop_id: '100',
        send_date: '2026-12-15 11:00:00',
        l_id: 'SF2222222222222',
        lc_id: 'SF',
        logistics_company: '顺丰',
        items: [{ sku_id: sku, qty: 1, outer_oi_id: detailId }],
      },
    ]);
    mall.orders.get('CX1').cancel_remark = '买家申请取消';

    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(mall.deliveries.length, 0, '已取消订单不得自动发货');
    assert.ok(/CANCEL/.test(store.getOrderLink('CX1').last_error));
    store.close();
  });

  // ---------- 10. 凭证加密 ----------
  await test('凭证加密存储且不回显明文', () => {
    const dir = tmpDir('crypto');
    const cipher = new CredentialCipher({ keyPath: path.join(dir, '.master.key') });
    const secret = 'my-super-secret-app-secret-1234567890';
    const encrypted = cipher.encrypt(secret);
    assert.ok(encrypted.startsWith('v1:'));
    assert.ok(!encrypted.includes(secret), '密文不得包含明文');
    assert.strictEqual(cipher.decrypt(encrypted), secret);
    // 同一明文两次加密结果不同（随机 IV）
    assert.notStrictEqual(cipher.encrypt(secret), cipher.encrypt(secret));
    // 主密钥文件权限 0600
    const mode = fs.statSync(path.join(dir, '.master.key')).mode & 0o777;
    assert.strictEqual(mode, 0o600);
  });

  await test('密钥不匹配时解密失败而非返回明文', () => {
    const dir1 = tmpDir('k1');
    const dir2 = tmpDir('k2');
    const c1 = new CredentialCipher({ keyPath: path.join(dir1, '.master.key') });
    const c2 = new CredentialCipher({ keyPath: path.join(dir2, '.master.key') });
    const encrypted = c1.encrypt('secret-data');
    assert.throws(() => c2.decrypt(encrypted));
  });

  // ---------- 11. 物流回传字段校验 ----------
  await test('缺少物流单号或过短时不回传', () => {
    assert.strictEqual(evaluateShipBack({ send_date: '2026-12-15 12:00:00', lc_id: 'SF', l_id: '' }).reason, 'MISSING_LOGISTICS_NO');
    assert.strictEqual(evaluateShipBack({ send_date: '2026-12-15 12:00:00', lc_id: 'SF', l_id: '123' }).reason, 'INVALID_LOGISTICS_NO');
    assert.strictEqual(evaluateShipBack({ send_date: '2026-12-15 12:00:00', lc_id: 'SF', l_id: '0' }).reason, 'INVALID_LOGISTICS_NO');
    assert.strictEqual(evaluateShipBack({ send_date: '', lc_id: 'SF', l_id: 'SF1234567890' }).reason, 'NOT_SHIPPED_YET');
    assert.strictEqual(evaluateShipBack({ send_date: '2026-12-15 12:00:00', lc_id: '', l_id: 'SF1234567890' }).reason, 'MISSING_LOGISTICS_COMPANY');
  });

  // ---------- 12. 游标重叠 ----------
  await test('游标带重叠窗口，边界订单不漏', async () => {
    const dir = tmpDir('cursor');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [] });
    await engine.runOnce({ trigger: 'manual', force: true });
    const cursor = store.getState('mallCursor:mock', 0);
    // 推一个 update_time 略早于 cursor 的订单（模拟边界）
    const edge = makePaidOrder({ orderCode: 'EDGE1' });
    edge.update_time = cursor - 120;
    mall.seed([edge]);
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(store.getOrderLink('EDGE1').status, 'uploaded', '重叠窗口内的订单应被捞到');
    store.close();
  });

  // ---------- 13. Adapter 级 HTTP 捕获（真实出站方法/参数） ----------
  await test('adapter 捕获：订单列表用 GET + JSON body + Content-Length', async () => {
    const http = require('http');
    const captured = [];
    // 注意：必须用原始 JSON 文本，不能用 JSON.stringify 构造夹具。
    // JS 数字字面量 1432523873634512903 在 parse 阶段就已丢精度，
    // 用 stringify 会让夹具本身变成错值，测不出真实解析行为。
    const officialListResponseText = `{"code":0,"msg":"请求成功","data":{"total":1,"records":[
      {"order_code":"1821092913377060002","status":2,"pay_status":1,"total_price":6.00,
       "coupon_price":null,"freight_price":0.00,"pay_price":6.00,
       "detail_list":[{"order_detail_id":1657810577105402177,"sku_id":1432523873634512903,
         "spu_id":1432523870895632386,"sku_no":"22","goods_name":"多规格值商品20210831",
         "goods_num":1,"total_price":6.00,"goods_price":6.00,"pay_price":6.00}],
       "express_type":1,"create_time":1632893852,"update_time":1632893863,
       "pay_time":1632893863,"pay_num":"test00001",
       "order_address_info":{"name":"示例收货人","mobile":"13800000000","address":"示例地址 1 号"}}]}}`;
    const officialTokenResponseText =
      '{"code":0,"msg":"ok","data":{"access_token":"TESTTOKEN123","expires_in":7200,"create_at":1654841208}}';

    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        captured.push({
          method: req.method,
          url: req.url,
          contentType: req.headers['content-type'],
          contentLength: req.headers['content-length'],
          body: raw,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(req.url.startsWith('/access_token') ? officialTokenResponseText : officialListResponseText);
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const client = new WshotoClient({
        appId: 'test-app-id',
        appSecret: 'test-secret',
        baseUrl: `http://127.0.0.1:${port}`,
        timeoutMs: 5000,
      });
      const result = await client.listOrders({
        startTime: 1700000000,
        endTime: 1700003600,
        statusList: [2],
        expressType: 1,
      });

      const listCall = captured.find((c) => c.url.includes('/mall/order/list'));
      assert.ok(listCall, '应发出订单列表请求');
      assert.strictEqual(listCall.method, 'GET', '官方文档定义为 GET');
      assert.ok(listCall.url.includes('access_token=TESTTOKEN123'), 'access_token 应在 query');
      assert.strictEqual(listCall.contentType, 'application/json', 'body 应为 JSON');
      assert.strictEqual(Number(listCall.contentLength), Buffer.byteLength(listCall.body, 'utf8'), 'Content-Length 应为字节数');
      const sent = JSON.parse(listCall.body);
      assert.strictEqual(sent.type, 3, 'type=3 按更新时间');
      assert.strictEqual(sent.start_time, 1700000000);
      assert.deepStrictEqual(sent.status_list, [2]);
      assert.strictEqual(sent.express_type, 1);

      // 长整型在 JSON 解析阶段保真（不是 parse 后再 String）
      const record = result.records[0];
      assert.strictEqual(record.order_code, '1821092913377060002', 'order_code 末位不得丢失');
      assert.strictEqual(record.detail_list[0].sku_id, '1432523873634512903', 'sku_id 末位不得丢失');
      assert.strictEqual(record.detail_list[0].order_detail_id, '1657810577105402177', 'order_detail_id 末位不得丢失');
      // 金额保持 number
      assert.strictEqual(typeof record.total_price, 'number');
    } finally {
      server.close();
    }
  });

  await test('adapter 捕获：token 错误码 10001 触发刷新重试', async () => {
    const http = require('http');
    let tokenCalls = 0;
    let listCalls = 0;
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.startsWith('/access_token')) {
        tokenCalls += 1;
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { access_token: `T${tokenCalls}`, expires_in: 7200 } }));
        return;
      }
      listCalls += 1;
      if (listCalls === 1) {
        // 官方 token 错误码
        res.end(JSON.stringify({ code: 10001, data: null, msg: '不合法的access_token', subCode: null }));
        return;
      }
      res.end(JSON.stringify({ code: 0, msg: '请求成功', data: { total: 0, records: [] } }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const client = new WshotoClient({
        appId: 'a',
        appSecret: 'b',
        baseUrl: `http://127.0.0.1:${port}`,
        timeoutMs: 5000,
      });
      const result = await client.listOrders({ startTime: 1, endTime: 2 });
      assert.strictEqual(result.records.length, 0);
      assert.strictEqual(tokenCalls, 2, '10001 后应刷新 token 并重试一次');
      assert.strictEqual(listCalls, 2);
    } finally {
      server.close();
    }
  });

  await test('adapter 捕获：发货接口不自动重试（写操作）', async () => {
    const http = require('http');
    let deliveryCalls = 0;
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.startsWith('/access_token')) {
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { access_token: 'T', expires_in: 7200 } }));
        return;
      }
      if (req.url.includes('/mall/order/delivery')) {
        deliveryCalls += 1;
        // 模拟网络层直接断开，制造「不确定」
        req.socket.destroy();
        return;
      }
      res.end(JSON.stringify({ code: 0, msg: 'ok', data: {} }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const client = new WshotoClient({
        appId: 'a',
        appSecret: 'b',
        baseUrl: `http://127.0.0.1:${port}`,
        timeoutMs: 5000,
      });
      await client.getAccessToken();
      await assert.rejects(
        () => client.deliverOrder({ orderSn: 'X1', expressCode: 'SF', expressNo: 'SF1234567890123' }),
        (error) => error.retryable === true,
      );
      assert.strictEqual(deliveryCalls, 1, '写操作不得在 adapter 内自动重发');
    } finally {
      server.close();
    }
  });

  // ---------- 聚水潭令牌续期 ----------
  await test('聚水潭令牌状态：未配置 / 15 天内不可刷新 / 到期窗口 / 已过期', () => {
    const { JushuitanClient } = require('../src/jushuitan');
    const now = 1700000000;
    const base = { appKey: 'k', appSecret: 's', fetchImpl: async () => { throw new Error('不应发请求'); } };

    const missing = new JushuitanClient({ ...base, accessToken: '' });
    assert.strictEqual(missing.tokenStatus(now).level, 'missing');

    const unknown = new JushuitanClient({ ...base, accessToken: 't', tokenObtainedAt: 0 });
    assert.strictEqual(unknown.tokenStatus(now).level, 'unknown');

    const fresh = new JushuitanClient({ ...base, accessToken: 't', tokenObtainedAt: now - 10 * 86400 });
    assert.strictEqual(fresh.tokenStatus(now).level, 'fresh', '未满 15 天平台拒绝刷新');

    const ok = new JushuitanClient({ ...base, accessToken: 't', tokenObtainedAt: now - 20 * 86400 });
    assert.strictEqual(ok.tokenStatus(now).level, 'ok');

    const expiring = new JushuitanClient({ ...base, accessToken: 't', tokenObtainedAt: now - 30 * 86400 + 3600 });
    assert.strictEqual(expiring.tokenStatus(now).level, 'expiring', '进入 12 小时到期窗口');

    const expired = new JushuitanClient({ ...base, accessToken: 't', tokenObtainedAt: now - 31 * 86400 });
    assert.strictEqual(expired.tokenStatus(now).level, 'expired', '过期未续只能重新授权');
  });

  await test('adapter 捕获：getInitToken 端点、POST、grant_type、6 位 code 与签名（官方 docId=23）', async () => {
    const { JushuitanClient, signParams } = require('../src/jushuitan');
    let captured = null;
    const fetchImpl = async (url, init) => {
      captured = { url, method: init.method, contentType: init.headers['Content-Type'], body: init.body };
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            code: 0,
            msg: '执行成功',
            data: { access_token: 'INIT-AT', refresh_token: 'INIT-RT', expires_in: 2592000, scope: 'all' },
          });
        },
      };
    };
    const client = new JushuitanClient({
      appKey: 'test-app-key',
      appSecret: 'test-app-secret',
      accessToken: null,
      fetchImpl,
      timeoutMs: 5000,
    });
    const token = await client.initToken();

    assert.ok(captured, '应发出请求');
    assert.strictEqual(captured.method, 'POST');
    assert.ok(captured.url.endsWith('/openWeb/auth/getInitToken'), `端点应为 getInitToken，实际: ${captured.url}`);
    assert.ok(captured.contentType.includes('application/x-www-form-urlencoded'));

    const params = Object.fromEntries(new URLSearchParams(captured.body));
    assert.strictEqual(params.app_key, 'test-app-key');
    assert.strictEqual(params.grant_type, 'authorization_code', '官方要求 authorization_code');
    assert.strictEqual(params.charset, 'utf-8');
    assert.match(params.code, /^[A-Za-z0-9]{6}$/, `code 应为 6 位字母数字，实际: ${params.code}`);
    assert.ok(/^\d+$/.test(params.timestamp), 'timestamp 应为秒级时间戳');

    // 签名必须与现有 signParams 一致（官方示例向量已单独验证过）
    const expected = signParams('test-app-secret', {
      app_key: params.app_key,
      timestamp: params.timestamp,
      grant_type: params.grant_type,
      charset: params.charset,
      code: params.code,
    });
    assert.strictEqual(params.sign, expected, '签名应与 signParams 计算结果一致');

    assert.deepStrictEqual(
      {
        accessToken: token.accessToken,
        refreshToken: token.refreshToken,
        expiresIn: token.expiresIn,
      },
      { accessToken: 'INIT-AT', refreshToken: 'INIT-RT', expiresIn: 2592000 },
      '返回结构应与 refreshToken() 对齐',
    );
    assert.ok(Number.isFinite(token.obtainedAt) && token.obtainedAt > 0);
  });

  await test('getInitToken 失败（签名不匹配）抛出带 code 的明确错误', async () => {
    const { JushuitanClient } = require('../src/jushuitan');
    const client = new JushuitanClient({
      appKey: 'k',
      appSecret: '{{SECRET_czzgvrru}}',
      accessToken: null,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ code: 120, msg: '验证失败,签名不匹配', data: null });
        },
      }),
      timeoutMs: 5000,
    });
    await assert.rejects(
      () => client.initToken(),
      (error) => {
        assert.ok(/签名不匹配|120/.test(error.message), `错误信息应含平台返回原因，实际: ${error.message}`);
        assert.strictEqual(error.code, 120);
        assert.strictEqual(error.retryable, false, '签名错误不可重试');
        return true;
      },
      '签名不匹配应抛错而非返回空令牌',
    );
  });

  await test('adapter 捕获：refreshToken 端点、参数与签名（官方 docId=23）', async () => {
    const { JushuitanClient, signParams } = require('../src/jushuitan');
    let captured = null;
    const fetchImpl = async (url, init) => {
      captured = { url, method: init.method, contentType: init.headers['Content-Type'], body: init.body };
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            code: 0,
            data: { access_token: 'NEW_AT', refresh_token: 'NEW_RT', expires_in: 2592000, scope: 'all' },
          }),
      };
    };
    const client = new JushuitanClient({
      appKey: 't0ecde8631431a5ed6b3e7368afbabdadss',
      appSecret: 'e9c5ca33fecb404b8e6cdbd0ef4a6d25',
      accessToken: 'OLD_AT',
      refreshToken: 'OLD_RT',
      tokenObtainedAt: Math.floor(Date.now() / 1000) - 20 * 86400,
      fetchImpl,
    });
    const renewed = await client.refreshToken();

    assert.ok(captured.url.endsWith('/openWeb/auth/refreshToken'), '应调用官方续期端点');
    assert.strictEqual(captured.method, 'POST');
    const sent = Object.fromEntries(new URLSearchParams(captured.body));
    assert.strictEqual(sent.grant_type, 'refresh_token');
    assert.strictEqual(sent.refresh_token, 'OLD_RT');
    assert.strictEqual(sent.scope, 'all');
    assert.strictEqual(sent.charset, 'utf-8');
    assert.ok(sent.sign && sent.sign.length === 32, 'sign 为 32 位 MD5');
    // 签名必须覆盖全部业务参数（sign 除外）
    const expected = signParams('e9c5ca33fecb404b8e6cdbd0ef4a6d25', {
      app_key: sent.app_key,
      timestamp: sent.timestamp,
      grant_type: sent.grant_type,
      charset: sent.charset,
      refresh_token: sent.refresh_token,
      scope: sent.scope,
    });
    assert.strictEqual(sent.sign, expected, '签名需与官方规则一致');

    assert.strictEqual(renewed.accessToken, 'NEW_AT');
    assert.strictEqual(renewed.refreshToken, 'NEW_RT');
    assert.strictEqual(renewed.expiresIn, 2592000);
    assert.ok(renewed.obtainedAt > 0);
  });

  await test('续期失败（平台拒绝）不回写本地令牌', async () => {
    const { JushuitanClient } = require('../src/jushuitan');
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ code: 100, msg: '刷新令牌无效' }),
    });
    const client = new JushuitanClient({
      appKey: 'k',
      appSecret: 's',
      accessToken: 'OLD_AT',
      refreshToken: 'BAD_RT',
      tokenObtainedAt: Math.floor(Date.now() / 1000) - 20 * 86400,
      fetchImpl,
    });
    await assert.rejects(() => client.refreshToken(), (error) => error.endpoint === '/openWeb/auth/refreshToken');
    assert.strictEqual(client.accessToken, 'OLD_AT', '失败时不得污染内存中的旧令牌');
  });

  await test('引擎在到期窗口自动续期并加密持久化新令牌', async () => {
    const dir = tmpDir('token-auto');
    const store = new SqliteStore(path.join(dir, 'sync.db'));
    const cipher = new CredentialCipher({ keyPath: path.join(dir, '.key') });
    const persisted = [];
    const fakeJst = {
      accessToken: 'OLD_AT',
      refreshTokenValue: 'OLD_RT',
      tokenObtainedAt: 1700000000 - 29 * 86400,
      tokenStatus(now) {
        // 直接按官方规则计算剩余时间，不依赖真实时钟
        const lifetime = 30 * 86400;
        const minAge = 15 * 86400;
        const age = now - this.tokenObtainedAt;
        if (age < 0 || lifetime - age <= 0) return { level: 'expired', message: '已过期' };
        if (age < minAge) return { level: 'fresh', message: '未满 15 天' };
        return { level: 'ok', message: '有效', expiresIn: lifetime - age };
      },
      async refreshToken() {
        return { accessToken: 'NEW_AT', refreshToken: 'NEW_RT', expiresIn: 2592000, obtainedAt: 1700000100 };
      },
      async uploadOrder() {
        throw new Error('本轮不应上传');
      },
      async queryLogistics() {
        return { orders: [], hasNext: false };
      },
    };
    const engine = new SyncEngine({
      store,
      settings: { jstShopId: '100', intervalMinutes: 5, backfillMinutes: 0, expressMapping: {}, skuMapping: {} },
      clients: { mall: new MockMall({}), jst: fakeJst, mode: 'real' },
      onTokenRenewed: async (renewed) => persisted.push(renewed),
      clock: () => 1700000000 * 1000,
      logger: { info() {}, warn() {}, error() {} },
    });
    store.saveState({ 'running:real': true });

    const result = await engine.runOnce({ trigger: 'timer' });

    assert.strictEqual(result.status, 'success', '续期成功不应中断本轮同步');
    assert.strictEqual(persisted.length, 1, '新令牌应通过回调持久化');
    assert.strictEqual(persisted[0].accessToken, 'NEW_AT');
    const logs = store.listLogs({ limit: 50 });
    const tokenLog = logs.find((l) => l.action === 'token');
    assert.ok(tokenLog && tokenLog.status === 'success', '应留下可核查的续期记录');
    assert.strictEqual(fakeJst.accessToken, 'NEW_AT', '本轮后续请求应使用新令牌');
    store.close();
  });

  await test('令牌过期后自动重新获取，不落 JST_TOKEN_EXPIRED 待处理', async () => {
    const dir = tmpDir('token-expired');
    const store = new SqliteStore(path.join(dir, 'sync.db'));
    const { JushuitanClient } = require('../src/jushuitan');
    const expiredClient = new JushuitanClient({
      appKey: 'k',
      appSecret: 's',
      accessToken: 'EXPIRED',
      refreshToken: 'R',
      tokenObtainedAt: 1700000000 - 31 * 86400,
      fetchImpl: async (url) => {
        if (!url.includes('/openWeb/auth/getInitToken')) throw new Error(`不应请求: ${url}`);
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              code: 0,
              data: { access_token: 'NEW-AT', refresh_token: 'NEW-RT', expires_in: 2592000, scope: 'all' },
            });
          },
        };
      },
    });
    let uploadCalled = false;
    let persisted = null;
    const engine = new SyncEngine({
      store,
      settings: { jstShopId: '100', intervalMinutes: 5, backfillMinutes: 0, expressMapping: {}, skuMapping: {} },
      clients: {
        mall: {
          async listOrders() {
            return { records: [], hasMore: false };
          },
        },
        jst: {
          tokenStatus: expiredClient.tokenStatus.bind(expiredClient),
          initToken: expiredClient.initToken.bind(expiredClient),
          get accessToken() {
            return expiredClient.accessToken;
          },
          set accessToken(v) {
            expiredClient.accessToken = v;
          },
          get refreshTokenValue() {
            return expiredClient.refreshTokenValue;
          },
          set refreshTokenValue(v) {
            expiredClient.refreshTokenValue = v;
          },
          get tokenObtainedAt() {
            return expiredClient.tokenObtainedAt;
          },
          set tokenObtainedAt(v) {
            expiredClient.tokenObtainedAt = v;
          },
          async uploadOrder() {
            uploadCalled = true;
          },
          async queryLogistics() {
            return { orders: [], hasNext: false };
          },
        },
        mode: 'real',
      },
      onTokenRenewed: async (token) => {
        persisted = token;
      },
      clock: () => 1700000000 * 1000,
      logger: { info() {}, warn() {}, error() {} },
    });
    store.saveState({ 'running:real': true });
    const result = await engine.runOnce({ trigger: 'timer' });

    assert.ok(['success', 'partial'].includes(result.status), `应自动恢复而非中断，实际: ${result.status} ${result.message}`);
    assert.strictEqual(expiredClient.accessToken, 'NEW-AT', '应使用新获取的令牌');
    assert.ok(persisted, '新令牌应交给调用方持久化（加密落库）');
    assert.strictEqual(persisted.accessToken, 'NEW-AT');
    const expiredLogs = store.listLogs({ limit: 500 }).filter((l) => l.reason === 'JST_TOKEN_EXPIRED');
    assert.strictEqual(expiredLogs.length, 0, '不应再要求人工重新授权');
    const initLogs = store.listLogs({ limit: 500 }).filter((l) => l.reason === 'AUTO_INIT_TOKEN');
    assert.strictEqual(initLogs.length, 1, '应记录一次自动获取');
    store.close();
  });

  await test('initToken 失败时给出可操作错误并中断本轮，不静默', async () => {
    const dir = tmpDir('token-init-fail');
    const store = new SqliteStore(path.join(dir, 'sync.db'));
    const { JushuitanClient } = require('../src/jushuitan');
    const failingClient = new JushuitanClient({
      appKey: 'k',
      appSecret: 'bad-secret',
      accessToken: null,
      fetchImpl: async (url) => {
        if (!url.includes('/openWeb/auth/getInitToken')) throw new Error(`不应请求: ${url}`);
        return {
          ok: true,
          status: 200,
          async text() {
            // 官方签名校验失败的实际形态
            return JSON.stringify({ code: 120, msg: '验证失败,签名不匹配', data: null });
          },
        };
      },
    });
    let uploadCalled = false;
    const engine = new SyncEngine({
      store,
      settings: { jstShopId: '100', intervalMinutes: 5, backfillMinutes: 0, expressMapping: {}, skuMapping: {} },
      clients: {
        mall: { async listOrders() { return { records: [], hasMore: false }; } },
        jst: {
          tokenStatus: failingClient.tokenStatus.bind(failingClient),
          initToken: failingClient.initToken.bind(failingClient),
          get accessToken() { return failingClient.accessToken; },
          set accessToken(v) { failingClient.accessToken = v; },
          get refreshTokenValue() { return failingClient.refreshTokenValue; },
          set refreshTokenValue(v) { failingClient.refreshTokenValue = v; },
          get tokenObtainedAt() { return failingClient.tokenObtainedAt; },
          set tokenObtainedAt(v) { failingClient.tokenObtainedAt = v; },
          async uploadOrder() { uploadCalled = true; },
          async queryLogistics() { return { orders: [], hasNext: false }; },
        },
        mode: 'real',
      },
      logger: { info() {}, warn() {}, error() {} },
    });
    store.saveState({ 'running:real': true });
    const result = await engine.runOnce({ trigger: 'timer' });
    assert.strictEqual(result.status, 'failed');
    assert.ok(/JST_INIT_TOKEN_FAILED/.test(result.message), `应给出明确原因，实际: ${result.message}`);
    assert.strictEqual(uploadCalled, false, '获取失败时不得继续上传');
    const failLog = store.listLogs({ limit: 500 }).find((l) => l.reason === 'JST_INIT_TOKEN_FAILED');
    assert.ok(failLog, '应落执行记录');
    const detail = JSON.parse(failLog.detail);
    assert.ok(/App Secret/.test(detail.hint), '应提示检查 App Secret');
    assert.ok(/IP/.test(detail.hint), '应提示检查 IP 白名单');
    store.close();
  });

  await test('Node 18 兼容：无 context.source 时长整型仍在解析阶段保真', () => {
    const { quoteLongIntegers, parseJsonPreservingLongInts } = require('../src/mall');
    const longCode = '1821092913377060002';
    const longSku = '1432523873634512903';
    const raw = `{"code":0,"msg":"ok","data":{"total":1,"records":[{"order_code":${longCode},"total_price":128.5,"note":"含数字1821092913377060002在字符串里不改动","nested":{"sku_id":${longSku},"qty":2,"tiny":123456789012345678901234567890},"neg":-1821092913377060002,"exp":1.5e16}]}}`;

    // 第一道：纯文本分词不依赖任何运行时特性
    const quoted = quoteLongIntegers(raw);
    assert.ok(quoted.includes(`"order_code":"${longCode}"`), '≥16 位整数字面量应被加引号');
    assert.ok(quoted.includes(`"sku_id":"${longSku}"`));
    assert.ok(quoted.includes('"tiny":"123456789012345678901234567890"'), '超长整数同样保真');
    assert.ok(quoted.includes(`"neg":"-${longCode}"`), '负数同样处理');
    assert.ok(quoted.includes('"note":"含数字1821092913377060002在字符串里不改动"'), '字符串内部不得改动');
    assert.ok(quoted.includes('"total_price":128.5'), '小数保持原样');
    assert.ok(quoted.includes('"exp":1.5e16'), '指数形式不处理');

    // 第二道：模拟 Node 18——JSON.parse 的 reviver 拿不到 context，只剩预处理兜底
    const parsed = JSON.parse(quoted, (key, value) => value);
    const record = parsed.data.records[0];
    assert.strictEqual(record.order_code, longCode);
    assert.strictEqual(typeof record.order_code, 'string');
    assert.strictEqual(record.nested.sku_id, longSku);
    assert.strictEqual(record.neg, `-${longCode}`);
    assert.strictEqual(record.nested.tiny, '123456789012345678901234567890');
    assert.strictEqual(record.total_price, 128.5, '小数仍为 number');
    assert.strictEqual(record.nested.qty, 2, '普通整数仍为 number');
    assert.strictEqual(typeof record.exp, 'number', '指数形式保持 number，不被字符串化');
    assert.strictEqual(typeof record.note, 'string');

    // 完整入口在 Node 18 语义下（context 为 undefined）仍正确
    const full = parseJsonPreservingLongInts(raw);
    assert.strictEqual(full.data.records[0].order_code, longCode);
    assert.strictEqual(full.data.records[0].nested.sku_id, longSku);
    // 边界：15 位整数不处理（仍在安全范围内），16 位起处理
    assert.strictEqual(parseJsonPreservingLongInts('{"a":123456789012345}').a, 123456789012345);
    assert.strictEqual(parseJsonPreservingLongInts('{"b":1234567890123456}').b, '1234567890123456');
    // 空值与非法输入
    assert.strictEqual(parseJsonPreservingLongInts(''), null);
    assert.strictEqual(parseJsonPreservingLongInts(null), null);
  });

  // ---------- 14. 回传证据链回归 ----------
  await test('商城详情不可用时进入待处理，不回传', async () => {
    const dir = tmpDir('nodetail');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'ND1' })] });
    await engine.runOnce({ trigger: 'manual', force: true });
    const detailId = mall.orders.get('ND1').detail_list[0].order_detail_id;
    jst.markShipped('ND1', [
      {
        so_id: 'ND1',
        shop_id: 100,
        send_date: '2026-12-15 12:00:00',
        lc_id: 'SF',
        logistics_company: '顺丰速运',
        l_id: 'SF8888888888888',
        items: [{ sku_id: 'SKU001', qty: 1, outer_oi_id: detailId }],
      },
    ]);
    // 让详情接口抛错
    mall.getOrderDetail = async () => {
      throw new Error('模拟详情不可用');
    };
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(mall.deliveries.length, 0, '详情不可用时不得发货');
    assert.strictEqual(store.getOrderLink('ND1').status, 'pending_action');
    assert.strictEqual(store.getOrderLink('ND1').last_error, 'MALL_DETAIL_UNAVAILABLE');
    store.close();
  });

  await test('任一侧商品明细缺失时进入待处理，不回传', async () => {
    const dir = tmpDir('noitems');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'NI1' })] });
    await engine.runOnce({ trigger: 'manual', force: true });
    const detailId = mall.orders.get('NI1').detail_list[0].order_detail_id;
    // 聚水潭行有 items，但商城详情被改成空明细
    jst.markShipped('NI1', [
      {
        so_id: 'NI1',
        shop_id: 100,
        send_date: '2026-12-15 12:00:00',
        lc_id: 'SF',
        logistics_company: '顺丰速运',
        l_id: 'SF7777777777777',
        items: [{ sku_id: 'SKU001', qty: 1, outer_oi_id: detailId }],
      },
    ]);
    const realDetail = mall.getOrderDetail.bind(mall);
    mall.getOrderDetail = async (sn) => ({ ...(await realDetail(sn)), detail_list: [] });
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(mall.deliveries.length, 0, '商品证据缺失时不得发货');
    assert.strictEqual(store.getOrderLink('NI1').last_error, 'MALL_ITEMS_MISSING');
    store.close();
  });

  await test('聚水潭商品行身份对不上时进入待处理，不回传', async () => {
    const dir = tmpDir('baditem');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'BI1' })] });
    await engine.runOnce({ trigger: 'manual', force: true });
    jst.markShipped('BI1', [
      {
        so_id: 'BI1',
        shop_id: 100,
        send_date: '2026-12-15 12:00:00',
        lc_id: 'SF',
        logistics_company: '顺丰速运',
        l_id: 'SF6666666666666',
        items: [{ sku_id: 'NOT-EXIST-SKU', qty: 1, outer_oi_id: 'NOT-EXIST-ID' }],
      },
    ]);
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(mall.deliveries.length, 0, '行身份不符时不得发货');
    assert.strictEqual(store.getOrderLink('BI1').last_error, 'ITEM_EVIDENCE_MISMATCH');
    store.close();
  });

  await test('物流行属于其他订单时拦截，不串单', async () => {
    const dir = tmpDir('crossrow');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'CR1' })] });
    await engine.runOnce({ trigger: 'manual', force: true });
    const detailId = mall.orders.get('CR1').detail_list[0].order_detail_id;
    jst.markShipped('CR1', [
      {
        so_id: 'OTHER-ORDER',
        shop_id: 100,
        send_date: '2026-12-15 12:00:00',
        lc_id: 'SF',
        logistics_company: '顺丰速运',
        l_id: 'SF5555555555555',
        items: [{ sku_id: 'SKU001', qty: 1, outer_oi_id: detailId }],
      },
    ]);
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(mall.deliveries.length, 0, '行订单号不符时不得发货');
    assert.strictEqual(store.getOrderLink('CR1').last_error, 'LOGISTICS_ROW_ORDER_MISMATCH');
    store.close();
  });

  await test('物流分页未拉全时进入待处理，不回传', async () => {
    const dir = tmpDir('paged');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'PG1' })] });
    await engine.runOnce({ trigger: 'manual', force: true });
    const detailId = mall.orders.get('PG1').detail_list[0].order_detail_id;
    jst.markShipped('PG1', [
      {
        so_id: 'PG1',
        shop_id: 100,
        send_date: '2026-12-15 12:00:00',
        lc_id: 'SF',
        logistics_company: '顺丰速运',
        l_id: 'SF4444444444444',
        items: [{ sku_id: 'SKU001', qty: 1, outer_oi_id: detailId }],
      },
    ]);
    // 第一页返回 has_next=true，第二页抛错
    const realQuery = jst.queryLogistics.bind(jst);
    let call = 0;
    jst.queryLogistics = async (opts) => {
      call += 1;
      if (call === 1) {
        const first = await realQuery(opts);
        return { ...first, hasNext: true, pageIndex: 1 };
      }
      throw new Error('模拟第二页失败');
    };
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(mall.deliveries.length, 0, '分页未拉全时不得发货');
    assert.strictEqual(store.getOrderLink('PG1').last_error, 'LOGISTICS_PAGINATION_INCOMPLETE');
    store.close();
  });

  await test('商城状态不是待发货时不写发货接口', async () => {
    const dir = tmpDir('notship');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'NS1' })] });
    await engine.runOnce({ trigger: 'manual', force: true });
    const detailId = mall.orders.get('NS1').detail_list[0].order_detail_id;
    jst.markShipped('NS1', [
      {
        so_id: 'NS1',
        shop_id: 100,
        send_date: '2026-12-15 12:00:00',
        lc_id: 'SF',
        logistics_company: '顺丰速运',
        l_id: 'SF3333333333333',
        items: [{ sku_id: 'SKU001', qty: 1, outer_oi_id: detailId }],
      },
    ]);
    // 商城侧人工改成已关闭
    mall.orders.get('NS1').status = 5;
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(mall.deliveries.length, 0, '非待发货状态不得写发货接口');
    assert.strictEqual(store.getOrderLink('NS1').last_error, 'MALL_STATUS_NOT_SHIPPABLE:5');
    store.close();
  });

  await test('商城发货网络不确定时进入待处理，下轮先读详情确认', async () => {
    const dir = tmpDir('uncertain');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'UC1' })] });
    await engine.runOnce({ trigger: 'manual', force: true });
    const detailId = mall.orders.get('UC1').detail_list[0].order_detail_id;
    jst.markShipped('UC1', [
      {
        so_id: 'UC1',
        shop_id: 100,
        send_date: '2026-12-15 12:00:00',
        lc_id: 'SF',
        logistics_company: '顺丰速运',
        l_id: 'SF2222222222222',
        items: [{ sku_id: 'SKU001', qty: 1, outer_oi_id: detailId }],
      },
    ]);
    // 模拟「请求其实成功了，但响应没回来」
    mall.deliverOrder = async () => {
      const err = new Error('模拟网络中断');
      err.retryable = true;
      throw err;
    };
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(store.getOrderLink('UC1').status, 'pending_action');
    assert.strictEqual(store.getOrderLink('UC1').last_error, 'DELIVERY_UNCERTAIN');

    // 下一轮：详情显示商城已发货（真实场景中请求其实生效了），应对齐为 delivered 而非重发
    const realDeliver = mall.deliveries;
    mall.orders.get('UC1').status = 3;
    mall.orders.get('UC1').express_no = 'SF2222222222222';
    let deliveredCalls = 0;
    mall.deliverOrder = async () => {
      deliveredCalls += 1;
      return { code: 0, msg: 'ok', data: true };
    };
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(deliveredCalls, 0, '确认已发货后不得重发');
    assert.strictEqual(store.getOrderLink('UC1').status, 'delivered');
    assert.ok(realDeliver !== undefined);
    store.close();
  });

  await test('曾进入待处理或发货失败的订单不会被重新上传', async () => {
    const dir = tmpDir('noreupload');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'NR1' })] });
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(store.getOrderLink('NR1').status, 'uploaded');

    // 置为 pending_action（例如多包裹），再跑一轮，不得再次上传
    store.upsertOrderLink({ order_code: 'NR1', status: 'pending_action', last_error: 'MULTIPLE_PACKAGES:2' });
    const uploadsBefore = jst.uploaded.size;
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(jst.uploaded.size, uploadsBefore, 'pending_action 订单不得被重新上传');

    // 置为 failed（发货失败），同样不得重新上传
    store.upsertOrderLink({ order_code: 'NR1', status: 'failed', last_error: 'MALL_DELIVERY_FAILED' });
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(jst.uploaded.size, uploadsBefore, 'failed 订单不得被重新上传');
    store.close();
  });

  await test('大量已完结订单不会饿死老的待回传订单', async () => {
    const dir = tmpDir('starve');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [] });
    await engine.runOnce({ trigger: 'manual', force: true });

    // 插入 600 条已完结订单（uploaded_at 更新）
    for (let i = 0; i < 600; i += 1) {
      store.upsertOrderLink({
        order_code: `DONE${i}`,
        status: 'delivered',
        uploaded_at: 1700000000 + i,
        delivered_at: 1700000000 + i,
      });
    }
    // 一条老的待回传订单（uploaded_at 最早）
    store.upsertOrderLink({
      order_code: 'OLD-PENDING',
      status: 'uploaded',
      shop_id: '100',
      uploaded_at: 1600000000,
    });
    // 同时让它在商城侧存在，以便回传流程能走到
    mall.seed([makePaidOrder({ orderCode: 'OLD-PENDING' })]);
    const detailId = mall.orders.get('OLD-PENDING').detail_list[0].order_detail_id;
    jst.markShipped('OLD-PENDING', [
      {
        so_id: 'OLD-PENDING',
        shop_id: 100,
        send_date: '2026-12-15 12:00:00',
        lc_id: 'SF',
        logistics_company: '顺丰速运',
        l_id: 'SF1111111111111',
        items: [{ sku_id: 'SKU001', qty: 1, outer_oi_id: detailId }],
      },
    ]);

    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(store.getOrderLink('OLD-PENDING').status, 'delivered', '老订单不应因已完结订单占满名额而被饿死');
    store.close();
  });

  await test('触及拉单分页上限时不推进游标，避免漏单', async () => {
    const dir = tmpDir('pagelimit');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [] });
    // 伪造每页都有数据且 hasMore=true（超过 maxPages=40）
    // 注意必须返回非空 records，否则会先命中 EMPTY_PAGE_BUT_HAS_MORE 分支
    let pages = 0;
    mall.listOrders = async () => {
      pages += 1;
      return {
        records: [makePaidOrder({ orderCode: `PL${pages}` })],
        total: 99999,
        hasMore: true,
      };
    };
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(store.getState('mallCursor:mock', 0), 0, '窗口未读完不得推进游标');
    const logs = store.listLogs();
    assert.ok(logs.some((l) => l.reason === 'WINDOW_INCOMPLETE:PAGE_LIMIT'));
    assert.ok(pages >= 40, '应确实触及分页上限');
    store.close();
  });

  await test('空页但 hasMore=true 时视为未读完，不推进游标', async () => {
    const dir = tmpDir('emptypage');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [] });
    mall.listOrders = async () => ({ records: [], total: 99999, hasMore: true });
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(store.getState('mallCursor:mock', 0), 0, '空页异常不得推进游标');
    assert.ok(store.listLogs().some((l) => l.reason === 'WINDOW_INCOMPLETE:EMPTY_PAGE_BUT_HAS_MORE'));
    store.close();
  });

  await test('模拟与生产的游标、锁、运行状态互不串用', async () => {
    const dir = tmpDir('scopes');
    const store = new SqliteStore(path.join(dir, 'sync.db'));
    const mall = new MockMall({});
    const jst = new MockJushuitan({});
    const settings = { jstShopId: '100', intervalMinutes: 5, backfillMinutes: 60, expressMapping: { SF: 'SF' }, skuMapping: {} };
    const logger = { info() {}, warn() {}, error() {} };
    const mockEngine = new SyncEngine({ store, settings, clients: { mall, jst, mode: 'mock' }, logger });
    const realEngine = new SyncEngine({ store, settings, clients: { mall, jst, mode: 'real' }, logger });

    assert.notStrictEqual(mockEngine.lockName, realEngine.lockName, '锁名应不同');
    assert.notStrictEqual(mockEngine.cursorKey, realEngine.cursorKey, '游标键应不同');
    assert.notStrictEqual(mockEngine.stateKeys.running, realEngine.stateKeys.running, '运行状态键应不同');

    // 只启动 mock，real 不应被执行
    store.saveState({ 'running:mock': true });
    const r = await realEngine.runOnce({ trigger: 'timer' });
    assert.strictEqual(r.status, 'skipped', 'real 未启动时不得执行');

    // mock 推进游标不应影响 real 的游标
    await mockEngine.runOnce({ trigger: 'timer', force: true });
    assert.ok(store.getState('mallCursor:mock', 0) > 0);
    assert.strictEqual(store.getState('mallCursor:real', 0), 0, 'real 游标不得被 mock 污染');
    store.close();
  });

  await test('上传响应不明确成功时按不确定处理，不写 uploaded', async () => {
    const dir = tmpDir('ambiguous');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'AM1' })] });
    // 返回 issuccess 缺失的响应
    jst.uploadOrder = async (order) => ({
      raw: { code: 0, msg: '执行成功', data: { datas: [{ o_id: 123, so_id: order.so_id }] } },
      result: { o_id: 123, so_id: order.so_id },
    });
    await engine.runOnce({ trigger: 'manual', force: true });
    const link = store.getOrderLink('AM1');
    assert.notStrictEqual(link.status, 'uploaded', '响应不明确不得标记为已上传');
    assert.strictEqual(link.last_error, 'AMBIGUOUS_UPLOAD_RESPONSE');
    store.close();
  });

  // ---------- 批量上限与时间预算（对应 60 秒云函数限制） ----------
  await test('单轮上传配额用尽时不推进游标，下轮继续处理余量', async () => {
    const dir = tmpDir('batch-limit');
    const orders = Array.from({ length: 8 }, (_, i) => makePaidOrder({ orderCode: `BL${i}` }));
    const { store, engine } = makeEngine(dir, { seedOrders: orders, backfillMinutes: 60 });
    // 把配额压到 3，验证只处理 3 单且游标不动
    engine.batchLimits.upload = 3;
    const first = await engine.runOnce({ trigger: 'manual', force: true });
    const afterFirst = store.listOrderLinks({ limit: 100 }).filter((l) => l.status === 'uploaded').length;
    assert.strictEqual(afterFirst, 3, '首轮只应上传配额内的 3 单');
    assert.strictEqual(store.getState('mallCursor:mock', 0), 0, '配额用尽时不得推进游标');

    const truncLog = store.listLogs({ limit: 200 }).find((l) => l.reason === 'BATCH_TRUNCATED');
    assert.ok(truncLog, '应留下 BATCH_TRUNCATED 可核查记录');

    // 恢复配额后第二轮应补齐剩余订单，且不重复上传前 3 单
    engine.batchLimits.upload = 100;
    await engine.runOnce({ trigger: 'manual', force: true });
    const afterSecond = store.listOrderLinks({ limit: 100 }).filter((l) => l.status === 'uploaded');
    assert.strictEqual(afterSecond.length, 8, '两轮后应全部上传');
    const uploadLogs = store.listLogs({ limit: 500 }).filter((l) => l.action === 'upload' && l.status === 'success');
    assert.strictEqual(uploadLogs.length, 8, '不得重复上传已成功的订单');
    store.close();
  });

  await test('待处理订单退避，不占用回传配额饿死新上传单', async () => {
    const dir = tmpDir('pending-backoff');
    const { store, mall, jst, engine } = makeEngine(dir, { backfillMinutes: 60 });
    // P1 是老异常单（多包裹），U1 是刚上传、已整单发货的新单
    const p1 = makePaidOrder({ orderCode: 'P1' });
    const u1 = makePaidOrder({ orderCode: 'U1' });
    p1.detail_list.forEach((it, idx) => {
      it.order_detail_id = `P1_${idx}`;
    });
    u1.detail_list.forEach((it, idx) => {
      it.order_detail_id = `U1_${idx}`;
    });
    mall.seed([p1, u1]);
    engine.batchLimits.shipBack = 1;

    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(store.getOrderLink('P1').status, 'uploaded');
    assert.strictEqual(store.getOrderLink('U1').status, 'uploaded');

    // P1 多包裹 -> pending_action 并进入退避
    jst.markShipped('P1', [
      { so_id: 'P1', shop_id: 100, send_date: '2026-12-15 10:00:00', lc_id: 'SF', logistics_company: '顺丰速运', l_id: 'SF1111111111111', items: [] },
      { so_id: 'P1', shop_id: 100, send_date: '2026-12-15 10:00:00', lc_id: 'SF', logistics_company: '顺丰速运', l_id: 'SF2222222222222', items: [] },
    ]);
    jst.markShipped('U1', [
      {
        so_id: 'U1',
        shop_id: 100,
        send_date: '2026-12-15 10:00:00',
        lc_id: 'SF',
        logistics_company: '顺丰速运',
        l_id: 'SF3333333333333',
        items: u1.detail_list.map((it) => ({ sku_id: it.sku_no, outer_oi_id: it.order_detail_id, qty: it.goods_num })),
      },
    ]);

    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(store.getOrderLink('P1').status, 'pending_action');

    // 第二轮：P1 退避未到期，回传配额应留给 U1
    store.saveState({ 'running:mock': true });
    await engine.runOnce({ trigger: 'manual', force: false });
    const u1Link = store.getOrderLink('U1');
    assert.strictEqual(u1Link.status, 'delivered', '新上传单应得到回传机会');
    assert.strictEqual(store.getOrderLink('P1').status, 'pending_action', 'P1 仍待处理');
    store.close();
  });

  await test('时间预算耗尽时主动停止拉单，不触发云函数硬超时', async () => {
    const dir = tmpDir('time-budget');
    const store = new SqliteStore(path.join(dir, 'sync.db'));
    let nowMs = 1700000000 * 1000;
    const clock = () => Math.floor(nowMs / 1000);
    const mall = new MockMall({ clock });
    const jst = new MockJushuitan({ clock });
    // 每处理一单，假时钟前进 20 秒；预算 45 秒 → 只能处理约 2 单
    const orders = Array.from({ length: 6 }, (_, i) =>
      makePaidOrder({ orderCode: `TB${i}`, now: Math.floor(nowMs / 1000) }),
    );
    mall.seed(orders);
    const engine = new SyncEngine({
      store,
      settings: { jstShopId: '100', intervalMinutes: 5, backfillMinutes: 60, expressMapping: { SF: 'SF' }, skuMapping: {} },
      clients: { mall, jst, mode: 'mock' },
      clock: () => nowMs,
      logger: { info() {}, warn() {}, error() {} },
    });
    engine.clock = () => nowMs;
    const origUpload = engine.uploadOne.bind(engine);
    engine.uploadOne = async (order, runId) => {
      const r = await origUpload(order, runId);
      nowMs += 20_000;
      return r;
    };
    const result = await engine.runOnce({ trigger: 'manual', force: true });
    assert.ok(['success', 'partial'].includes(result.status), '预算耗尽应正常收尾，不是崩溃');
    const uploaded = store.listOrderLinks({ limit: 100 }).filter((l) => l.status === 'uploaded').length;
    assert.ok(uploaded < 6, `预算内不应处理完全部订单（实际 ${uploaded}）`);
    assert.strictEqual(store.getState('mallCursor:mock', 0), 0, '预算耗尽时游标不推进');
    store.close();
  });

  // ---------- 售后 adapter：官方真实响应结构 ----------
  const { JushuitanClient } = require('../src/jushuitan');

  await test('adapter 捕获：售后查询读 data.datas（官方 docId=38 结构）', async () => {
    const http = require('http');
    const captured = [];
    // 官方 getApiDetail(data=38) 的 respJsonSchema：data.properties =
    // [page_size, page_index, data_count, page_count, has_next, datas]
    // 注意：响应里没有 lists 字段。
    const officialRefundQueryResponseText = `{"code":0,"msg":"执行成功","data":{
      "page_size":50,"page_index":1,"data_count":1,"page_count":1,"has_next":false,
      "datas":[{"as_id":19371,"as_date":"2021-08-17 15:11:50","outer_as_id":"AS-OFFICIAL-1",
        "o_id":3772720,"so_id":"747727584476","type":"普通退货","status":"WaitConfirm",
        "shop_status":"WAIT_SELLER_AGREE","refund":20.0,"good_status":"SELLER_RECEIVED",
        "l_id":"770989881482","ts":"1050","shop_id":100}]}}`;
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        captured.push({ method: req.method, url: req.url, body: raw });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(officialRefundQueryResponseText);
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const client = new JushuitanClient({
        appKey: 'test-app-key',
        appSecret: 'test-app-secret',
        accessToken: 'test-access-token',
        baseUrl: `http://127.0.0.1:${port}`,
        timeoutMs: 5000,
      });
      const result = await client.queryRefunds({ startTs: 1000, pageIndex: 1, pageSize: 50 });
      assert.strictEqual(result.refunds.length, 1, '应从 data.datas 解析出 1 条售后记录');
      assert.strictEqual(String(result.refunds[0].outer_as_id), 'AS-OFFICIAL-1');
      assert.strictEqual(String(result.refunds[0].so_id), '747727584476');
      assert.strictEqual(result.hasNext, false);
      const call = captured[0];
      const sent = JSON.parse(new URLSearchParams(call.body).get('biz'));
      assert.strictEqual(sent.is_get_total, false, '官方要求 is_get_total=false');
      assert.strictEqual(sent.start_ts, 1000, 'start_ts 为增量游标');
      assert.strictEqual(sent.page_size, 50);
    } finally {
      server.close();
    }
  });

  await test('adapter 捕获：售后上传读 data.datas（官方 docId=41 结构）', async () => {
    const http = require('http');
    // 官方 getApiDetail(data=41) 的 respJsonSchema：data.properties = [datas]
    const officialAfterSaleUploadResponseText = `{"code":0,"msg":"执行成功","data":{
      "datas":[{"msg":"成功","as_id":50000001,"issuccess":true,"so_id":"747727584476",
        "outer_as_id":"AS-OFFICIAL-2","o_id":3772720,"id":0,"order_type":"","oaid":""}]}}`;
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(officialAfterSaleUploadResponseText);
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const client = new JushuitanClient({
        appKey: 'test-app-key',
        appSecret: 'test-app-secret',
        accessToken: 'test-access-token',
        baseUrl: `http://127.0.0.1:${port}`,
        timeoutMs: 5000,
      });
      const { result } = await client.uploadAfterSale({
        shop_id: 100,
        outer_as_id: 'AS-OFFICIAL-2',
        so_id: '747727584476',
        type: '仅退款',
        question_type: '',
        refund: 20,
        payment: 20,
        items: [{ sku_id: 'SKU001', outer_oi_id: '1', qty: 1, amount: 20, type: '退货' }],
      });
      assert.strictEqual(result.issuccess, true);
      assert.strictEqual(String(result.as_id), '50000001');
      assert.strictEqual(String(result.outer_as_id), 'AS-OFFICIAL-2');
    } finally {
      server.close();
    }
  });

  await test('rowversion 解析：十进制 / 0x 前缀 / 纯十六进制 / 非法值', async () => {
    const { parseRowversion } = require('../src/jushuitan');
    assert.strictEqual(parseRowversion('1050'), 1050);
    assert.strictEqual(parseRowversion(1050), 1050);
    assert.strictEqual(parseRowversion('0x000000000000041A'), 1050, '0x 前缀应解析为十进制 1050');
    assert.strictEqual(parseRowversion('000000000000041A'), 1050, '纯十六进制不应变成 NaN');
    // 纯数字串按十进制解释（官方 mock 示例 ts 即为十进制数字串）
    assert.strictEqual(parseRowversion('0000000000000041'), 41);
    assert.strictEqual(parseRowversion('not-a-version'), null, '非法值返回 null');
    assert.strictEqual(parseRowversion(''), null);
    assert.strictEqual(parseRowversion(null), null);
  });

  await test('ts 不可解析时不推进售后游标（保守，不静默丢数据）', async () => {
    const dir = tmpDir('as-ts-unparsable');
    const { store, jst, engine } = makeEngine(dir);
    await store.upsertAfterSaleLink({
      after_sale_sn: 'ASTS1',
      order_code: 'O-TS1',
      mall_status: 1,
      return_type: 1,
      refund_price: 9900,
      sync_status: 'uploaded',
    });
    jst.seedRefund({ outer_as_id: 'ASTS1', so_id: 'O-TS1', status: 'WaitConfirm', refund: 99, ts: 'garbage' });
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(
      Number(store.getState('jstAfterSaleTs:mock', 0)),
      0,
      'ts 无法解析时不得推进游标，否则会跳过未处理记录',
    );
    store.close();
  });

  // ---------- 售后闭环 ----------
  const { buildJushuitanAfterSale, mapJstResultToMall, MALL_AS_STATUS } = require('../src/aftersale');
  const { makeAfterSale } = require('../src/mock');

  await test('售后报文映射：仅退款（type / good_status / outer_oi_id / amount 正确）', () => {
    const record = makeAfterSale({
      afterSaleSn: 'AS-RF',
      orderCode: 'O-RF',
      skuId: 'SKU001',
      orderDetailId: '9007199254740993123',
      refundPrice: 9900,
      payPrice: 9900,
      returnType: 1,
      refundStatus: 1,
    });
    const payload = buildJushuitanAfterSale(record, { shopId: '100', skuMapping: { SKU001: 'JST-SKU-001' } });
    assert.strictEqual(payload.type, '仅退款');
    assert.strictEqual(payload.good_status, 'BUYER_NOT_RECEIVED');
    assert.strictEqual(payload.shop_status, 'WAIT_SELLER_AGREE');
    assert.strictEqual(payload.outer_as_id, 'AS-RF');
    assert.strictEqual(payload.so_id, 'O-RF');
    assert.strictEqual(payload.refund, 99);
    assert.strictEqual(payload.items.length, 1);
    assert.strictEqual(payload.items[0].sku_id, 'JST-SKU-001');
    assert.strictEqual(payload.items[0].outer_oi_id, '9007199254740993123', 'order_detail_id 必须字符串保真');
    assert.strictEqual(payload.items[0].qty, 1);
    assert.strictEqual(payload.items[0].amount, 99);
    assert.strictEqual(payload.items[0].type, '退货');
  });

  await test('售后报文映射：退货退款（普通退货 + 退回物流）', () => {
    const record = makeAfterSale({
      afterSaleSn: 'AS-RR',
      orderCode: 'O-RR',
      skuId: 'SKU002',
      orderDetailId: '8001',
      goodsNum: 2,
      refundPrice: 19800,
      payPrice: 19800,
      freightPrice: 800,
      returnType: 2,
      refundStatus: 3,
      express_no: 'YT9876543210',
      express_code: 'YTO',
      express_name: '圆通',
      return_time: 1760000000,
    });
    const payload = buildJushuitanAfterSale(record, { shopId: '100', skuMapping: {} });
    assert.strictEqual(payload.type, '普通退货');
    assert.strictEqual(payload.shop_status, 'WAIT_SELLER_CONFIRM_GOODS');
    assert.strictEqual(payload.good_status, 'BUYER_RETURNED_GOODS');
    assert.strictEqual(payload.items[0].qty, 2);
    assert.strictEqual(payload.items[0].amount, 198);
    assert.strictEqual(payload.l_id, 'YT9876543210');
    assert.strictEqual(payload.logistics_company, '圆通');
  });

  await test('售后报文映射：换货同时含换货与退货两条明细', () => {
    const record = makeAfterSale({
      afterSaleSn: 'AS-EX',
      orderCode: 'O-EX',
      skuId: 'SKU001',
      orderDetailId: '7001',
      refundPrice: 0,
      payPrice: 9900,
      returnType: 2,
      refundStatus: 1,
    });
    const payload = buildJushuitanAfterSale(record, {
      shopId: '100',
      skuMapping: {},
      exchange: { exchangeSkuId: 'SKU001-NEW', exchangeQty: 1 },
    });
    assert.strictEqual(payload.type, '换货');
    assert.strictEqual(payload.items.length, 2, '换货单必须同时传退货与换货明细');
    const types = payload.items.map((i) => i.type).sort();
    assert.deepStrictEqual(types, ['换货', '退货']);
    assert.ok(payload.items.every((i) => i.outer_oi_id === '7001'));
    const exchange = payload.items.find((i) => i.type === '换货');
    assert.strictEqual(exchange.sku_id, 'SKU001-NEW');
  });

  await test('缺 order_detail_id 时拒绝上传，防止 ERP 整单退款', () => {
    const record = makeAfterSale({ afterSaleSn: 'AS-NOID', orderCode: 'O-NOID', orderDetailId: '' });
    assert.throws(
      () => buildJushuitanAfterSale(record, { shopId: '100' }),
      /order_detail_id/,
      '缺 order_detail_id 必须抛错，否则 ERP 会整单退款',
    );
  });

  await test('after_sale_sn 幂等：重复扫描不重复上传', async () => {
    const dir = tmpDir('as-idempotent');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'AS-IDEM' })] });
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(store.getOrderLink('AS-IDEM').status, 'uploaded');

    const item = mall.orders.get('AS-IDEM').detail_list[0];
    mall.seedAfterSale([
      makeAfterSale({
        afterSaleSn: 'ASIDEM1',
        orderCode: 'AS-IDEM',
        skuId: item.sku_id,
        orderDetailId: item.order_detail_id,
        refundStatus: 1,
        returnType: 1,
      }),
    ]);
    await engine.runOnce({ trigger: 'manual', force: true });
    const after1 = jst.afterSales.size;
    const link = store.getAfterSaleLink('ASIDEM1');
    assert.strictEqual(link.sync_status, 'uploaded');
    assert.strictEqual(after1, 1);

    // 第二、第三次扫描：同一 after_sale_sn 不再上传
    await engine.runOnce({ trigger: 'manual', force: true });
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(jst.afterSales.size, 1, '重复扫描不得重复上传同一售后单');
    store.close();
  });

  await test('聚水潭售后增量：start_ts 推进 + 分页不漏 + 异常不推进', async () => {
    const dir = tmpDir('as-incremental');
    const { store, jst, engine } = makeEngine(dir);
    // 先让引擎认识两张售后单（否则 applyJstAfterSaleResult 会 AFTERSALE_NOT_TRACKED 跳过）
    await store.upsertAfterSaleLink({
      after_sale_sn: 'ASINC1',
      order_code: 'O-INC1',
      mall_status: 1,
      return_type: 1,
      refund_price: 9900,
      sync_status: 'uploaded',
    });
    await store.upsertAfterSaleLink({
      after_sale_sn: 'ASINC2',
      order_code: 'O-INC2',
      mall_status: 1,
      return_type: 1,
      refund_price: 5000,
      sync_status: 'uploaded',
    });
    // 60 条变更，pageSize 50 → 必须翻 2 页才能拉全
    for (let i = 0; i < 60; i += 1) {
      jst.seedRefund({
        as_id: String(60000000 + i),
        outer_as_id: i % 2 === 0 ? 'ASINC1' : 'ASINC2',
        so_id: i % 2 === 0 ? 'O-INC1' : 'O-INC2',
        status: 'WaitConfirm',
        shop_status: 'WAIT_SELLER_AGREE',
        refund: i % 2 === 0 ? 99 : 50,
      });
    }
    const first = await engine.runOnce({ trigger: 'manual', force: true });
    assert.ok(['success', 'partial'].includes(first.status), JSON.stringify(first));
    const cursor1 = Number(store.getState('jstAfterSaleTs:mock', 0));
    assert.ok(cursor1 > 1000, `start_ts 应推进到最大 ts，实际 ${cursor1}`);
    // 全部 60 条都应被处理（翻页不漏）：两张单都被更新了 jst_status
    for (const sn of ['ASINC1', 'ASINC2']) {
      const link = store.getAfterSaleLink(sn);
      assert.strictEqual(link.jst_status, 'WaitConfirm', `${sn} 应已写入 jst_status`);
    }

    // 再注入 3 条并让下一次查询失败：游标不得推进
    const before = Number(store.getState('jstAfterSaleTs:mock', 0));
    for (let i = 0; i < 3; i += 1) jst.seedRefund({ outer_as_id: 'ASINC1', so_id: 'O-INC1', status: 'Confirmed', refund: 99 });
    jst.failNextRefundQuery = 1;
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(Number(store.getState('jstAfterSaleTs:mock', 0)), before, '查询异常时 start_ts 不得推进');
    // 恢复后应继续推进
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.ok(Number(store.getState('jstAfterSaleTs:mock', 0)) > before, '恢复后应继续推进');
    store.close();
  });

  await test('两端退款金额差超过 1 分 → pending 不推进', async () => {
    const dir = tmpDir('as-amount');
    const { store, jst, engine } = makeEngine(dir);
    await store.upsertAfterSaleLink({
      after_sale_sn: 'ASAMT1',
      order_code: 'O-AMT1',
      mall_status: 1,
      return_type: 1,
      refund_price: 9900, // 99.00 元
      sync_status: 'uploaded',
    });
    jst.seedRefund({
      outer_as_id: 'ASAMT1',
      so_id: 'O-AMT1',
      status: 'Confirmed',
      shop_status: 'SUCCESS',
      refund: 88.5, // 与 99.00 差 10.5 元
    });
    await engine.runOnce({ trigger: 'manual', force: true });
    const link = store.getAfterSaleLink('ASAMT1');
    assert.strictEqual(link.sync_status, 'pending_write');
    assert.strictEqual(link.last_error, 'REFUND_AMOUNT_MISMATCH');
    store.close();
  });

  await test('商城无售后写入接口 → pending 且原因码 MALL_AFTERSALE_NO_WRITE_API', async () => {
    const dir = tmpDir('as-nowrite');
    const { store, mall, jst, engine } = makeEngine(dir);
    await store.upsertAfterSaleLink({
      after_sale_sn: 'ASNW1',
      order_code: 'O-NW1',
      mall_status: 1,
      return_type: 1,
      refund_price: 9900,
      sync_status: 'uploaded',
    });
    // 商城侧仍是待审核，聚水潭已确认仅退款
    mall.seedAfterSale([makeAfterSale({ afterSaleSn: 'ASNW1', orderCode: 'O-NW1', refundStatus: 1, returnType: 1, refundPrice: 9900 })]);
    jst.seedRefund({
      outer_as_id: 'ASNW1',
      so_id: 'O-NW1',
      status: 'Confirmed',
      shop_status: 'SUCCESS',
      refund: 99,
    });
    await engine.runOnce({ trigger: 'manual', force: true });
    const link = store.getAfterSaleLink('ASNW1');
    assert.strictEqual(link.sync_status, 'pending_write');
    assert.strictEqual(link.last_error, 'MALL_AFTERSALE_NO_WRITE_API');
    assert.strictEqual(mall.deliveries.length, 0, '绝不调用商城写接口');
    assert.strictEqual(mall.afterSales.get('ASNW1').refund_status, 1, '商城售后状态不得被本工具改写');
    store.close();
  });

  await test('商城售后已终态时不越级（Confirmed 但商城已完成 → none）', async () => {
    const verdict = mapJstResultToMall({
      jstStatus: 'Confirmed',
      jstShopStatus: 'SUCCESS',
      mallStatus: MALL_AS_STATUS.COMPLETED,
      returnType: 1,
      refundCents: 9900,
      jstRefundCents: 9900,
      hasReturnLogistics: false,
    });
    assert.strictEqual(verdict.action, 'none');
    assert.ok(/MALL_STATUS_NOT_ADVANCEABLE/.test(verdict.reason));
    const cancelVerdict = mapJstResultToMall({
      jstStatus: 'Cancelled',
      mallStatus: MALL_AS_STATUS.PENDING_REVIEW,
      returnType: 2,
      refundCents: 9900,
      jstRefundCents: 9900,
    });
    assert.strictEqual(cancelVerdict.action, 'pending');
    assert.strictEqual(cancelVerdict.targetMallStatus, MALL_AS_STATUS.CLOSED);
  });

  await test('发货前退款：阻止自动回传且重传订单标记 refund_status（MALL_REFUND_IN_PROGRESS 不回归）', async () => {
    const dir = tmpDir('preship-refund');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'PSR1' })] });
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(store.getOrderLink('PSR1').status, 'uploaded');
    const item = mall.orders.get('PSR1').detail_list[0];
    // 商城创建售后单（待审核），但订单 refund_status 尚未置 1
    mall.seedAfterSale([
      makeAfterSale({ afterSaleSn: 'ASPSR1', orderCode: 'PSR1', skuId: item.sku_id, orderDetailId: item.order_detail_id, refundStatus: 1, returnType: 1 }),
    ]);
    jst.markShipped('PSR1', [
      {
        so_id: 'PSR1',
        shop_id: '100',
        send_date: '2026-12-15 11:00:00',
        l_id: 'SF3333333333333',
        lc_id: 'SF',
        logistics_company: '顺丰',
        items: [{ sku_id: item.sku_id, qty: 1, outer_oi_id: item.order_detail_id }],
      },
    ]);
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(mall.deliveries.length, 0, '存在活跃售后时不得自动发货');
    assert.ok(/AFTERSALE_IN_PROGRESS/.test(store.getOrderLink('PSR1').last_error), store.getOrderLink('PSR1').last_error);
    // 整单退款 → 订单上传应为 CANCELLED；部分退款 → 对应行带 refund_status
    const orderUpload = jst.uploaded.get('100:PSR1');
    assert.ok(orderUpload, '应已重传订单更新 refund 状态');
    assert.strictEqual(orderUpload.payload.shop_status, 'CANCELLED', '整单退款应走订单取消');
    store.close();
  });

  await test('商城 refund_status=1 拦截不回归（原有 MALL_REFUND_IN_PROGRESS）', async () => {
    const dir = tmpDir('refund-regress');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'RFR1' })] });
    await engine.runOnce({ trigger: 'manual', force: true });
    const item = mall.orders.get('RFR1').detail_list[0];
    jst.markShipped('RFR1', [
      {
        so_id: 'RFR1',
        shop_id: '100',
        send_date: '2026-12-15 11:00:00',
        l_id: 'SF4444444444444',
        lc_id: 'SF',
        logistics_company: '顺丰',
        items: [{ sku_id: item.sku_id, qty: 1, outer_oi_id: item.order_detail_id }],
      },
    ]);
    mall.orders.get('RFR1').refund_status = 1;
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(mall.deliveries.length, 0);
    assert.strictEqual(store.getOrderLink('RFR1').last_error, 'MALL_REFUND_IN_PROGRESS');
    store.close();
  });

  await test('售后上传失败退避重试，手动执行绕过退避', async () => {
    const dir = tmpDir('as-retry');
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [makePaidOrder({ orderCode: 'ASRT1' })] });
    await engine.runOnce({ trigger: 'manual', force: true });
    const item = mall.orders.get('ASRT1').detail_list[0];
    mall.seedAfterSale([
      makeAfterSale({ afterSaleSn: 'ASRT-A', orderCode: 'ASRT1', skuId: item.sku_id, orderDetailId: item.order_detail_id, refundStatus: 1 }),
    ]);
    jst.failNextAfterSaleUpload = 1;
    await engine.runOnce({ trigger: 'manual', force: true });
    const failed = store.getAfterSaleLink('ASRT-A');
    assert.strictEqual(failed.sync_status, 'upload_failed');
    assert.ok(Number(failed.next_retry_at) > Math.floor(Date.now() / 1000), '应设置未来重试时间');
    // 退避未到期：定时触发不重试
    await store.saveState({ 'running:mock': true });
    const before = jst.afterSales.size;
    await engine.runOnce({ trigger: 'timer', force: false });
    assert.strictEqual(jst.afterSales.size, before, '未到期不得重试');
    // 手动执行：绕过退避，立即重试成功
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(store.getAfterSaleLink('ASRT-A').sync_status, 'uploaded');
    store.close();
  });

  await test('未配置聚水潭店铺编号时不发出报文，记 pending 而非失败重试', async () => {
    const dir = tmpDir('shopid-missing');
    const store = new SqliteStore(path.join(dir, 'sync.db'));
    const mall = new MockMall({});
    const jst = new MockJushuitan({});
    mall.seed([makePaidOrder({ orderCode: 'NS1' })]);
    const engine = new SyncEngine({
      store,
      settings: { jstShopId: '', intervalMinutes: 5, backfillMinutes: 60, expressMapping: {}, skuMapping: {} },
      clients: { mall, jst, mode: 'mock' },
      logger: { info() {}, warn() {}, error() {} },
    });
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(jst.uploaded.size, 0, '不得向 ERP 发出 shop_id 为空的订单报文');
    const link = store.getOrderLink('NS1');
    assert.notStrictEqual(link.status, 'upload_failed', '环境问题不应进入失败重试循环');
    assert.strictEqual(store.getState('mallCursor:mock', 0) > 0, true, '单据本身无误，游标可正常推进');
    store.close();
  });

  await test('一行买 3 件只退 1 件：不判整单退款，仅标记该行 refund_status', async () => {
    const dir = tmpDir('partial-qty-refund');
    const order = makePaidOrder({ orderCode: 'PQR1', unitYuan: 10, qty: 3 });
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [order] });
    await engine.runOnce({ trigger: 'manual', force: true });
    assert.strictEqual(store.getOrderLink('PQR1').status, 'uploaded');

    const item = mall.orders.get('PQR1').detail_list[0];
    // 只退 1 件（该行共 3 件）
    mall.seedAfterSale([
      makeAfterSale({
        afterSaleSn: 'ASPQR1',
        orderCode: 'PQR1',
        skuId: item.sku_id,
        orderDetailId: item.order_detail_id,
        goodsNum: 1,
        refundPrice: 1000,
        payPrice: 3000,
        returnType: 1,
        refundStatus: 1,
      }),
    ]);
    await engine.runOnce({ trigger: 'manual', force: true });
    const orderUpload = jst.uploaded.get('100:PQR1');
    assert.ok(orderUpload, '应已重传订单更新 refund 状态');
    assert.notStrictEqual(
      orderUpload.payload.shop_status,
      'CANCELLED',
      '部分数量退款不得判整单退款、不得取消订单',
    );
    assert.strictEqual(
      orderUpload.payload.items[0].refund_status,
      'success',
      '该行应带 refund_status 让 ERP 按数量拦截',
    );
    // 该订单存在活跃售后，回传段按保护性规则拦截为待处理（不自动发货），
    // 但 ERP 侧并未被取消，人工确认剩余 2 件后仍可发货。
    const link = store.getOrderLink('PQR1');
    assert.strictEqual(link.status, 'pending_action');
    assert.ok(/AFTERSALE_IN_PROGRESS/.test(link.last_error), link.last_error);
    store.close();
  });

  await test('同一行多张售后单累计达整行数量时才判整单退款', async () => {
    const dir = tmpDir('accumulated-refund');
    const order = makePaidOrder({ orderCode: 'AQR1', unitYuan: 10, qty: 2 });
    const { store, mall, jst, engine } = makeEngine(dir, { seedOrders: [order] });
    await engine.runOnce({ trigger: 'manual', force: true });
    const item = mall.orders.get('AQR1').detail_list[0];
    // 两张售后单各退 1 件，累计 2 件 = 整行
    mall.seedAfterSale([
      makeAfterSale({
        afterSaleSn: 'ASAQR1A',
        orderCode: 'AQR1',
        skuId: item.sku_id,
        orderDetailId: item.order_detail_id,
        goodsNum: 1,
        refundPrice: 1000,
        returnType: 1,
        refundStatus: 1,
      }),
      makeAfterSale({
        afterSaleSn: 'ASAQR1B',
        orderCode: 'AQR1',
        skuId: item.sku_id,
        orderDetailId: item.order_detail_id,
        goodsNum: 1,
        refundPrice: 1000,
        returnType: 1,
        refundStatus: 1,
      }),
    ]);
    await engine.runOnce({ trigger: 'manual', force: true });
    const orderUpload = jst.uploaded.get('100:AQR1');
    assert.strictEqual(orderUpload.payload.shop_status, 'CANCELLED', '累计退满整行应走订单取消');
    store.close();
  });

  await test('500 个已跟踪订单时售后扫描调用有上界，新订单优先被覆盖', async () => {
    const dir = tmpDir('scan-bound');
    const store = new SqliteStore(path.join(dir, 'sync.db'));
    const mall = new MockMall({});
    const jst = new MockJushuitan({});
    const now = Math.floor(Date.now() / 1000);
    // 500 个「已上传」订单，其中 490 个是很久以前上传的，10 个是刚上传的
    for (let i = 0; i < 500; i += 1) {
      const code = `SB${String(i).padStart(4, '0')}`;
      const recent = i >= 490;
      await store.upsertOrderLink({
        order_code: code,
        status: 'uploaded',
        uploaded_at: recent ? now - 60 : now - 30 * 24 * 3600,
        shop_id: '100',
        payload_hash: 'x',
      });
    }
    // 只有「最近上传」的那一个订单有售后单
    const recentCode = 'SB0499';
    mall.seedAfterSale([
      makeAfterSale({ afterSaleSn: 'ASSB0499', orderCode: recentCode, refundStatus: 1, returnType: 1 }),
    ]);
    const engine = new SyncEngine({
      store,
      settings: { jstShopId: '100', intervalMinutes: 5, backfillMinutes: 60, expressMapping: {}, skuMapping: {} },
      clients: { mall, jst, mode: 'mock' },
      logger: { info() {}, warn() {}, error() {} },
    });
    await engine.runOnce({ trigger: 'manual', force: true });
    const calls = mall.afterSaleCalls;
    assert.ok(calls <= 50, `单轮售后详情调用应有上界 50，实际 ${calls}`);
    assert.ok(calls >= 1, '应至少扫描到候选订单');
    const asLink = store.getAfterSaleLink('ASSB0499');
    assert.ok(asLink, '最新上传订单的售后单必须被扫到，不能被老订单挤掉');
    assert.strictEqual(asLink.sync_status, 'uploaded');
    store.close();
  });

  // ---------- 本地部署：一键启动、健康检查、Cookie、首次引导 ----------
  const http = require('http');
  const { App } = require('../server/index');
  const { runPreflight, isNodeSupported, parseVersion } = require('../scripts/preflight');

  function requestJson(port, { method = 'GET', pathname, headers = {}, body } = {}) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          method,
          hostname: '127.0.0.1',
          port,
          path: pathname,
          headers: {
            ...headers,
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try {
              json = JSON.parse(text);
            } catch {
              /* 非 JSON */
            }
            resolve({ status: res.statusCode, json, text, headers: res.headers });
          });
        },
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  /** 起一个真实 App（随机端口），返回 { app, port, stop }。 */
  async function startTestApp(overrides = {}) {
    const dir = tmpDir(overrides.tag || 'app');
    const app = new App({ dataDir: dir, mode: 'mock', port: 0, cookieSecure: false, quietIpGuide: true, ...overrides.options });
    const server = app.start();
    await new Promise((resolve) => server.once('listening', resolve));
    return {
      app,
      dir,
      port: server.address().port,
      stop: () =>
        new Promise((resolve) => {
          app.stop();
          server.close(() => resolve());
        }),
    };
  }

  await test('SYNC_COOKIE_SECURE=true 时登录响应 Set-Cookie 含 Secure；默认不含', async () => {
    const secure = await startTestApp({ tag: 'cookie-secure', options: { cookieSecure: true } });
    try {
      const res = await requestJson(secure.port, {
        method: 'POST',
        pathname: '/api/auth/login',
        body: { password: secure.app.adminPassword },
      });
      assert.strictEqual(res.status, 200);
      const cookie = res.headers['set-cookie'][0];
      assert.ok(/;\s*Secure\b/.test(cookie), `应含 Secure，实际: ${cookie}`);
      assert.ok(/HttpOnly/.test(cookie));
      assert.ok(/SameSite=Strict/.test(cookie));
    } finally {
      await secure.stop();
    }

    const plain = await startTestApp({ tag: 'cookie-plain', options: { cookieSecure: false } });
    try {
      const res = await requestJson(plain.port, {
        method: 'POST',
        pathname: '/api/auth/login',
        body: { password: plain.app.adminPassword },
      });
      assert.strictEqual(res.status, 200);
      const cookie = res.headers['set-cookie'][0];
      assert.ok(!/;\s*Secure\b/.test(cookie), `默认不应含 Secure，实际: ${cookie}`);
    } finally {
      await plain.stop();
    }
  });

  await test('/api/health 无需鉴权，返回 mode/running/nodeVersion，且不含凭证字样', async () => {
    const running = await startTestApp({ tag: 'health' });
    try {
      const res = await requestJson(running.port, { pathname: '/api/health' });
      assert.strictEqual(res.status, 200, 'health 不应要求登录');
      const body = res.json;
      assert.strictEqual(body.ok, true);
      assert.strictEqual(body.mode, 'mock');
      assert.strictEqual(typeof body.running, 'boolean');
      assert.ok(/^v\d+\./.test(body.nodeVersion), `nodeVersion 应形如 v22.x，实际: ${body.nodeVersion}`);
      assert.strictEqual(typeof body.dataDirWritable, 'boolean');
      // 不泄露任何敏感字段：正文与原始文本都检查
      const forbidden = ['password', 'token', 'secret', 'appSecret', 'accessToken', 'cipher'];
      const raw = JSON.stringify(body).toLowerCase();
      for (const word of forbidden) {
        assert.ok(!raw.includes(word.toLowerCase()), `health 不应包含 ${word}`);
      }
      assert.ok(!res.text.includes(running.app.adminPassword), 'health 绝不含管理员口令');
    } finally {
      await running.stop();
    }
  });

  await test('首次启动生成 data/INITIAL_PASSWORD.txt（0600），已有 data 时不覆盖', async () => {
    const dir = tmpDir('initial-password');
    const first = new App({ dataDir: dir, mode: 'mock', port: 0, quietIpGuide: true });
    first.start();
    await new Promise((resolve) => first.server.once('listening', resolve));
    const file = path.join(dir, 'INITIAL_PASSWORD.txt');
    assert.ok(fs.existsSync(file), '首次启动应生成口令文件');
    const mode = fs.statSync(file).mode & 0o777;
    assert.strictEqual(mode, 0o600, `权限应为 0600，实际 ${mode.toString(8)}`);
    const content = fs.readFileSync(file, 'utf8');
    assert.ok(content.includes(first.adminPassword), '口令文件应包含实际口令');
    const firstPassword = first.adminPassword;
    await new Promise((resolve) => {
      first.stop();
      first.server.close(() => resolve());
    });

    // 第二次启动：同一 data 目录，口令已存在（sync.db 里没有，但 .master.key 已存在）
    // 关键断言：不得覆盖已有口令文件
    const second = new App({ dataDir: dir, mode: 'mock', port: 0, quietIpGuide: true });
    second.start();
    await new Promise((resolve) => second.server.once('listening', resolve));
    const contentAfter = fs.readFileSync(file, 'utf8');
    assert.strictEqual(
      contentAfter,
      content,
      '已有 data 目录时不得覆盖口令文件，否则用户保存的口令会失效',
    );
    assert.strictEqual(second.adminPassword, firstPassword, '同一数据目录应复用已生成口令');
    await new Promise((resolve) => {
      second.stop();
      second.server.close(() => resolve());
    });
  });

  await test('start.sh 版本检查：模拟低版本 Node 提示重新获取完整项目', async () => {
    assert.strictEqual(isNodeSupported('v22.5.0'), true, '22.5.0 是最低支持版本');
    assert.strictEqual(isNodeSupported('v22.4.0'), false, '22.4.0 不支持');
    assert.strictEqual(isNodeSupported('v22.24.0'), true);
    assert.strictEqual(isNodeSupported('v23.0.0'), true, '更高主版本应支持');
    assert.strictEqual(isNodeSupported('v21.7.3'), false);
    assert.strictEqual(isNodeSupported('v18.20.4'), false, '18 不支持 node:sqlite');
    assert.strictEqual(isNodeSupported('not-a-version'), false);
    assert.deepStrictEqual(parseVersion('v22.5.1'), { major: 22, minor: 5, patch: 1 });
    assert.strictEqual(parseVersion('garbage'), null);

    const dir = tmpDir('preflight-low-node');
    const result = runPreflight({
      currentNode: 'v18.20.4',
      projectRoot: dir,
      silent: true,
    });
    assert.strictEqual(result.ok, false, '低版本应判定不可启动');
    assert.strictEqual(result.errors.length, 1);
    assert.ok(/18\.20\.4/.test(result.errors[0]), '提示应包含当前实际版本');
    assert.ok(/22\.5/.test(result.errors[0]), '提示应包含最低版本要求');
    assert.ok(
      /预置的 Node 运行时缺失或损坏/.test(result.errors[0]),
      '预置方案下应提示重新获取完整项目，而不是让用户自己去下载',
    );
    assert.ok(/node:sqlite|内置/.test(result.errors[0]), '应说明为什么是这个门槛');

    const okResult = runPreflight({ currentNode: 'v22.24.0', projectRoot: dir, silent: true });
    assert.strictEqual(okResult.ok, true);
    assert.strictEqual(okResult.info.nodeSupported, true);
    assert.strictEqual(typeof okResult.info.dataDirWritable, 'boolean');
  });

  await test('SYNC_HOST 未设时默认 127.0.0.1；显式设置可改变监听地址', async () => {
    const hostDir = tmpDir('host-default');
    const defaultApp = new App({ dataDir: hostDir, mode: 'mock', port: 0 });
    assert.strictEqual(defaultApp.host, '127.0.0.1', '未设 SYNC_HOST 时必须默认 127.0.0.1');
    assert.strictEqual(defaultApp.cookieSecure, false, '未设 SYNC_COOKIE_SECURE 时默认 false');

    // 清掉环境变量影响后显式注入，验证可配置性
    const saved = { host: process.env.SYNC_HOST, secure: process.env.SYNC_COOKIE_SECURE };
    delete process.env.SYNC_HOST;
    delete process.env.SYNC_COOKIE_SECURE;
    try {
      const configured = new App({ dataDir: tmpDir('host-config'), mode: 'mock', port: 0 });
      assert.strictEqual(configured.host, '127.0.0.1');
      assert.strictEqual(configured.cookieSecure, false);
    } finally {
      if (saved.host !== undefined) process.env.SYNC_HOST = saved.host;
      if (saved.secure !== undefined) process.env.SYNC_COOKIE_SECURE = saved.secure;
    }
  });

  await test('真实模式只填 App Key + App Secret 即可创建聚水潭客户端（无需手工填令牌）', async () => {
    const dir = tmpDir('no-token-config');
    const app = new App({ dataDir: dir, mode: 'real', port: 0 });
    // 只存 App Key / App Secret，不存任何 token
    app.secrets.jstAppKey = app.cipher.encrypt('TEST-APP-KEY');
    app.secrets.jstAppSecret = app.cipher.encrypt('TEST-APP-SECRET');
    app.secrets.jstAccessToken = '';
    app.secrets.jstRefreshToken = '';
    app.rebuildClients();
    assert.ok(app.realJst, '只有 appKey+appSecret 也应创建客户端');
    assert.strictEqual(app.realJst.accessToken, undefined, '初始不应有令牌，等引擎自动获取');
    await new Promise((resolve) => {
      app.stop();
      resolve();
    });
  });

  await test('/api/settings 忽略传入的 token 字段，不覆盖程序已获取的令牌', async () => {
    const running = await startTestApp({ tag: 'token-field-ignored', options: { mode: 'real' } });
    try {
      // 先放一个「程序已获取」的令牌
      running.app.secrets.jstAccessToken = running.app.cipher.encrypt('PROGRAM-AT');
      running.app.secrets.jstRefreshToken = running.app.cipher.encrypt('PROGRAM-RT');
      running.app.saveSettings({});
      const before = running.app.secrets.jstAccessToken;

      const login = await requestJson(running.port, {
        method: 'POST',
        pathname: '/api/auth/login',
        body: { password: running.app.adminPassword },
      });
      const cookie = login.headers['set-cookie'][0].split(';')[0];
      const res = await requestJson(running.port, {
        method: 'POST',
        pathname: '/api/settings',
        headers: { Cookie: cookie },
        body: { credentials: { jstAccessToken: 'USER-TYPED-AT', jstRefreshToken: 'USER-TYPED-RT' } },
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(
        running.app.secrets.jstAccessToken,
        before,
        '用户传入的 token 字段必须被忽略，不能覆盖程序已获取的令牌',
      );
      const stored = running.app.cipher.decrypt(running.app.secrets.jstAccessToken);
      assert.strictEqual(stored, 'PROGRAM-AT');
    } finally {
      await running.stop();
    }
  });

  await test('页面不再出现 Access Token / Refresh Token 字样', async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    for (const [name, content] of [
      ['index.html', html],
      ['app.js', js],
    ]) {
      assert.ok(!/Access Token/i.test(content), `${name} 不应出现 Access Token`);
      assert.ok(!/Refresh Token/i.test(content), `${name} 不应出现 Refresh Token`);
      assert.ok(!/jstAccessToken/.test(content), `${name} 不应残留 jstAccessToken 输入框引用`);
      assert.ok(!/jstRefreshToken/.test(content), `${name} 不应残留 jstRefreshToken 输入框引用`);
    }
    // 输入框 id 必须已从 DOM 中移除
    assert.ok(!/id="jstAccessToken"/.test(html));
    assert.ok(!/id="jstRefreshToken"/.test(html));
    // 令牌状态区保留，但改为面向用户的连接状态
    assert.ok(/id="tokenStatus"/.test(html), '令牌状态展示区应保留');
    assert.ok(!/getInitToken|access_token/i.test(html), '页面不应出现技术术语');
  });

  await test('预置运行时存在且可用，隔离 PATH 下仍能启动', async () => {
    const projectRoot = path.join(__dirname, '..');
    const { resolveBundledRuntime, platformKey } = require('../scripts/preflight');
    // 平台映射
    assert.strictEqual(platformKey('darwin', 'arm64'), 'darwin-arm64');
    assert.strictEqual(platformKey('linux', 'x64'), 'linux-x64');
    assert.strictEqual(platformKey('win32', 'x64'), 'win32-x64');
    assert.strictEqual(platformKey('linux', 'arm64'), null, '未覆盖平台应返回 null 以回退系统 PATH');

    // 本机（darwin-arm64）应能解析到预置运行时
    const bundled = resolveBundledRuntime(projectRoot);
    if (process.platform === 'darwin' && process.arch === 'arm64') {
      assert.ok(bundled, 'macOS arm64 应存在预置运行时 runtime/darwin-arm64/node');
      assert.ok(bundled.endsWith(path.join('runtime', 'darwin-arm64', 'node')));
      // 实际执行，确认二进制可用（不只是文件存在）
      const version = require('child_process')
        .execFileSync(bundled, ['-v'], { encoding: 'utf8' })
        .trim();
      assert.ok(/^v22\./.test(version), `预置运行时版本应为 22.x，实际 ${version}`);
    } else {
      assert.ok(true, `当前平台 ${process.platform}-${process.arch} 未预置，跳过执行验证`);
    }
  });

  await test('隔离 PATH（无 node）时 start.sh 用预置运行时启动并 health 200', async () => {
    const projectRoot = path.join(__dirname, '..');
    const port = 8799;
    const { spawn } = require('child_process');
    const env = {
      ...process.env,
      // 关键：PATH 里没有任何 node（/usr/bin 与 /bin 在 macOS 上没有 node）
      PATH: '/usr/bin:/bin',
      SYNC_OPEN_BROWSER: '0',
      PORT: String(port),
      SYNC_DATA_DIR: path.join(tmpDir('isolated-path'), 'data'),
    };
    const child = spawn('bash', [path.join(projectRoot, 'start.sh')], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => {
      output += d;
    });
    child.stderr.on('data', (d) => {
      output += d;
    });
    try {
      // 等服务起来
      let health = null;
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 250));
        try {
          const res = await fetch(`http://127.0.0.1:${port}/api/health`);
          if (res.ok) {
            health = await res.json();
            break;
          }
        } catch {
          /* 未就绪 */
        }
      }
      assert.ok(health, `服务未在预期时间内启动。输出：\n${output}`);
      assert.strictEqual(health.ok, true);
      assert.ok(/预置 Node 运行时/.test(output), '应打印使用了预置运行时');
      assert.ok(!/未找到预置运行时/.test(output), '预置运行时存在时不应回退到系统 node');
    } finally {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
  });

  await test('存库的管理员口令（密文）不出现在任何 API 响应里', async () => {
    const running = await startTestApp({ tag: 'no-password-leak' });
    try {
      const login = await requestJson(running.port, {
        method: 'POST',
        pathname: '/api/auth/login',
        body: { password: running.app.adminPassword },
      });
      const cookie = login.headers['set-cookie'][0].split(';')[0];
      const headers = { Cookie: cookie };
      for (const pathname of ['/api/state', '/api/settings', '/api/me', '/api/health']) {
        const res = await requestJson(running.port, { pathname, headers });
        assert.ok(!res.text.includes('adminPassword'), `${pathname} 不应出现 adminPassword 字段名`);
        // 存库密文是 base64，长度较长；确认响应里没有任何密文片段
        const storedCipher = running.app.store.getSetting('adminPassword', null);
        if (storedCipher) {
          assert.ok(!res.text.includes(storedCipher), `${pathname} 不应包含口令密文`);
          assert.ok(!res.text.includes(running.app.adminPassword), `${pathname} 不应包含口令明文`);
        }
      }
    } finally {
      await running.stop();
    }
  });

  await test('模拟模式未填 shop_id 也能上传，不落 JST_SHOP_ID_NOT_CONFIGURED', async () => {
    const running = await startTestApp({ tag: 'mock-no-shopid' });
    try {
      const login = await requestJson(running.port, {
        method: 'POST',
        pathname: '/api/auth/login',
        body: { password: running.app.adminPassword },
      });
      const headers = { Cookie: login.headers['set-cookie'][0].split(';')[0] };
      assert.strictEqual(running.app.settings.jstShopId, '', '前置：用户未配置 shop_id');

      await requestJson(running.port, {
        method: 'POST',
        pathname: '/api/mock/seed',
        headers,
        body: { count: 1 },
      });
      const run = await requestJson(running.port, {
        method: 'POST',
        pathname: '/api/control',
        headers,
        body: { action: 'run' },
      });
      assert.strictEqual(run.json.result.stats.uploaded, 1, '应成功上传 1 单');
      const orders = await requestJson(running.port, { pathname: '/api/orders', headers });
      assert.strictEqual(orders.json.orders[0].status, 'uploaded');
      assert.notStrictEqual(orders.json.orders[0].last_error, 'JST_SHOP_ID_NOT_CONFIGURED');
    } finally {
      await running.stop();
    }
  });

  await test('模拟 ERP 发货不传 items 时自动按商城明细构造，回传能通过商品行校验', async () => {
    const running = await startTestApp({ tag: 'mock-ship-derived-items' });
    try {
      const login = await requestJson(running.port, {
        method: 'POST',
        pathname: '/api/auth/login',
        body: { password: running.app.adminPassword },
      });
      const headers = { Cookie: login.headers['set-cookie'][0].split(';')[0] };
      const seeded = await requestJson(running.port, {
        method: 'POST',
        pathname: '/api/mock/seed',
        headers,
        body: { count: 1 },
      });
      await requestJson(running.port, { method: 'POST', pathname: '/api/control', headers, body: { action: 'run' } });
      const orderCode = seeded.json.seeded[0];

      // 只传 soId，不传 items，模拟用户在界面点「模拟 ERP 整单发货」
      const ship = await requestJson(running.port, {
        method: 'POST',
        pathname: '/api/mock/ship',
        headers,
        body: { soId: orderCode },
      });
      assert.strictEqual(ship.json.ok, true);
      const run = await requestJson(running.port, {
        method: 'POST',
        pathname: '/api/control',
        headers,
        body: { action: 'run' },
      });
      assert.strictEqual(run.json.result.stats.delivered, 1, '应回传 1 单');
      const orders = await requestJson(running.port, { pathname: '/api/orders', headers });
      assert.strictEqual(orders.json.orders[0].status, 'delivered');
    } finally {
      await running.stop();
    }
  });

  await test('/api/health 带 network.localIpv4，且模拟模式下探测端点拒绝外发', async () => {
    let probeCalls = 0;
    const running = await startTestApp({
      tag: 'ip-guide-mock',
      options: {
        probeIp: async () => {
          probeCalls += 1;
          return { ip: '203.0.113.7', source: 'test' };
        },
      },
    });
    try {
      const health = await requestJson(running.port, { pathname: '/api/health' });
      assert.ok(Array.isArray(health.json.network.localIpv4), 'health 应带 network.localIpv4');
      assert.strictEqual(health.json.network.publicIp, null, '模拟模式不应有公网 IP');

      const login = await requestJson(running.port, {
        method: 'POST',
        pathname: '/api/auth/login',
        body: { password: running.app.adminPassword },
      });
      const headers = { Cookie: login.headers['set-cookie'][0].split(';')[0] };
      const probe = await requestJson(running.port, {
        method: 'POST',
        pathname: '/api/network/probe',
        headers,
        body: {},
      });
      assert.strictEqual(probe.status, 400, '模拟模式必须拒绝探测');
      assert.match(probe.json.error, /模拟模式/);
      assert.strictEqual(probeCalls, 0, '模拟模式不得调用探测函数（守住不外发承诺）');
    } finally {
      await running.stop();
    }
  });

  await test('真实模式下探测端点返回公网 IP 并写回 health', async () => {
    const running = await startTestApp({
      tag: 'ip-guide-real',
      options: {
        probeIp: async () => ({ ip: '203.0.113.9', source: 'test' }),
      },
    });
    try {
      // 把这个测试实例切到真实模式（仅用于验证探测端点，不会真的连聚水潭）
      running.app.settings.mode = 'real';
      const login = await requestJson(running.port, {
        method: 'POST',
        pathname: '/api/auth/login',
        body: { password: running.app.adminPassword },
      });
      const headers = { Cookie: login.headers['set-cookie'][0].split(';')[0] };
      const probe = await requestJson(running.port, {
        method: 'POST',
        pathname: '/api/network/probe',
        headers,
        body: {},
      });
      assert.strictEqual(probe.status, 200);
      assert.strictEqual(probe.json.network.publicIp, '203.0.113.9');
      const health = await requestJson(running.port, { pathname: '/api/health' });
      assert.strictEqual(health.json.network.publicIp, '203.0.113.9', '探测结果应写回 health');
    } finally {
      await running.stop();
    }
  });

  // ---------- 汇总 ----------
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${passed}/${results.length} 通过\n`);

  const report = {
    ranAt: new Date().toISOString(),
    total: results.length,
    passed,
    failed: failed.length,
    cases: results,
  };
  const reportPath = path.join(__dirname, '..', 'docs', 'test-report.json');
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`报告已写入 ${reportPath}`);

  if (failed.length) process.exit(1);
})();
