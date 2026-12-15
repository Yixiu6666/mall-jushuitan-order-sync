/**
 * 企微管家（WeShine）商城 OpenAPI 客户端。
 *
 * 依据：
 * - access_token https://open.wshoto.com/doc/pages/access_token.html
 * - 订单列表   https://open.wshoto.com/doc/pages/mall/order/orderList.html
 * - 订单详情   https://open.wshoto.com/doc/pages/mall/order/orderDetail.html
 * - 订单发货   https://open.wshoto.com/doc/pages/mall/order/orderDelivery.html
 *
 * 关键事实（来自官方文档，非推断）：
 * - 订单列表 GET /openapi/mall/order/list?access_token=x，Body 为 JSON：
 *   type=3 按「更新时间」查询，start_time 必填、end_time 选填，current_index / page_size 分页。
 * - 列表返回 order_code；详情接口入参为 order_sn。二者为同一订单号的不同字段名。
 * - status：0 待付款 / 1 待确认（含待成团、待接单）/ 2 待发货（核销类为待核销）/ 3 待收货
 *   / 4 已完成 / 5 已关闭；核销类待核销在列表接口返回库内原值 2。
 * - pay_status：0 未支付 / 1 已支付。
 * - express_type：0 无需快递 / 1 快递发货 / 2 到店消费核销 / 4 虚拟发货核销。
 * - 发货接口 POST /openapi/mall/order/delivery 只能整单发货，express_type=1 时
 *   express_code 与 express_no 必填，成功后订单转「待收货」。
 *   该接口不能用于签收、关闭或异常状态，本模块绝不这样调用它。
 * - 订单号、SKU、物流单号一律按字符串处理，避免 64 位整数精度丢失。
 */

const https = require('https');
const http = require('http');

const BASE_URL = 'https://open.wshoto.com/openapi';

class WshotoError extends Error {
  constructor(message, { code, httpStatus, endpoint, retryable, raw } = {}) {
    super(message);
    this.name = 'WshotoError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.endpoint = endpoint;
    this.retryable = retryable === true;
    this.raw = raw;
  }
}

/**
 * access_token 失效类返回码，需要重新取 token 后重试一次。
 * 10001「不合法的access_token」为企微管家文档与本机实测确认的官方 token 错误码；
 * 其余为通用微信生态错误码，保留以兼容网关差异。
 */
const TOKEN_INVALID_CODES = new Set([10001, 40014, 42001, 40001]);

/**
 * 在 JSON 解析阶段就保住长整型。
 *
 * 为什么必须在解析时做：`JSON.parse('{"id":1821092913377060002}').id`
 * 会得到 1821092913377060000（末位丢失），之后再 String() 也无法恢复。
 *
 * 实现必须与运行时无关：CloudBase 云函数运行时为 Node.js 18，其 JSON.parse reviver
 * 不提供 context.source（Node 21+ 才有），若只依赖 reviver 会在云端静默退化为丢精度。
 * 因此这里先对原始文本做分词预处理：跳过字符串字面量，把 ≥16 位的整数字面量
 * 原地加上双引号，再交给 JSON.parse，使这类数字从解析那一刻起就是字符串。
 * 随后再叠加 reviver 作为第二道保险（Node 21+ 环境下仍生效）。
 */
function quoteLongIntegers(text) {
  let output = '';
  let index = 0;
  const length = text.length;
  while (index < length) {
    const char = text[index];
    if (char === '"') {
      // 原样复制整个字符串字面量，包含其转义序列，避免误改字符串内部内容
      const start = index;
      index += 1;
      while (index < length) {
        const current = text[index];
        if (current === '\\') {
          index += 2;
          continue;
        }
        if (current === '"') {
          index += 1;
          break;
        }
        index += 1;
      }
      output += text.slice(start, index);
      continue;
    }
    if (char === '-' || (char >= '0' && char <= '9')) {
      const start = index;
      if (char === '-') index += 1;
      const digitsStart = index;
      while (index < length && text[index] >= '0' && text[index] <= '9') index += 1;
      const digitCount = index - digitsStart;
      // 仅处理纯整数字面量：后面不是小数点或指数，且数字位数 ≥16（超过 Number.MAX_SAFE_INTEGER）
      const nextChar = text[index];
      const isPlainInteger = nextChar !== '.' && nextChar !== 'e' && nextChar !== 'E';
      if (isPlainInteger && digitCount >= 16) {
        output += `"${text.slice(start, index)}"`;
      } else {
        output += text.slice(start, index);
      }
      continue;
    }
    output += char;
    index += 1;
  }
  return output;
}

