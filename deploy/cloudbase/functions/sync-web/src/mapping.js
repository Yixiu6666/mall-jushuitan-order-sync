/**
 * 订单字段映射与发货资格判定。
 *
 设计原则（与验收口径一一对应）：
 * 1. 只上传「已付款 + 待发货 + 快递发货」的订单；支付状态口径明确为 pay_status === 1。
 2. 订单号、SKU、物流单号全部字符串保真，绝不转 Number。
 3. 金额：企微管家订单列表返回元（double），订单详情返回分（long）。
 *    聚水潭要求元、最多 2 位小数。因此统一以「分」为内部口径，上传前 / 100。
 * 4. 回传商城前必须能证明「整单发货且仅一个有效物流单号」，否则进待处理，
 *    不拼接单号、不直接标已发货。
 */

/**
 * 企微管家订单状态。
 * 0 待付款 / 1 待确认（含待成团、待接单）/ 2 待发货（核销类为待核销）
 * / 3 待收货 / 4 已完成 / 5 已关闭
 */
const MALL_STATUS = {
  UNPAID: 0,
  PENDING_CONFIRM: 1,
  PENDING_SHIP: 2,
  PENDING_RECEIPT: 3,
  FINISHED: 4,
  CLOSED: 5,
};

/** 商城发货方式 */
const EXPRESS_TYPE = {
  NO_EXPRESS: 0,
  EXPRESS: 1,
  STORE_CHECK: 2,
  VIRTUAL_CHECK: 4,
};

/**
 * 判定订单是否适合上传 ERP 履约。
 * 返回 { eligible, reason }；reason 用于写入可核查的失败记录。
 */
function evaluateUploadEligibility(order, { now = Date.now(), refundWindowHours = 0 } = {}) {
  if (!order) return { eligible: false, reason: 'MISSING_ORDER' };

  const status = Number(order.status);
  const payStatus = Number(order.pay_status);
  const expressType = Number(order.express_type);

  if (status === MALL_STATUS.CLOSED) return { eligible: false, reason: 'ORDER_CLOSED' };
  if (status === MALL_STATUS.UNPAID) return { eligible: false, reason: 'ORDER_UNPAID' };
  if (status === MALL_STATUS.PENDING_CONFIRM) return { eligible: false, reason: 'ORDER_PENDING_CONFIRM' };
  if (status === MALL_STATUS.PENDING_RECEIPT) return { eligible: false, reason: 'ALREADY_SHIPPED' };
  if (status === MALL_STATUS.FINISHED) return { eligible: false, reason: 'ORDER_FINISHED' };
  if (status !== MALL_STATUS.PENDING_SHIP) return { eligible: false, reason: `UNSUPPORTED_STATUS_${status}` };

  // 支付口径：仅 pay_status === 1 视为已付款
  if (payStatus !== 1) return { eligible: false, reason: 'NOT_PAID' };

  // 仅快递发货订单进入 ERP 履约；核销类、虚拟发货、无需快递都不上传
  if (expressType !== EXPRESS_TYPE.EXPRESS) {
    return { eligible: false, reason: `NOT_EXPRESS_ORDER_${expressType}` };
  }

  // 售后中/退款中的订单不上传，避免 ERP 发出已被退款的包裹
  if (Number(order.refund_status) === 1) return { eligible: false, reason: 'REFUND_IN_PROGRESS' };

  // 关单后取消：商城已标记取消原因的不上传
  if (order.cancel_remark) return { eligible: false, reason: 'ORDER_CANCELLED' };

  // 支付时间缺失视为无法证明已付款（文档中 pay_time 在已付款订单上应有值）
  if (!order.pay_time) return { eligible: false, reason: 'MISSING_PAY_TIME' };

  if (refundWindowHours > 0 && order.pay_time) {
    const paidMs = Number(order.pay_time) * 1000;
    if (now - paidMs < refundWindowHours * 3600_000) {
      return { eligible: false, reason: 'WITHIN_REFUND_WINDOW' };
    }
  }

  return { eligible: true, reason: null };
}

