/**
 * 售后同步：商城售后单 ⇄ 聚水潭售后单。
 *
 * 官方依据：
 * - 商城售后详情 https://open.wshoto.com/doc/pages/mall/order/afterSaleOrderDetail.html
 *   POST /openapi/mall/order/after_sale_order_detail，body {order_sn} 或 {after_sale_sn}，
 *   二者不能同时为空；按 order_sn 可返回多笔。返回 data.record[]（单数 record，不是 records）。
 *   refund_status：1 待审核 / 2 待退货 / 3 待收货 / 4 退款中 / 5 已拒绝·退款拒绝 /
 *                 6 已完成 / 7 已关闭 / 8 已拒绝·退货拒绝
 *   return_type：1 仅退款 / 2 退货退款
 *   refund_price / pay_price / total_price / freight_price 单位均为「分」。
 * - 聚水潭售后上传 https://openweb.jushuitan.com/dev-doc?docType=9&docId=41
 *   POST /open/aftersale/upload，biz 为数组。每项必填 shop_id / outer_as_id / so_id /
 *   type / question_type / refund / payment / items。
 *   items[].type 枚举：退货 / 换货 / 其它 / 补发（注意是「其它」不是「其他」）。
 *   换货单必须同时传一条 type=退货 和一条 type=换货 的明细，否则接口报错。
 * - 售后业务流程 https://openweb.jushuitan.com/doc?docId=171
 *   发货前退款：售后单创建后需再次调用订单上传更新 items[].refund_status，或调用订单取消接口。
 *
 * 能力边界（重要，不得越权承诺）：
 * 商城开放平台只有售后「查询」，没有退款审核、退款执行、售后状态写入接口。
 * 因此聚水潭 → 商城方向只能「读商城现状 + 落库提示」，不能写商城。
 */

/** 商城售后单状态（官方枚举）。 */
const MALL_AS_STATUS = {
  PENDING_REVIEW: 1,
  PENDING_RETURN: 2,
  PENDING_RECEIPT: 3,
  REFUNDING: 4,
  REJECTED_REFUND: 5,
  COMPLETED: 6,
  CLOSED: 7,
  REJECTED_RETURN: 8,
};

const MALL_AS_STATUS_LABEL = {
  1: '待审核',
  2: '待退货',
  3: '待收货',
  4: '退款中',
  5: '已拒绝/退款拒绝',
  6: '已完成',
  7: '已关闭',
  8: '已拒绝/退货拒绝',
};

/** 商城退货类型。 */
const MALL_RETURN_TYPE = {
  REFUND_ONLY: 1,
  RETURN_AND_REFUND: 2,
};

/** 聚水潭售后类型（官方枚举，中文原值，不可翻译）。 */
const JST_AS_TYPE = {
  NORMAL_RETURN: '普通退货',
  OTHER: '其它',
  REJECT_RETURN: '拒收退货',
  REFUND_ONLY: '仅退款',
  COMPLAINT: '投诉',
  REISSUE: '补发',
  REPAIR: '维修',
  EXCHANGE: '换货',
};

/** 聚水潭售后单状态（官方枚举）。 */
const JST_SHOP_STATUS = {
  WAIT_SELLER_AGREE: 'WAIT_SELLER_AGREE',
  WAIT_BUYER_RETURN_GOODS: 'WAIT_BUYER_RETURN_GOODS',
  WAIT_SELLER_CONFIRM_GOODS: 'WAIT_SELLER_CONFIRM_GOODS',
  SELLER_REFUSE_BUYER: 'SELLER_REFUSE_BUYER',
  WAIT_SELLER_DELIVER_GOODS: 'WAIT_SELLER_DELIVER_GOODS',
  REISSUE_SELLER_DELIVERY: 'REISSUE_SELLER_DELIVERY',
  CLOSED: 'CLOSED',
  SUCCESS: 'SUCCESS',
};

/** 聚水潭售后主状态（/open/refund/single/query 返回的 status）。 */
const JST_AS_STATUS = {
  WAIT_CONFIRM: 'WaitConfirm',
  CONFIRMED: 'Confirmed',
  CANCELLED: 'Cancelled',
  MERGED: 'Merged',
  SPLIT: 'Split',
};

/** 商品收货状态。 */
const JST_GOOD_STATUS = {
  BUYER_NOT_RECEIVED: 'BUYER_NOT_RECEIVED',
  BUYER_RECEIVED: 'BUYER_RECEIVED',
  BUYER_RETURNED_GOODS: 'BUYER_RETURNED_GOODS',
  SELLER_RECEIVED: 'SELLER_RECEIVED',
};

/** 售后明细行类型（items[].type）。 */
const JST_ITEM_TYPE = {
  RETURN: '退货',
  EXCHANGE: '换货',
  OTHER: '其它',
  REISSUE: '补发',
};

