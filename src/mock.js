/**
 * 模拟数据源。与真实客户端接口完全一致，但：
 * - 只在 settings.mode === 'mock' 时被实例化
 * - 数据只存在于内存（可选快照到 data/mock-state.json）
 * - 绝不发出任何网络请求
 *
 * 用途：独立验收「模拟订单往返、暂停与定时、重启续跑、重复运行、超时重试、
 * 部分发货/多包裹拦截」，全程不触碰真实订单与真实凭证。
 */

const fs = require('fs');
const path = require('path');

const CLOCK = () => Math.floor(Date.now() / 1000);

function makeItem(overrides = {}) {
  return {
    order_detail_id: String(overrides.order_detail_id || Math.floor(Math.random() * 1e12)),
    sku_id: String(overrides.sku_id || '100001'),
    spu_id: '200001',
    spec_desc: '默认规格',
    spu_no: 'SPU001',
    sku_no: 'SKU001',
    goods_name: '模拟商品',
    goods_num: 1,
    thumbnail: '',
    total_price: 0,
    goods_price: 0,
    coupon_price: 0,
    pay_price: 0,
    cid: '1',
    ...overrides,
  };
}

function makeOrder(overrides = {}) {
  const now = CLOCK();
  return {
    order_code: String(overrides.order_code || `MOCK${String(now).slice(-6)}`),
    parent_order_code: null,
    tenant_id: 'mock-tenant',
    type: 0,
    user_id: 'mock-user',
    customer_id: 'mock-customer',
    buyer_nick: null,
    status: 2,
    pay_status: 1,
    total_price: 0,
    coupon_price: 0,
    freight_price: 0,
    pay_price: 0,
    detail_list: [],
    express_no: null,
    express_name: null,
    express_type: 1,
    create_time: now - 120,
    update_time: now - 120,
    remark: '',
    finish_time: null,
    pay_time: now - 110,
    send_time: null,
    source: 1,
    cancel_remark: null,
    order_status_tag: null,
    close_time: null,
    pay_num: `MOCKPAY${Math.floor(Math.random() * 1e8)}`,
    refund_status: null,
    refund_failure_reasons: null,
    seller_comments: null,
    activity_id: null,
    ump_ext: null,
    order_address_info: {
      name: '模拟收货人',
      mobile: '13800000000',
      address: '模拟市模拟路 1 号',
      area_code: '110101',
      province: '北京市',
      city: '北京市',
      district: '东城区',
    },
    ...overrides,
  };
}

/**
 * 构造一条金额自洽的模拟订单（单位：元）。
 * total = unitYuan * qty；pay = total - couponYuan + freightYuan
 */
function makePaidOrder({ orderCode, unitYuan = 99, qty = 1, couponYuan = 0, freightYuan = 0, now = CLOCK(), ...rest } = {}) {
  const total = unitYuan * qty;
  const pay = total - couponYuan + freightYuan;
  const base = makeOrder({
    order_code: orderCode,
    create_time: now - 120,
    update_time: now - 120,
    pay_time: now - 110,
    total_price: total,
    coupon_price: couponYuan,
    freight_price: freightYuan,
    pay_price: pay,
    detail_list: [
      makeItem({
        goods_num: qty,
        total_price: total,
        goods_price: unitYuan,
        coupon_price: couponYuan,
        pay_price: total - couponYuan,
      }),
    ],
  });
  // rest 可覆盖任意业务字段（status/pay_status/express_type 等），
  // 但订单号与时间基准始终由本函数的显式入参控制
  return { ...base, ...rest, order_code: orderCode, create_time: now - 120, update_time: now - 120, pay_time: now - 110 };
}

class MockMall {
  constructor({ stateFile, clock = CLOCK } = {}) {
    this.clock = clock;
    this.stateFile = stateFile;
    this.orders = new Map();
    this.deliveries = [];
    this.afterSales = new Map();
    this.tokenCalls = 0;
    this.listCalls = 0;
    this.afterSaleCalls = 0;
    this.failNextList = 0;
    this.timeoutNextList = false;
    this.load();
  }