function parseJsonPreservingLongInts(text) {
  if (typeof text !== 'string' || text === '') return null;
  const preprocessed = quoteLongIntegers(text);
  return JSON.parse(preprocessed, (key, value, context) => {
    if (typeof value === 'number' && Number.isInteger(value) && context && typeof context.source === 'string') {
      const source = context.source;
      if (/^-?\d{16,}$/.test(source)) return source;
    }
    return value;
  });
}

/**
 * 默认传输层：Node 原生 https.request。
 * 返回 { statusCode, headers, body }，body 为原始文本（由调用方决定如何解析）。
 * 不在此处 JSON.parse，以便调用方使用保长整型的解析器。
 */
function nodeHttpsTransport({ method, protocol, hostname, port, path, headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    // 生产为 https；本地 adapter 测试可能用 http 回环服务器
    const lib = protocol === 'http:' ? http : https;
    const req = lib.request(
      { method, hostname, port, path, headers, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: raw.toString('utf8'),
            ok: res.statusCode >= 200 && res.statusCode < 300,
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`请求超时（${timeoutMs}ms）`));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 把可能是 number 的长整型安全转成字符串。
 * 商城 order_code / sku_id 等在文档中标注为 string，但历史响应里出现过 number，
 * 一旦经过 JS Number 会丢精度，因此入口处统一 String()，且绝不 JSON.parse 后再运算。
 */
function asString(value) {
  if (value === null || value === undefined) return null;
  return String(value);
}

class WshotoClient {
  constructor({ appId, appSecret, baseUrl, timeoutMs = 20000, tokenCache, transport } = {}) {
    if (!appId || !appSecret) throw new Error('企微管家 appId / appSecret 不能为空');
    this.appId = appId;
    this.appSecret = appSecret;
    this.baseUrl = (baseUrl || BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.tokenCache = tokenCache || { token: null, expireAt: 0 };
    // 允许测试注入 transport；默认走 Node 原生 https
    this.transport = transport || nodeHttpsTransport;
  }

  /**
   * 统一发送 HTTP 请求。
   *
   * 必须用低层 HTTPS 而不是 fetch：企微管家订单列表官方定义为
   *   GET /openapi/mall/order/list?access_token=x  +  JSON Body
   * 而 fetch/undici 的 GET 不允许 body（会抛 TypeError）。
   * Node 原生 https.request 对 GET + body 没有限制，只要显式给出 Content-Length。
   * 本机实测：GET + JSON body 打真实网关返回 {"code":10001,...}（token 校验先于参数校验），
   * 证明服务端确实按 GET 读取该 body。
   *
   * @param {object} opts
   * @param {string} opts.path 含 query 的路径
   * @param {string} opts.method
   * @param {object} [opts.body] JSON 对象
   * @param {object} [opts.headers]
   */
  async _send({ path, method, body, headers = {} }) {
    const url = new URL(`${this.baseUrl}${path}`);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const finalHeaders = { Accept: 'application/json', ...headers };
    if (payload !== undefined) {
      finalHeaders['Content-Type'] = 'application/json';
      // Content-Length 用字节长度，避免中文导致的截断
      finalHeaders['Content-Length'] = Buffer.byteLength(payload, 'utf8');
    }

    return this.transport({
      method,
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || 443,
      path: `${url.pathname}${url.search}`,
      headers: finalHeaders,
      body: payload,
      timeoutMs: this.timeoutMs,
    });
  }

  /**
   * 获取 access_token。官方要求缓存，且「不能频繁调用 token 接口」。
   * 有效期正常 7200 秒，这里提前 300 秒刷新，避免边界失效。
   */
  async getAccessToken({ force = false } = {}) {
    const now = Date.now();
    if (!force && this.tokenCache.token && this.tokenCache.expireAt > now + 300_000) {
      return this.tokenCache.token;
    }

    const query = new URLSearchParams({ appid: this.appId, app_secret: this.appSecret });
    let response;
    try {
      response = await this._send({ path: `/access_token?${query.toString()}`, method: 'GET' });
    } catch (error) {
      throw new WshotoError(`企微管家 access_token 请求失败: ${error.message}`, {
        endpoint: '/access_token',
        retryable: true,
      });
    }

    const payload = parseJsonPreservingLongInts(response.body);
    if (!response.ok || !payload || payload.code !== 0) {
      throw new WshotoError(
        `企微管家 access_token 获取失败: code=${payload?.code} ${payload?.msg || ''}`,
        { code: payload?.code, httpStatus: response.statusCode, endpoint: '/access_token', raw: payload },
      );
    }

    const token = payload?.data?.access_token;
    const expiresIn = Number(payload?.data?.expires_in || 7200);
    if (!token) {
      throw new WshotoError('企微管家 access_token 返回缺少 access_token', {
        endpoint: '/access_token',
        raw: payload,
      });
    }
    this.tokenCache.token = token;
    this.tokenCache.expireAt = now + expiresIn * 1000;
    return token;
  }

  /**
   * 单次请求（不重试）。写操作必须用它，由上层决定「先查后重发」。
   */
  async _requestOnce(pathname, { method = 'GET', body, tokenOverride } = {}) {
    const token = tokenOverride || (await this.getAccessToken());
    let response;
    try {
      response = await this._send({
        path: `${pathname}?access_token=${encodeURIComponent(token)}`,
        method,
        body,
      });
    } catch (error) {
      throw new WshotoError(`企微管家请求失败: ${error.message}`, {
        endpoint: pathname,
        retryable: true,
      });
    }

    const payload = parseJsonPreservingLongInts(response.body);
    if (!response.ok || !payload || payload.code !== 0) {
      const code = payload?.code;
      throw new WshotoError(`企微管家 ${pathname} 失败: code=${code} ${payload?.msg || ''}`, {
        code,
        httpStatus: response.statusCode,
        endpoint: pathname,
        retryable: response.statusCode >= 500,
        raw: payload,
      });
    }
    return payload;
  }

  /**
   * 读请求：token 失效时刷新后重试一次；网络错误最多重试一次。
   * 写操作不要用这个方法。
   */
  async _request(pathname, { method = 'GET', body, attempt = 1 } = {}) {
    const token = await this.getAccessToken({ force: attempt > 1 });
    try {
      return await this._requestOnce(pathname, { method, body, tokenOverride: token });
    } catch (error) {
      if (attempt >= 2) throw error;
      // token 失效：强制刷新后重试
      if (TOKEN_INVALID_CODES.has(Number(error.code))) {
        await sleep(200);
        return this._request(pathname, { method, body, attempt: attempt + 1 });
      }
      if (error.retryable) {
        await sleep(300);
        return this._request(pathname, { method, body, attempt: attempt + 1 });
      }
      throw error;
    }
  }

  /**
   * 按更新时间增量拉单（type=3）。
   * @param {object} opts
   * @param {number} opts.startTime 起始秒级时间戳（含）
   * @param {number} opts.endTime   结束秒级时间戳（含）
   * @param {number[]} [opts.statusList] 不传表示不限状态
   * @param {number} [opts.expressType] 1=快递发货
   */
  async listOrders({ startTime, endTime, statusList, expressType, currentIndex = 1, pageSize = 50 }) {
    const body = {
      type: 3,
      start_time: startTime,
      current_index: currentIndex,
      page_size: Math.min(Math.max(1, pageSize), 100),
    };
    if (endTime) body.end_time = endTime;
    if (Array.isArray(statusList) && statusList.length) body.status_list = statusList;
    if (expressType !== undefined) body.express_type = expressType;

    const payload = await this._request('/mall/order/list', { method: 'GET', body });
    const data = payload?.data || {};
    const records = Array.isArray(data.records) ? data.records : [];
    // 订单号等关键字段按字符串保真
    for (const record of records) {
      record.order_code = asString(record.order_code);
      record.parent_order_code = asString(record.parent_order_code);
      if (Array.isArray(record.detail_list)) {
        for (const item of record.detail_list) {
          item.sku_id = asString(item.sku_id);
          item.spu_id = asString(item.spu_id);
          item.order_detail_id = asString(item.order_detail_id);
        }
      }
    }
    return {
      raw: payload,
      records,
      total: data.total,
      currentIndex,
      pageSize: body.page_size,
      hasMore: records.length >= body.page_size,
    };
  }

  /** 订单详情：入参 order_sn 对应列表的 order_code。 */
  async getOrderDetail(orderSn) {
    const payload = await this._request('/mall/order/detail', {
      method: 'POST',
      body: { order_sn: String(orderSn) },
    });
    const order = payload?.data;
    if (!order) {
      throw new WshotoError('企微管家订单详情返回为空', {
        endpoint: '/mall/order/detail',
        raw: payload,
      });
    }
    order.order_sn = asString(order.order_sn);
    order.express_no = asString(order.express_no);
    if (Array.isArray(order.detail_list)) {
      for (const item of order.detail_list) {
        item.sku_id = asString(item.sku_id);
        item.spu_id = asString(item.spu_id);
        item.order_detail_id = asString(item.order_detail_id);
      }
    }
    return order;
  }

  /**
   * 售后单详情。
   *
   * 官方：POST /openapi/mall/order/after_sale_order_detail?access_token=x
   * Body {order_sn} 或 {after_sale_sn}，二者不能同时为空；
   * 按 order_sn 查询可返回该订单下的多笔售后单。
   * 返回 data.record[]（单数 record，不是 records）。
   *
   * 金额字段（refund_price / pay_price / total_price / freight_price）单位为「分」。
   * 订单号、SKU、售后单号一律字符串保真。
   */
  async getAfterSaleDetail({ orderSn, afterSaleSn } = {}) {
    if (!orderSn && !afterSaleSn) {
      throw new WshotoError('getAfterSaleDetail 需要 order_sn 或 after_sale_sn', {
        endpoint: '/mall/order/after_sale_order_detail',
      });
    }
    const body = {};
    if (orderSn) body.order_sn = String(orderSn);
    if (afterSaleSn) body.after_sale_sn = String(afterSaleSn);

    const payload = await this._request('/mall/order/after_sale_order_detail', { method: 'POST', body });
    const data = payload?.data || {};
    const records = Array.isArray(data.record) ? data.record : [];
    for (const record of records) {
      record.after_sale_sn = asString(record.after_sale_sn);
      record.order_sn = asString(record.order_sn);
      record.sku_id = asString(record.sku_id);
      record.spu_id = asString(record.spu_id);
      record.order_detail_id = asString(record.order_detail_id);
      record.express_no = asString(record.express_no);
    }
    return { records, total: data.total ?? records.length, raw: payload };
  }

  /**
   * 整单快递发货。express_type 固定 1（快递发货）。
   * 官方明确：成功后订单转「待收货」，不支持部分发货、不支持多包裹。
   * 绝不用于签收/关闭/异常状态。
   */
  async deliverOrder({ orderSn, expressCode, expressNo }) {
    if (!orderSn || !expressCode || !expressNo) {
      throw new WshotoError('deliverOrder 缺少 orderSn / expressCode / expressNo', {
        endpoint: '/mall/order/delivery',
      });
    }
    // 注意：这里不做任何自动重试。发货是写操作，网络不确定时由调用方
    // 先调 getOrderDetail 确认订单状态，再决定是否重发，避免重复发货。
    const payload = await this._requestOnce('/mall/order/delivery', {
      method: 'POST',
      body: {
        order_sn: String(orderSn),
        express_type: 1,
        express_code: String(expressCode),
        express_no: String(expressNo),
      },
    });
    return payload;
  }
}

module.exports = { WshotoClient, WshotoError, BASE_URL, parseJsonPreservingLongInts, quoteLongIntegers, nodeHttpsTransport };