/**
 * 商城售后状态 → 聚水潭 shop_status。
 *
 * 保守原则：只映射能一一对应的中间态；商城「已完成」不映射成 SUCCESS，
 * 因为 SUCCESS 只适用于「仅退款且 ERP 已实际退款」，商城完成不等于 ERP 已退款。
 */
const MALL_TO_JST_SHOP_STATUS = {
  [MALL_AS_STATUS.PENDING_REVIEW]: JST_SHOP_STATUS.WAIT_SELLER_AGREE,
  [MALL_AS_STATUS.PENDING_RETURN]: JST_SHOP_STATUS.WAIT_BUYER_RETURN_GOODS,
  [MALL_AS_STATUS.PENDING_RECEIPT]: JST_SHOP_STATUS.WAIT_SELLER_CONFIRM_GOODS,
  [MALL_AS_STATUS.REJECTED_REFUND]: JST_SHOP_STATUS.SELLER_REFUSE_BUYER,
  [MALL_AS_STATUS.REJECTED_RETURN]: JST_SHOP_STATUS.SELLER_REFUSE_BUYER,
  [MALL_AS_STATUS.CLOSED]: JST_SHOP_STATUS.CLOSED,
};

/**
 * 聚水潭售后结果 → 商城侧可推进的目标。
 *
 * 商城没有售后写入接口，这里返回的 mallTarget 只是「期望商城到达的状态」，
 * 由调用方落 pending 提示人工处理，绝不调用任何写接口。
 *
 * @returns {{action: 'none'|'pending', targetMallStatus?: number, reason?: string}}
 */
function mapJstResultToMall({
  jstStatus,
  jstShopStatus,
  mallStatus,
  returnType,
  refundCents,
  jstRefundCents,
  hasReturnLogistics = false,
}) {
  // 金额不一致：一律 pending，不自动推进（阈值 1 分）
  if (refundCents !== null && jstRefundCents !== null && Math.abs(refundCents - jstRefundCents) > 1) {
    return { action: 'pending', reason: 'REFUND_AMOUNT_MISMATCH' };
  }

  const isCancelled = jstStatus === JST_AS_STATUS.CANCELLED;
  const isConfirmed = jstStatus === JST_AS_STATUS.CONFIRMED;
  const isRefundOnly = Number(returnType) === MALL_RETURN_TYPE.REFUND_ONLY;

  // 聚水潭作废 → 商城售后应关闭，但只能在商城「待审核/待退货」时推进，不越级
  if (isCancelled) {
    const canClose =
      mallStatus === MALL_AS_STATUS.PENDING_REVIEW ||
      mallStatus === MALL_AS_STATUS.PENDING_RETURN ||
      mallStatus === MALL_AS_STATUS.PENDING_RECEIPT;
    if (!canClose) {
      return { action: 'none', reason: `MALL_STATUS_NOT_CLOSABLE:${mallStatus}` };
    }
    return {
      action: 'pending',
      targetMallStatus: MALL_AS_STATUS.CLOSED,
      reason: 'MALL_AFTERSALE_NO_WRITE_API',
    };
  }

  // 聚水潭确认 + 仅退款 + 无退货物流 → 商城可推进到「退款中/已完成」，但同样不越级
  if (isConfirmed && isRefundOnly && !hasReturnLogistics) {
    const canAdvance =
      mallStatus === MALL_AS_STATUS.PENDING_REVIEW ||
      mallStatus === MALL_AS_STATUS.PENDING_RETURN ||
      mallStatus === MALL_AS_STATUS.REFUNDING;
    if (!canAdvance) {
      return { action: 'none', reason: `MALL_STATUS_NOT_ADVANCEABLE:${mallStatus}` };
    }
    return {
      action: 'pending',
      targetMallStatus: MALL_AS_STATUS.REFUNDING,
      reason: 'MALL_AFTERSALE_NO_WRITE_API',
    };
  }

  return { action: 'none', reason: `NO_AUTO_MAPPING:${jstStatus || ''}/${jstShopStatus || ''}` };
}

/** 分（整数）→ 元（2 位小数）。 */
function centsToYuan(cents) {
  return Math.round(Number(cents || 0)) / 100;
}

/**
 * 商城售后单 → 聚水潭售后上传报文（单条）。
 *
 * @param {object} record 商城 after_sale_order_detail 返回的 record 项
 * @param {object} opts
 * @param {string} opts.shopId 聚水潭店铺编号
 * @param {object} [opts.skuMapping] 商城 SKU → 聚水潭商品编码
 * @param {object} [opts.exchange] 换货扩展：{ exchangeSkuId, exchangeQty }
 * @returns {object} 聚水潭 /open/aftersale/upload 的 biz 数组元素
 */
