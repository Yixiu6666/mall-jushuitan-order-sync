/**
 * 聚水潭开放平台（新版 OpenAPI）客户端与签名。
 *
 依据：
 * - 订单上传 https://openweb.jushuitan.com/dev-doc?docType=4&docId=18
 * - 发货信息查询 https://openweb.jushuitan.com/dev-doc?docType=5&docId=25
 * - 签名规则 https://openweb.jushuitan.com/doc?docId=70
 * - 自有商城接入 https://openweb.jushuitan.com/doc?docId=170
 *
 重要：签名规则为「app_secret + 按 key 字典序拼接 key+value」后 MD5(32 位小写)。
 * 该实现已用官方文档给出的示例向量校验通过（见 test/sign.test.js）。
 */

const crypto = require('crypto');

const ENDPOINTS = {
  production: 'https://openapi.jushuitan.com',
  // 官方说明：测试环境已关闭（docId=110）。保留字段仅为显式暴露该事实，
  // 代码中禁止把测试环境描述为「可用沙箱」。
  sandbox: 'https://dev-api.jushuitan.com',
};

/**
 * 令牌生命周期（官方「商家自研系统授权流程」docId=23）：
 * - access_token / refresh_token 有效期均为 30 天
 * - 必须在过期前调用 /openWeb/auth/refreshToken 续期
 * - 距授权 15 天内刷新无效（平台直接拒绝，不是错误处理问题）
 * - 刷新成功后原 access_token 仍有 5 分钟有效期
 * - token 完全过期未续 → 无法再刷新，必须回到 getInitToken 重新授权
 */
const TOKEN_LIFETIME_SECONDS = 30 * 24 * 3600;
const REFRESH_MIN_AGE_SECONDS = 15 * 24 * 3600;
const REFRESH_WINDOW_SECONDS = 12 * 3600;

/** 与聚水潭对齐的通用请求参数名，签名时必须包含（sign 除外）。 */
const COMMON_KEYS = ['app_key', 'access_token', 'timestamp', 'charset', 'version'];

/**
 * 计算聚水潭签名。
 * 规则（官方 Java/Node/Python 示例一致）：
 *   1. 取除 sign 外的参数，按 key 字典序排序
 *   2. 跳过空值参数（null/undefined/''）
 *   3. 拼成 key1value1key2value2...
 *   4. 前置 app_secret 后做 UTF-8 MD5，输出 32 位小写十六进制
 * 复杂对象（如 biz）先 JSON.stringify 再参与拼接，不展开内部字段。
 */
function signParams(appSecret, params) {
  const keys = Object.keys(params)
    .filter((key) => key !== 'sign')
    .sort();

  let plain = '';
  for (const key of keys) {
    let value = params[key];
    if (value === null || value === undefined) continue;
    if (typeof value === 'object') value = JSON.stringify(value);
    const text = String(value);
    if (text === '') continue;
    plain += `${key}${text}`;
  }

  return crypto.createHash('md5').update(appSecret + plain, 'utf8').digest('hex');
}

class JushuitanError extends Error {
  constructor(message, { code, httpStatus, endpoint, retryable, raw } = {}) {
    super(message);
    this.name = 'JushuitanError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.endpoint = endpoint;
    this.retryable = retryable === true;
    this.raw = raw;
  }
}

/**
 * 官方错误码语义（订单上传 / 查询文档「错误说明」表）：
 *   100 Token 已超时 -> 需重新授权，不可重试
 *   120 验证失败/无效签名 -> 配置错误，不可重试
 *   130 店铺编号与公司不一致/不存在 -> 配置错误，不可重试
 *   140 参数不符合规范 -> 报文错误，不可重试
 *   160 执行失败（含「待支付不下载」）-> 业务规则，不可重试
 *   199 调用太频繁（1 秒内 >5 次）-> 可退避重试
 *   200 调用频次超过限制（1 分钟内 >100 次）-> 可退避重试
 */
const RETRYABLE_CODES = new Set([199, 200]);