  load() {
    if (!this.stateFile || !fs.existsSync(this.stateFile)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      for (const o of raw.orders || []) this.orders.set(String(o.order_code), o);
      this.deliveries = raw.deliveries || [];
      for (const [k, v] of Object.entries(raw.afterSales || {})) this.afterSales.set(String(k), v);
    } catch {
      /* ignore corrupted snapshot */
    }
  }

  save() {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(
        this.stateFile,
        JSON.stringify(
          {
            orders: [...this.orders.values()],
            deliveries: this.deliveries,
            afterSales: Object.fromEntries(this.afterSales),
          },
          null,
          2,
        ),
      );
    } catch {
      /* ignore */
    }
  }

  reset() {
    this.orders.clear();
    this.deliveries = [];
    this.afterSales.clear();
    this.save();
  }

  seed(orders) {
    for (const o of orders) this.orders.set(String(o.order_code), o);
    this.save();
  }

  async getAccessToken() {
    this.tokenCalls += 1;
    return 'mock-access-token';
  }

  async listOrders({ startTime, endTime, statusList, expressType, currentIndex = 1, pageSize = 50 }) {
    this.listCalls += 1;
    if (this.timeoutNextList) {
      this.timeoutNextList = false;
      const err = new Error('模拟超时');
      err.name = 'TimeoutError';
      throw err;
    }
    if (this.failNextList > 0) {
      this.failNextList -= 1;
      const err = new Error('模拟服务端错误');
      err.name = 'ServerError';
      throw err;
    }
    const start = Number(startTime || 0);
    const end = Number(endTime || Math.floor(Date.now() / 1000));
    let list = [...this.orders.values()].filter((o) => {
      const t = Number(o.update_time);
      return t >= start && t <= end;
    });
    if (Array.isArray(statusList) && statusList.length) {
      list = list.filter((o) => statusList.includes(Number(o.status)));
    }
    if (expressType !== undefined) {
      list = list.filter((o) => Number(o.express_type) === Number(expressType));
    }
    list.sort((a, b) => Number(b.update_time) - Number(a.update_time));
    const page = list.slice((currentIndex - 1) * pageSize, currentIndex * pageSize);
    return { records: page, total: list.length, hasMore: currentIndex * pageSize < list.length };
  }

  async getOrderDetail(orderSn) {
    const o = this.orders.get(String(orderSn));
    if (!o) {
      const err = new Error('订单不存在');
      err.code = 40004;
      throw err;
    }
    // 官方详情接口返回 order_sn（列表接口叫 order_code）
    return { ...o, order_sn: String(o.order_code) };
  }

  /**
   * 售后单详情（官方 after_sale_order_detail 同形）。
   * 官方返回 data.record[]（单数 record），按 order_sn 查询可返回多笔。
   */
  async getAfterSaleDetail({ orderSn, afterSaleSn } = {}) {
    this.afterSaleCalls += 1;
    if (!orderSn && !afterSaleSn) throw new Error('需要 order_sn 或 after_sale_sn');
    let list = [...this.afterSales.values()];
    if (afterSaleSn) {
      list = list.filter((r) => String(r.after_sale_sn) === String(afterSaleSn));
    } else {
      list = list.filter((r) => String(r.order_sn) === String(orderSn));
    }
    return {
      records: list.map((r) => ({ ...r })),
      total: list.length,
      raw: { code: 0, data: { record: list } },
    };
  }

  /** 注入模拟售后单（仅 mock 模式）。 */
  seedAfterSale(records) {
    for (const r of records) this.afterSales.set(String(r.after_sale_sn), { ...r });
    this.save();
  }

  /** 修改模拟售后单状态，用于验证「商城侧已人工推进时不越级」。 */
  markAfterSale(afterSaleSn, patch) {
    const current = this.afterSales.get(String(afterSaleSn));
    if (current) {
      this.afterSales.set(String(afterSaleSn), { ...current, ...patch });
      this.save();
    }
  }

  async deliverOrder({ orderSn, expressCode, expressNo }) {
    const o = this.orders.get(String(orderSn));
    if (!o) {
      const err = new Error('订单不存在');
      err.code = 40004;
      throw err;
    }
    if (Number(o.status) !== 2) {
      const err = new Error('订单状态不允许发货');
      err.code = 50001;
      throw err;
    }
    o.status = 3;
    o.express_no = String(expressNo);
    o.express_name = String(expressCode);
    o.send_time = this.clock();
    o.update_time = this.clock();
    this.deliveries.push({
      order_code: String(orderSn),
      express_code: String(expressCode),
      express_no: String(expressNo),
      at: this.clock(),
    });
    this.save();
    // 与真实 WshotoClient.deliverOrder 保持一致：返回原始 payload
    return { code: 0, msg: '请求成功', data: true };
  }
}