function buildJushuitanAfterSale(record, { shopId, skuMapping = {}, exchange } = {}) {
  if (!record || !record.after_sale_sn) throw new Error('售后单缺少 after_sale_sn');
  if (!record.order_sn) throw new Error('售后单缺少 order_sn');
  if (!shopId) throw new Error('缺少聚水潭店铺编号 shop_id');

  const returnType = Number(record.return_type);
  const refundCents = Math.round(Number(record.refund_price || 0));
  const payCents = Math.round(Number(record.pay_price || 0));
  const freightCents = Math.round(Number(record.freight_price || 0));
  const qty = Math.max(1, Number(record.goods_num) || 1);

  const skuCode = String(record.sku_no || record.sku_id || '').trim();
  const outerOiId = String(record.order_detail_id || '').trim();
  if (!skuCode) throw new Error('售后单缺少 sku_id / sku_no');

  // 组合装商品售后必须传 outer_oi_id，否则 ERP 会整单退款、订单转取消
  if (!outerOiId) {
    throw new Error('售后单缺少 order_detail_id，无法安全上传（会导致 ERP 整单退款）');
  }

  // 商城 return_type 只有 1 仅退款 / 2 退货退款；换货需显式指定
  let type;
  let items;
  if (exchange && exchange.exchangeSkuId) {
    type = JST_AS_TYPE.EXCHANGE;
    items = [
      {
        sku_id: exchange.exchangeSkuId,
        outer_oi_id: outerOiId,
        qty: Math.max(1, Number(exchange.exchangeQty) || qty),
        amount: centsToYuan(refundCents),
        type: JST_ITEM_TYPE.EXCHANGE,
        name: String(record.goods_name || '').slice(0, 100),
      },
      {
        sku_id: skuMapping[skuCode] || skuMapping[String(record.sku_id)] || skuCode,
        outer_oi_id: outerOiId,
        qty,
        amount: centsToYuan(refundCents),
        type: JST_ITEM_TYPE.RETURN,
        name: String(record.goods_name || '').slice(0, 100),
      },
    ];
  } else {
    type = returnType === MALL_RETURN_TYPE.REFUND_ONLY ? JST_AS_TYPE.REFUND_ONLY : JST_AS_TYPE.NORMAL_RETURN;
    items = [
      {
        sku_id: skuMapping[skuCode] || skuMapping[String(record.sku_id)] || skuCode,
        outer_oi_id: outerOiId,
        qty,
        amount: centsToYuan(refundCents),
        type: JST_ITEM_TYPE.RETURN,
        name: String(record.goods_name || '').slice(0, 100),
      },
    ];
  }

  const mallStatus = Number(record.refund_status);
  const shopStatus = MALL_TO_JST_SHOP_STATUS[mallStatus];
  // 已完成(6)/退款中(4) 没有安全的 shop_status 映射：ERP 侧 SUCCESS 只用于仅退款已退款，
  // 由 ERP 自己确认，不上传该状态，避免把商城的「已完成」当成 ERP 的「已退款」。

  const payload = {
    shop_id: Number(shopId),
    outer_as_id: String(record.after_sale_sn),
    so_id: String(record.order_sn),
    type,
    // 官方必填；商城没有对应字段，传空串（官方请求示例即为空串）
    question_type: '',
    refund: centsToYuan(refundCents),
    // payment = 买家应补偿金额。商城无此概念，取实付金额，避免 0 导致 ERP 金额校验异常
    payment: centsToYuan(payCents),
    total_amount: centsToYuan(payCents + freightCents),
    freight: centsToYuan(freightCents),
    remark: String(record.return_msg || '').slice(0, 200),
    items,
  };

  if (shopStatus) payload.shop_status = shopStatus;
  // 仅退款且买家未收到货时明确收货状态，避免 ERP 误判为退货流程
  if (type === JST_AS_TYPE.REFUND_ONLY) {
    payload.good_status = JST_GOOD_STATUS.BUYER_NOT_RECEIVED;
  } else if (record.return_time) {
    payload.good_status = JST_GOOD_STATUS.BUYER_RETURNED_GOODS;
  }

  // 退回物流（买家已寄回时才有）
  if (record.express_no && record.express_code) {
    payload.logistics_company = String(record.express_name || record.express_code);
    payload.l_id = String(record.express_no);
  }

  return payload;
}

/**
 * 商城售后状态是否「已终态且不应再上传」。
 * 已拒绝、已关闭不再上传（ERP 侧作废单上传修改无效）。
 */
function isMallAfterSaleTerminal(mallStatus) {
  return (
    mallStatus === MALL_AS_STATUS.CLOSED ||
    mallStatus === MALL_AS_STATUS.REJECTED_REFUND ||
    mallStatus === MALL_AS_STATUS.REJECTED_RETURN
  );
}

module.exports = {
  MALL_AS_STATUS,
  MALL_AS_STATUS_LABEL,
  MALL_RETURN_TYPE,
  JST_AS_TYPE,
  JST_SHOP_STATUS,
  JST_AS_STATUS,
  JST_GOOD_STATUS,
  JST_ITEM_TYPE,
  MALL_TO_JST_SHOP_STATUS,
  mapJstResultToMall,
  buildJushuitanAfterSale,
  isMallAfterSaleTerminal,
  centsToYuan,
};