/**
 * 解析聚水潭 ts（SQL Server rowversion）为可比较的整数。
 *
 * 官方 /open/refund/single/query 的 respJsonSchema 里 ts 声明为 **string**，
 * 描述为「数据库行版本号」。实际返回可能是十进制字符串（"1050"）、
 * 带 0x 前缀的十六进制（"0x000000000000041A"）或纯十六进制（"000000000000041A"）。
 * 直接 Number() 对纯十六进制会得到 NaN，导致游标永不推进（静默失效）。
 *
 * 解析失败返回 null，调用方必须视为「证据不足」而不推进游标。
 */
function parseRowversion(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^-?\d+$/.test(text)) {
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  const hex = text.replace(/^0x/i, '');
  if (/^[0-9a-f]+$/i.test(hex)) {
    const parsed = Number.parseInt(hex, 16);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

class JushuitanClient {
  constructor({
    appKey,
    appSecret,
    accessToken,
    refreshToken,
    tokenObtainedAt,
    baseUrl,
    fetchImpl,
    timeoutMs = 20000,
  }) {
    if (!appKey || !appSecret) {
      throw new Error('聚水潭 appKey / appSecret 不能为空');
    }
    this.appKey = appKey;
    this.appSecret = appSecret;
    this.accessToken = accessToken;
    // 注意：属性名不能叫 refreshToken，否则会覆盖同名原型方法
    this.refreshTokenValue = refreshToken || null;
    // token 获取时间（秒）。缺失时按「已过 15 天」处理，避免误判为不可刷新
    this.tokenObtainedAt = Number(tokenObtainedAt || 0);
    this.baseUrl = (baseUrl || ENDPOINTS.production).replace(/\/+$/, '');
    this.fetch = fetchImpl || globalThis.fetch;
    this.timeoutMs = timeoutMs;
  }

  /**
   * 令牌状态：ok / expiring（30 天内到期）/ refresh-required（需人工重新授权）。
   * 供界面展示「失效/到期与明确原因」，不含任何明文 token。
   */
  tokenStatus(nowSeconds = Math.floor(Date.now() / 1000)) {
    if (!this.accessToken) {
      return { level: 'missing', reason: 'NO_ACCESS_TOKEN', message: '未配置 access_token', expiresIn: null };
    }
    if (!this.tokenObtainedAt) {
      return {
        level: 'unknown',
        reason: 'NO_TOKEN_OBTAINED_AT',
        message: '未记录令牌获取时间，无法判断到期；建议在 30 天内手工重新授权',
        expiresIn: null,
      };
    }
    const age = nowSeconds - this.tokenObtainedAt;
    const expiresIn = TOKEN_LIFETIME_SECONDS - age;
    if (expiresIn <= 0) {
      return {
        level: 'expired',
        reason: 'TOKEN_EXPIRED',
        message: 'access_token 已过期，无法续期，必须重新授权（getInitToken）',
        expiresIn,
      };
    }
    if (age < REFRESH_MIN_AGE_SECONDS) {
      return {
        level: 'fresh',
        reason: 'REFRESH_NOT_YET_ALLOWED',
        message: `令牌获取未满 15 天，平台不允许刷新（还需等待 ${Math.ceil((REFRESH_MIN_AGE_SECONDS - age) / 86400)} 天）`,
        expiresIn,
      };
    }
    if (expiresIn <= REFRESH_WINDOW_SECONDS) {
      return {
        level: 'expiring',
        reason: 'TOKEN_EXPIRING',
        message: `令牌将在 ${Math.ceil(expiresIn / 3600)} 小时内到期，需立即续期`,
        expiresIn,
      };
    }
    return { level: 'ok', reason: null, message: '令牌有效，可续期', expiresIn };
  }

  _commonParams() {
    return {
      app_key: this.appKey,
      access_token: this.accessToken,
      timestamp: String(Math.floor(Date.now() / 1000)),
      charset: 'utf-8',
      version: '2',
    };
  }

  /**
   * 首次获取令牌（官方 docId=23「商家自研系统授权流程」）。
   *
   * 端点：POST https://openapi.jushuitan.com/openWeb/auth/getInitToken
   * 参数：app_key / timestamp / grant_type=authorization_code / charset / code / sign
   *
   * 关键事实：`code` 是**调用方自己随机生成的六位字符串**（官方原文「随机创建六位字符串，
   * 自定义值」），不需要用户去聚水潭后台取，也不需要浏览器授权跳转。
   * 所以令牌完全可以由程序自动获取，用户只需填 App Key + App Secret + 店铺编号。
   *
   * 本方法只调用一次，不自动重试。
   *
   * @returns {{accessToken: string, refreshToken: string, expiresIn: number, obtainedAt: number}}
   */
  async initToken() {
    // 六位字母数字：官方要求「随机创建六位字符串，自定义值」
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const bytes = crypto.randomBytes(6);
    const code = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
    if (code.length !== 6) throw new Error('生成授权 code 失败');

    const params = {
      app_key: this.appKey,
      timestamp: String(Math.floor(Date.now() / 1000)),
      grant_type: 'authorization_code',
      charset: 'utf-8',
      code,
    };
    params.sign = signParams(this.appSecret, params);

    let response;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      response = await this.fetch(`${this.baseUrl}/openWeb/auth/getInitToken`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
          Accept: 'application/json',
        },
        body: new URLSearchParams(params).toString(),
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      throw new JushuitanError(`获取聚水潭令牌失败（网络）: ${error.message}`, {
        endpoint: '/openWeb/auth/getInitToken',
        retryable: true,
      });
    }
    clearTimeout(timer);

    const text = await response.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new JushuitanError(`聚水潭授权返回非 JSON（HTTP ${response.status}）`, {
        httpStatus: response.status,
        endpoint: '/openWeb/auth/getInitToken',
        retryable: response.status >= 500,
        raw: text.slice(0, 500),
      });
    }
    if (!response.ok || payload?.code !== 0) {
      throw new JushuitanError(
        `获取聚水潭令牌失败: code=${payload?.code} ${payload?.msg || ''}`,
        {
          code: payload?.code,
          httpStatus: response.status,
          endpoint: '/openWeb/auth/getInitToken',
          retryable: false,
          raw: payload,
        },
      );
    }
    const data = payload?.data || {};
    if (!data.access_token || !data.refresh_token) {
      throw new JushuitanError('聚水潭授权返回缺少 access_token / refresh_token', {
        endpoint: '/openWeb/auth/getInitToken',
        raw: payload,
      });
    }
    return {
      accessToken: String(data.access_token),
      refreshToken: String(data.refresh_token),
      expiresIn: Number(data.expires_in || TOKEN_LIFETIME_SECONDS),
      obtainedAt: Math.floor(Date.now() / 1000),
    };
  }

  /**
   * 续期令牌（官方 docId=23「二、更新access_token、refresh_token」）。
   *
   * 端点：POST https://openapi.jushuitan.com/openWeb/auth/refreshToken
   * 参数：app_key / timestamp / grant_type=refresh_token / charset / refresh_token / scope=all / sign
   * 规则：
   * - 15 天内刷新无效（平台拒绝），调用前用 tokenStatus() 判断
   * - 刷新成功后旧 access_token 还有 5 分钟有效期
   * - token 过期未续则无法再刷新，只能重新走 getInitToken
   *
   * 本方法只调用一次，不自动重试：refresh_token 通常是一次性轮换，
   * 网络不确定时重发可能消耗新 token 而本地未记录。
   * 调用方负责把返回的新 token 持久化。
   *
   * @returns {{accessToken: string, refreshToken: string, expiresIn: number, obtainedAt: number}}
   */
  async refreshToken() {
    if (!this.refreshTokenValue) {
      throw new JushuitanError('未配置 refresh_token，无法续期', {
        endpoint: '/openWeb/auth/refreshToken',
        code: 'NO_REFRESH_TOKEN',
      });
    }
    const params = {
      app_key: this.appKey,
      timestamp: String(Math.floor(Date.now() / 1000)),
      grant_type: 'refresh_token',
      charset: 'utf-8',
      refresh_token: this.refreshTokenValue,
      scope: 'all',
    };
    params.sign = signParams(this.appSecret, params);

    let response;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      response = await this.fetch(`${this.baseUrl}/openWeb/auth/refreshToken`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
          Accept: 'application/json',
        },
        body: new URLSearchParams(params).toString(),
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      throw new JushuitanError(`聚水潭续期请求失败（网络）: ${error.message}`, {
        endpoint: '/openWeb/auth/refreshToken',
        retryable: true,
      });
    }
    clearTimeout(timer);

    const text = await response.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new JushuitanError(`聚水潭续期返回非 JSON（HTTP ${response.status}）`, {
        httpStatus: response.status,
        endpoint: '/openWeb/auth/refreshToken',
        retryable: response.status >= 500,
        raw: text.slice(0, 500),
      });
    }
    if (!response.ok || payload?.code !== 0) {
      throw new JushuitanError(
        `聚水潭续期失败: code=${payload?.code} ${payload?.msg || ''}`,
        {
          code: payload?.code,
          httpStatus: response.status,
          endpoint: '/openWeb/auth/refreshToken',
          retryable: false,
          raw: payload,
        },
      );
    }
    const data = payload?.data || {};
    if (!data.access_token || !data.refresh_token) {
      throw new JushuitanError('聚水潭续期返回缺少 access_token / refresh_token', {
        endpoint: '/openWeb/auth/refreshToken',
        raw: payload,
      });
    }
    return {
      accessToken: String(data.access_token),
      refreshToken: String(data.refresh_token),
      expiresIn: Number(data.expires_in || TOKEN_LIFETIME_SECONDS),
      obtainedAt: Math.floor(Date.now() / 1000),
    };
  }

  /**
   * 单次请求（不自动重试）。
   *
   * 订单上传是写操作。原实现在这里对 199/200/5xx 自动重发，会与引擎的
   * 「先查后重试」叠加，导致副作用接口在未确认前被重复提交。
   * 现统一改为：抛出带 retryable 标记的错误，由引擎决定是否先查再重发。
   */
  async _post(path, biz) {
    const params = { ...this._commonParams(), biz: JSON.stringify(biz ?? {}) };
    params.sign = signParams(this.appSecret, params);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response;
    try {
      response = await this.fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
          Accept: 'application/json',
        },
        body: new URLSearchParams(params).toString(),
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      throw new JushuitanError(`聚水潭请求失败（网络）: ${error.message}`, {
        endpoint: path,
        retryable: true,
      });
    }
    clearTimeout(timer);

    const text = await response.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new JushuitanError(`聚水潭返回非 JSON（HTTP ${response.status}）`, {
        httpStatus: response.status,
        endpoint: path,
        retryable: response.status >= 500,
        raw: text.slice(0, 500),
      });
    }

    if (!response.ok) {
      throw new JushuitanError(`聚水潭 HTTP ${response.status}: ${payload?.msg || ''}`, {
        code: payload?.code,
        httpStatus: response.status,
        endpoint: path,
        retryable: response.status >= 500,
        raw: payload,
      });
    }

    if (payload.code !== 0) {
      throw new JushuitanError(`聚水潭 code=${payload.code}: ${payload.msg || ''}`, {
        code: payload.code,
        httpStatus: response.status,
        endpoint: path,
        retryable: RETRYABLE_CODES.has(Number(payload.code)),
        raw: payload,
      });
    }

    return payload;
  }

  /**
   * 订单上传（/open/jushuitan/orders/upload）
   * - 一次最多 50 单；本实现固定单条上传，便于逐条幂等与可观测。
   * - 官方明确：按 shop_id + so_id 判断更新，重复上传发货前可更新。
   * 返回 datas[0]（含 o_id / issuccess / msg）。
   */
  async uploadOrder(order) {
    const payload = await this._post('/open/jushuitan/orders/upload', [order]);
    const datas = payload?.data?.datas;
    if (!Array.isArray(datas) || datas.length === 0) {
      throw new JushuitanError('聚水潭订单上传返回缺少 datas', {
        endpoint: '/open/jushuitan/orders/upload',
        raw: payload,
      });
    }
    return { raw: payload, result: datas[0] };
  }

  /**
   * 发货信息查询（/open/logistic/query）
   * - page_size 最大 50，默认 30
   * - modified_begin / modified_end 必须同时存在，间隔不超过 7 天
   * - date_type 默认发货时间；0=修改时间 1=制单日期 2=订单日期 3=发货时间
   * - so_ids 最多 20 个，传 so_ids 时除时间条件外不受其他条件限制
   */
  async queryLogistics({ shopId, soIds, modifiedBegin, modifiedEnd, pageIndex = 1, pageSize = 50, dateType = 0 }) {
    const biz = {
      page_index: pageIndex,
      page_size: Math.min(Math.max(1, pageSize), 50),
      date_type: dateType,
    };
    if (shopId) biz.shop_id = Number(shopId);
    if (Array.isArray(soIds) && soIds.length) biz.so_ids = soIds.slice(0, 20);
    if (modifiedBegin) biz.modified_begin = modifiedBegin;
    if (modifiedEnd) biz.modified_end = modifiedEnd;

    const payload = await this._post('/open/logistic/query', biz);
    const data = payload?.data || {};
    return {
      raw: payload,
      orders: Array.isArray(data.orders) ? data.orders : [],
      pageIndex: data.page_index,
      pageSize: data.page_size,
      dataCount: data.data_count,
      pageCount: data.page_count,
      hasNext: data.has_next === true,
    };
  }

  /**
   * 售后上传（/open/aftersale/upload）。
   *
   * 官方依据：https://openweb.jushuitan.com/dev-doc?docType=9&docId=41
   * - biz 为数组，本实现固定单条上传，便于逐单幂等与可观测
   * - 每项必填 shop_id / outer_as_id / so_id / type / question_type / refund / payment / items
   * - items[].type 枚举：退货 / 换货 / 其它 / 补发
   * - 换货单必须同时传一条 type=退货 与一条 type=换货 的明细
   * - 作废状态的售后单上传修改无效
   *
   * 写操作：本方法不自动重试，网络不确定时由引擎先查后重发。
   */
  async uploadAfterSale(afterSale) {
    const payload = await this._post('/open/aftersale/upload', [afterSale]);
    const datas = payload?.data?.datas;
    if (!Array.isArray(datas) || datas.length === 0) {
      throw new JushuitanError('聚水潭售后上传返回缺少 datas', {
        endpoint: '/open/aftersale/upload',
        raw: payload,
      });
    }
    return { raw: payload, result: datas[0] };
  }

  /**
   * 售后查询（/open/refund/single/query）。
   *
   * 官方要求用 start_ts（SQL Server 行版本号）做增量分页，配 is_get_total=false；
   * 不要用 modified_begin/end 时间分页（官方明说会漏单）。
   *
   * @param {object} opts
   * @param {number} opts.startTs 增量起点（上一轮返回的最大 ts）
   * @param {number} [opts.pageIndex]
   * @param {number} [opts.pageSize] 最大 50
   */
  async queryRefunds({ startTs, pageIndex = 1, pageSize = 50, soIds } = {}) {
    const biz = {
      page_index: pageIndex,
      page_size: Math.min(Math.max(1, pageSize), 50),
      is_get_total: false,
    };
    if (startTs !== undefined && startTs !== null) biz.start_ts = Number(startTs);
    if (Array.isArray(soIds) && soIds.length) biz.so_ids = soIds.slice(0, 20);

    const payload = await this._post('/open/refund/single/query', biz);
    const data = payload?.data || {};
    // 官方 respJsonSchema（docId=38）确认列表字段为 data.datas；
    // 兼容读取 data.lists 以防平台版本差异，两者都存在时以 datas 为准。
    const lists = Array.isArray(data.datas)
      ? data.datas
      : Array.isArray(data.lists)
        ? data.lists
        : [];
    return {
      raw: payload,
      refunds: lists,
      pageIndex: data.page_index,
      pageSize: data.page_size,
      // 官方分页：has_next 为真则继续
      hasNext: data.has_next === true,
    };
  }
}

module.exports = {
  JushuitanClient,
  JushuitanError,
  signParams,
  parseRowversion,
  ENDPOINTS,
  TOKEN_LIFETIME_SECONDS,
  REFRESH_MIN_AGE_SECONDS,
  REFRESH_WINDOW_SECONDS,
};