/**
 * 把金额统一成「分」。
 * - 企微管家订单列表：元（double）
 * - 企微管家订单详情：分（long）
 * 两个接口口径不同，必须由调用方显式声明 source。
 */
function toCents(value, source) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  if (source === 'detail') return Math.round(num);
  // list 接口为元，转分避免浮点误差
  return Math.round(num * 100);
}

/** 分 -> 元，保留 2 位小数，输出 number（聚水潭要求 number 类型）。 */
function centsToYuan(cents) {
  return Math.round(Number(cents) / 100 * 100) / 100;
}

function formatDateTime(seconds) {
  if (!seconds) return null;
  const d = new Date(Number(seconds) * 1000);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * 构造聚水潭订单上传报文（单条）。
 *
 * 官方必填项（dev-doc docType=4 docId=18）：
 *   shop_id, so_id, order_date, shop_status, shop_buyer_id,
 *   receiver_state/city/district（可省，若 address 含完整地址）, receiver_address,
 *   receiver_name, receiver_phone 或 receiver_mobile 二选一,
 *   pay_amount, freight, items[ sku_id, shop_sku_id, base_price, qty, name, outer_oi_id ],
 *   pay[ outer_pay_id, pay_date, payment, seller_account, buyer_account, amount ]
 *
 * 金额一致性（官方「订单中金额的计算」）：
 *   sum(items.amount) - 优惠 + freight = pay_amount；pay.amount 必须 >= pay_amount
 *   否则 ERP 判定未付款（错误码 160「待支付不下载」）。
 */
function buildJushuitanOrder(
  order,
  { shopId, skuMapping = {}, amountSource = 'list', itemRefundStatus = null } = {},
) {
  const address = order.order_address_info || {};
  const items = Array.isArray(order.detail_list) ? order.detail_list : [];
  if (items.length === 0) throw new Error('订单缺少商品明细，无法上传聚水潭');

  const unitSource = amountSource === 'detail' ? 'detail' : 'list';
  const detailItems = items.map((item, index) => {
    const qty = Math.max(1, Number(item.goods_num) || 1);
    const amountCents = toCents(item.total_price, unitSource);
    const basePriceCents = toCents(item.goods_price, unitSource);
    const skuCode = String(item.sku_no || item.sku_id || '').trim();
    const mapped = skuMapping[skuCode] || skuMapping[String(item.sku_id)];
    const built = {
      sku_id: mapped || skuCode,
      shop_sku_id: skuCode,
      name: String(item.goods_name || '').slice(0, 100),
      qty,
      amount: centsToYuan(amountCents),
      base_price: centsToYuan(basePriceCents),
      price: centsToYuan(Math.round(amountCents / qty)),
      outer_oi_id: String(item.order_detail_id || `${order.order_code}_${index}`).slice(0, 50),
    };
    // 发货前退款（官方 docId=171）：售后单创建后需再次调用订单上传，
    // 通过 items[].refund_status 标记对应商品，ERP 会拦截这些商品出库。
    // itemRefundStatus 形如 { [order_detail_id]: 'success' }；未命中的行不带该字段。
    const outerId = String(item.order_detail_id || '').trim();
    if (itemRefundStatus && outerId && itemRefundStatus[outerId]) {
      built.refund_status = itemRefundStatus[outerId];
    }
    return built;
  });

  const itemsAmountCents = detailItems.reduce((sum, it) => sum + Math.round(it.amount * 100), 0);
  const couponCents = toCents(order.coupon_price, unitSource);
  const freightCents = toCents(order.freight_price, unitSource);
  // 官方公式：sum(amount) - 优惠 + 运费 = 应付
  const computedPayCents = itemsAmountCents - couponCents + freightCents;
  const declaredPayCents = toCents(order.pay_price, unitSource);

  // 应付以商城实付为准；若与公式差异超过 1 元则视为金额异常，不静默改写
  if (Math.abs(computedPayCents - declaredPayCents) > 100) {
    throw new Error(
      `订单金额不平: 明细合计-优惠+运费=${centsToYuan(computedPayCents)} 元，商城实付=${centsToYuan(declaredPayCents)} 元`,
    );
  }

  const payAmount = centsToYuan(declaredPayCents);
  const payTime = formatDateTime(order.pay_time);

  const payload = {
    shop_id: Number(shopId),
    so_id: String(order.order_code),
    order_date: formatDateTime(order.create_time) || payTime,
    shop_status: 'WAIT_SELLER_SEND_GOODS',
    shop_buyer_id: String(order.customer_id || order.user_id || order.order_code).slice(0, 50),
    receiver_address: String(address.address || '').slice(0, 200),
    receiver_name: String(address.name || '').slice(0, 50),
    pay_amount: payAmount,
    freight: centsToYuan(freightCents),
    items: detailItems,
    pay: {
      outer_pay_id: String(order.pay_num || order.order_code).slice(0, 50),
      pay_date: payTime,
      payment: '微信支付',
      seller_account: 'wshoto-mall',
      buyer_account: String(order.customer_id || order.order_code).slice(0, 200),
      // 官方要求 pay.amount 等于应付金额，否则 ERP 判定未付款
      amount: payAmount,
    },
  };

  if (address.province) payload.receiver_state = String(address.province).slice(0, 50);
  if (address.city) payload.receiver_city = String(address.city).slice(0, 50);
  if (address.district) payload.receiver_district = String(address.district).slice(0, 50);
  if (address.mobile) payload.receiver_mobile = String(address.mobile).slice(0, 50);
  if (order.remark) payload.buyer_message = String(order.remark).slice(0, 400);

  return payload;
}

/**
 * 判定聚水潭发货信息是否足以安全回传商城。
 *
 * 必须同时满足：
 * - 有 send_date（已发货）
 * - 有有效物流单号 l_id
 * - 有物流公司（lc_id 或 logistics_company）
 * - 订单下所有明细都属于同一包裹，且不存在拆单/多包裹
 *
 * 拆单、部分出库、多包裹的识别：
 * 聚水潭 /open/logistic/query 以「发货单」为粒度返回记录，同一 so_id 可能出现多行。
 * 调用方需先按 so_id 聚合，把多行情形标记为 MULTIPLE_PACKAGES。
 * 此函数只负责单行的字段完整性校验。
 */
function evaluateShipBack(row, { aggregate = {} } = {}) {
  if (!row) return { ok: false, reason: 'MISSING_ROW' };

  const packageCount = Number(aggregate.packageCount || 1);
  if (packageCount > 1) return { ok: false, reason: 'MULTIPLE_PACKAGES' };

  const sendDate = String(row.send_date || '').trim();
  if (!sendDate) return { ok: false, reason: 'NOT_SHIPPED_YET' };

  const logisticsNo = String(row.l_id || '').trim();
  if (!logisticsNo) return { ok: false, reason: 'MISSING_LOGISTICS_NO' };
  // 运单号过短视为无效（主流快递单号均 >= 8 位）；不猜测、不补全
  if (logisticsNo.length < 8) return { ok: false, reason: 'INVALID_LOGISTICS_NO' };
  // 明显的占位值不回传
  if (/^(0|-|无|null|undefined)$/i.test(logisticsNo)) {
    return { ok: false, reason: 'PLACEHOLDER_LOGISTICS_NO' };
  }

  const companyCode = String(row.lc_id || '').trim();
  const companyName = String(row.logistics_company || '').trim();
  if (!companyCode && !companyName) return { ok: false, reason: 'MISSING_LOGISTICS_COMPANY' };

  const expressCode = companyCode || companyName;
  return {
    ok: true,
    reason: null,
    expressCode,
    expressCompany: companyName || companyCode,
    logisticsNo,
    sendDate,
  };
}

module.exports = {
  MALL_STATUS,
  EXPRESS_TYPE,
  evaluateUploadEligibility,
  evaluateShipBack,
  buildJushuitanOrder,
  toCents,
  centsToYuan,
  formatDateTime,
};