class MockJushuitan {
  constructor({ stateFile, clock = CLOCK } = {}) {
    this.clock = clock;
    this.stateFile = stateFile;
    this.uploaded = new Map();
    this.logistics = new Map();
    this.afterSales = new Map();
    this.refunds = [];
    this.refundTsSeq = 1000;
    this.calls = 0;
    this.failNextUpload = 0;
    this.failNextAfterSaleUpload = 0;
    this.timeoutNextAfterSaleUpload = false;
    this.failNextRefundQuery = 0;
    this.load();
  }

  load() {
    if (!this.stateFile || !fs.existsSync(this.stateFile)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      for (const [k, v] of Object.entries(raw.uploaded || {})) this.uploaded.set(k, v);
      for (const [k, v] of Object.entries(raw.logistics || {})) this.logistics.set(k, v);
      for (const [k, v] of Object.entries(raw.afterSales || {})) this.afterSales.set(k, v);
      this.refunds = raw.refunds || [];
    } catch {
      /* ignore */
    }
  }

  save() {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(
        this.stateFile,
        JSON.stringify({
          uploaded: Object.fromEntries(this.uploaded),
          logistics: Object.fromEntries(this.logistics),
          afterSales: Object.fromEntries(this.afterSales),
          refunds: this.refunds,
        }),
      );
    } catch {
      /* ignore */
    }
  }

  reset() {
    this.uploaded.clear();
    this.logistics.clear();
    this.afterSales.clear();
    this.refunds = [];
    this.save();
  }

  /** 模拟 ERP 已发货。rows 为多行时触发多包裹拦截。 */
  markShipped(soId, rows) {
    this.logistics.set(String(soId), rows);
    this.save();
  }

  async uploadOrder(order) {
    this.calls += 1;
    if (this.failNextUpload > 0) {
      this.failNextUpload -= 1;
      const err = new Error('模拟限流');
      err.code = 199;
      // 与真实 JushuitanClient 的语义保持一致：199/200 为可重试限流
      err.retryable = true;
      throw err;
    }
    const key = `${order.shop_id}:${order.so_id}`;
    const existing = this.uploaded.get(key);
    const oId = existing?.o_id || 30000000 + this.uploaded.size + 1;
    this.uploaded.set(key, { o_id: oId, payload: order, at: this.clock() });
    this.save();
    return {
      raw: {
        code: 0,
        msg: '执行成功',
        data: { datas: [{ issuccess: true, so_id: order.so_id, o_id: oId, msg: '成功' }] },
      },
      result: { issuccess: true, so_id: order.so_id, o_id: oId, msg: '成功' },
    };
  }

  async queryLogistics({ shopId, soIds, pageIndex = 1, pageSize = 50 }) {
    this.calls += 1;
    let rows = [];
    if (Array.isArray(soIds) && soIds.length) {
      for (const id of soIds) {
        const found = this.logistics.get(String(id));
        if (found) rows.push(...found);
      }
    } else {
      for (const list of this.logistics.values()) rows.push(...list);
    }
    rows = rows.filter((r) => !shopId || String(r.shop_id) === String(shopId));
    const page = rows.slice((pageIndex - 1) * pageSize, pageIndex * pageSize);
    return {
      orders: page,
      pageIndex,
      pageSize,
      dataCount: rows.length,
      pageCount: Math.ceil(rows.length / pageSize) || 1,
      hasNext: pageIndex * pageSize < rows.length,
    };
  }

  /**
   * 售后上传（/open/aftersale/upload 同形）。
   * 与真实客户端语义一致：单条、不自动重试、返回 {raw, result}。
   */
  async uploadAfterSale(afterSale) {
    this.calls += 1;
    if (this.timeoutNextAfterSaleUpload) {
      this.timeoutNextAfterSaleUpload = false;
      const err = new Error('模拟售后上传超时');
      err.name = 'TimeoutError';
      err.retryable = true;
      throw err;
    }
    if (this.failNextAfterSaleUpload > 0) {
      this.failNextAfterSaleUpload -= 1;
      const err = new Error('模拟售后上传限流');
      err.code = 199;
      err.retryable = true;
      throw err;
    }
    const key = `${afterSale.shop_id}:${afterSale.outer_as_id}`;
    const existing = this.afterSales.get(key);
    const asId = existing?.as_id || 50000000 + this.afterSales.size + 1;
    this.afterSales.set(key, { as_id: asId, payload: afterSale, at: this.clock() });
    this.save();
    return {
      raw: {
        code: 0,
        msg: '执行成功',
        data: {
          datas: [
            {
              issuccess: true,
              as_id: asId,
              outer_as_id: afterSale.outer_as_id,
              so_id: afterSale.so_id,
            },
          ],
        },
      },
      result: {
        issuccess: true,
        as_id: asId,
        outer_as_id: afterSale.outer_as_id,
        so_id: afterSale.so_id,
      },
    };
  }

  /**
   * 售后查询（/open/refund/single/query 同形）。
   * 官方用 ts（SQL Server 行版本号）增量：这里按 ts > startTs 过滤后分页。
   */
  async queryRefunds({ startTs, pageIndex = 1, pageSize = 50, soIds } = {}) {
    this.calls += 1;
    if (this.failNextRefundQuery > 0) {
      this.failNextRefundQuery -= 1;
      const err = new Error('模拟售后查询失败');
      err.code = 160;
      throw err;
    }
    let list = this.refunds.filter((r) => Number(r.ts) > Number(startTs || 0));
    if (Array.isArray(soIds) && soIds.length) {
      const set = new Set(soIds.map(String));
      list = list.filter((r) => set.has(String(r.outer_as_id)) || set.has(String(r.so_id)));
    }
    list.sort((a, b) => Number(a.ts) - Number(b.ts));
    const page = list.slice((pageIndex - 1) * pageSize, pageIndex * pageSize);
    const hasNext = pageIndex * pageSize < list.length;
    return {
      // 官方 docId=38 的 respJsonSchema：列表字段是 data.datas（不是 lists）
      raw: { code: 0, data: { page_size: pageSize, page_index: pageIndex, has_next: hasNext, datas: page } },
      refunds: page,
      pageIndex,
      pageSize,
      hasNext,
    };
  }

  /** 注入一条聚水潭售后结果记录（供 queryRefunds 返回）。ts 缺省自增。 */
  seedRefund(record) {
    const ts = Number(record.ts || ++this.refundTsSeq);
    this.refunds.push({ ...record, ts });
    this.save();
  }
}

/**
 * 构造一条模拟售后单。金额单位：分（与商城官方一致），SKU/单号一律字符串。
 */
function makeAfterSale(
  {
    afterSaleSn,
    orderCode,
    skuId = 'SKU001',
    orderDetailId = '1000000000001',
    goodsNum = 1,
    refundPrice = 9900,
    payPrice = 9900,
    freightPrice = 0,
    returnType = 1,
    refundStatus = 1,
    ...rest
  } = {},
) {
  return {
    after_sale_sn: String(afterSaleSn || `AS${CLOCK()}`),
    order_sn: String(orderCode || 'MOCKORDER1'),
    sku_id: String(skuId),
    order_detail_id: String(orderDetailId),
    goods_name: '模拟商品',
    goods_num: goodsNum,
    refund_price: refundPrice,
    pay_price: payPrice,
    freight_price: freightPrice,
    total_price: payPrice + freightPrice,
    return_type: returnType,
    refund_status: refundStatus,
    express_no: null,
    express_name: null,
    express_code: null,
    return_time: null,
    create_time: CLOCK(),
    reason_refusal: null,
    return_msg: '',
    ...rest,
  };
}

module.exports = { MockMall, MockJushuitan, makeOrder, makeItem, makePaidOrder, makeAfterSale };
