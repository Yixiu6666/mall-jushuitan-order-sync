/**
 * 同步引擎：商城 -> 聚水潭（上传），聚水潭 -> 商城（发货回传）。
 *
 * 硬性安全规则：
 * - 真实模式下默认 paused，必须人工点「启动」。
 * - 上传前按「已付款 + 待发货 + 快递发货 + 非售后」逐条判定，不满足即记 skipped 并给原因。
 * - 幂等：以 (shop_id, so_id=order_code) 为键。已成功上传的不重复上传；
 *   聚水潭官方也按 shop_id + so_id 更新（发货前可更新），但本实现仍以本地映射为准，
 *   避免对已进入发货的订单重复推送。
 * - 响应不确定（超时/网络错误）时，先按 so_id 查询确认，再决定是否重试，不盲目重发。
 * - 回传前必须证明「整单发货 + 单一有效物流单号 + 物流公司可映射」。
 * - 异常单条隔离：一条失败不影响其余订单。
 * - 全程串行 + 分布式锁，避免并发重复写。
 */

const crypto = require('crypto');

const { parseRowversion } = require('./jushuitan');
const { evaluateUploadEligibility, evaluateShipBack, buildJushuitanOrder, MALL_STATUS } = require('./mapping');
const {
  buildJushuitanAfterSale,
  mapJstResultToMall,
  isMallAfterSaleTerminal,
  MALL_AS_STATUS,
} = require('./aftersale');

const DEFAULT_LOCK_TTL_MS = 10 * 60 * 1000;
/**
 * 单轮执行时间预算。
 * CloudBase 函数默认超时 60 秒，超时后整轮结果丢失且锁要等 TTL 过期。
 * 因此引擎在剩余预算不足时主动停止拉取新订单，完成已取订单的处理并落库，
 * 下一轮从游标处继续。预留 12 秒用于收尾（写游标、写统计、释放锁）。
 */
const DEFAULT_TIME_BUDGET_MS = 45_000;
/**
 * 售后扫描候选窗口：只看这段时间内有变化（上传/回传）的订单。
 * 商城售后单通常在下单后数小时内产生，24 小时覆盖绝大多数场景；
 * 更早的售后由人工在「待处理」或手动执行时处理，不做全量回溯。
 */
const DEFAULT_AFTER_SALE_SCAN_WINDOW_HOURS = 24;
const DEFAULT_BATCH_LIMITS = {
  upload: 100, // 单轮最多上传 100 单（约 100 次上传调用）
  shipBack: 50, // 单轮最多回传 50 单（每单含详情 + 物流查询，较慢）
  retry: 50,
  afterSaleUpload: 50, // 单轮最多上传 50 张售后单
  afterSaleQuery: 50, // 单轮最多拉取 50 条聚水潭售后变更
  afterSaleScanOrders: 50, // 单轮最多查询 50 个订单的售后详情（独立小配额，不挤占主链路）
};

class SyncEngine {
  constructor({
    store,
    settings,
    clients, // { mall, jst, mode }
    onTokenRenewed, // 可选：令牌自动续期成功后持久化新凭证
    clock = () => Date.now(),
    logger = { info() {}, warn() {}, error() {} },
    timeBudgetMs = DEFAULT_TIME_BUDGET_MS,
    batchLimits = {},
  }) {
    this.store = store;
    this.settings = settings;
    this.mall = clients.mall;
    this.jst = clients.jst;
    this.mode = clients.mode;
    this.onTokenRenewed = onTokenRenewed || null;
    this.timeBudgetMs = Number(timeBudgetMs);
    this.batchLimits = { ...DEFAULT_BATCH_LIMITS, ...batchLimits };
    this.clock = clock;
    this.logger = logger;
    this.lockOwner = `owner-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    // 模拟与生产使用不同的锁名与游标键，避免模式切换时互相串数据
    this.scope = this.mode === 'mock' ? 'mock' : 'real';
    this.lockName = `sync-run:${this.scope}`;
    this.cursorKey = `mallCursor:${this.scope}`;
    // 售后游标独立于订单游标：聚水潭 start_ts 是 SQL Server 行版本号，与商城更新时间不同量纲
    this.afterSaleCursorKey = `jstAfterSaleTs:${this.scope}`;
    this.stateKeys = {
      running: `running:${this.scope}`,
      nextRunAt: `nextRunAt:${this.scope}`,
      lastRunAt: `lastRunAt:${this.scope}`,
    };
  }

  nowSeconds() {
    return Math.floor(this.clock() / 1000);
  }

  /** 本轮剩余执行时间（毫秒）。由 runOnce 在开始时设置 deadline。 */
  remainingMs() {
    if (!this.deadline) return Number.POSITIVE_INFINITY;
    return this.deadline - this.clock();
  }

  /** 预算不足以安全处理下一单时返回 true。 */
  isOutOfBudget() {
    return this.remainingMs() < 8_000;
  }

  /**
   * 聚水潭令牌自动续期（官方 docId=23）。
   *
   * 规则：
   * - 距获取满 15 天才允许刷新，到期前 12 小时内必须刷新
   * - 本实现在「满 15 天」后每轮都尝试续期，不等到最后 12 小时：
   *   云端无人值守，等到窗口才动作容易因连续失败而彻底过期
   * - 刷新是写操作且 refresh_token 会轮换，失败不自动重发；
   *   本轮失败只记日志，下一轮再试
   * - 令牌缺失或已过期时自动调 initToken 重新获取（code 为自定义六位串，无需人工授权）
   * - 获取/续期失败时记可操作的错误并中断本轮，避免用失效令牌空转
   *
   * @returns {Promise<{action: string, reason?: string}>}
   */
  async ensureFreshToken(runId) {
    if (this.mode !== 'real' || !this.jst || typeof this.jst.tokenStatus !== 'function') {
      return { action: 'skipped', reason: 'NOT_APPLICABLE' };
    }
    const status = this.jst.tokenStatus(this.nowSeconds());

    // 令牌缺失（首次启动、或从未配置过）：自动获取。
    // 官方 docId=23 的 code 是调用方自定义的六位字符串，不需要用户去后台取。
    if (!this.jst.accessToken || status.level === 'missing') {
      return this.acquireInitialToken(runId, 'TOKEN_MISSING');
    }

    if (status.level === 'expired') {
      // 令牌已过期：不再要求「人工重新授权」——initToken 不需要人工介入，直接重新获取。
      return this.acquireInitialToken(runId, 'TOKEN_EXPIRED');
    }
    if (status.level !== 'ok' && status.level !== 'expiring') {
      return { action: 'skipped', reason: status.reason || status.level };
    }

    try {
      const renewed = await this.jst.refreshToken();
      this.applyToken(renewed);
      if (this.onTokenRenewed) await this.onTokenRenewed(renewed);
      await this.store.addLog({
        run_id: runId,
        order_code: null,
        direction: 'jst->mall',
        action: 'token',
        status: 'success',
        reason: 'AUTO_REFRESHED',
        detail: JSON.stringify({ expires_in: renewed.expiresIn }),
        created_at: this.nowSeconds(),
      });
      return { action: 'refreshed' };
    } catch (error) {
      await this.store.addLog({
        run_id: runId,
        order_code: null,
        direction: 'jst->mall',
        action: 'token',
        status: 'failed',
        reason: 'AUTO_REFRESH_FAILED',
        detail: JSON.stringify({ message: error.message }).slice(0, 2000),
        created_at: this.nowSeconds(),
      });
      return { action: 'failed', reason: 'AUTO_REFRESH_FAILED' };
    }
  }

  /** 把新令牌写入内存中的客户端，本轮后续请求立即生效。 */
  applyToken(token) {
    this.jst.accessToken = token.accessToken;
    this.jst.refreshTokenValue = token.refreshToken;
    this.jst.tokenObtainedAt = token.obtainedAt;
  }

  /**
   * 自动获取初始令牌（首次启动 / 令牌过期）。
   *
   * 官方 docId=23：getInitToken 的 code 是调用方自定义的六位字符串，
   * 不需要用户去聚水潭后台取，也不需要浏览器授权跳转。
   * 失败时给出可操作的错误（App Secret 错、IP 未加白名单等），并落执行记录，不静默。
   */
  async acquireInitialToken(runId, reason) {
    try {
      const token = await this.jst.initToken();
      this.applyToken(token);
      if (this.onTokenRenewed) await this.onTokenRenewed(token);
      await this.store.addLog({
        run_id: runId,
        order_code: null,
        direction: 'jst->mall',
        action: 'token',
        status: 'success',
        reason: 'AUTO_INIT_TOKEN',
        detail: JSON.stringify({ trigger: reason, expires_in: token.expiresIn }),
        created_at: this.nowSeconds(),
      });
      return { action: 'acquired' };
    } catch (error) {
      await this.store.addLog({
        run_id: runId,
        order_code: null,
        direction: 'jst->mall',
        action: 'token',
        status: 'failed',
        reason: 'JST_INIT_TOKEN_FAILED',
        detail: JSON.stringify({
          trigger: reason,
          message: error.message,
          code: error.code,
          hint: '请检查聚水潭 App Key / App Secret 是否正确，以及本机出口 IP 是否已加入聚水潭 IP 白名单',
        }).slice(0, 2000),
        created_at: this.nowSeconds(),
      });
      return { action: 'failed', reason: 'JST_INIT_TOKEN_FAILED' };
    }
  }

  /**
   * 物流公司映射：优先使用聚水潭编码（lc_id）精确匹配，
   * 其次用名称匹配；都不匹配则进入异常，不猜测。
   */
  resolveExpressCode(jstCode, jstName) {
    const map = this.settings.expressMapping || {};
    const code = String(jstCode || '').trim();
    const name = String(jstName || '').trim();
    if (code && map[code]) return { ok: true, expressCode: map[code], matchedBy: 'code' };
    if (name && map[name]) return { ok: true, expressCode: map[name], matchedBy: 'name' };
    // 未配置映射时，聚水潭编码通常即商城编码（如 SF / YTO / ZTO），但必须显式开启才透传
    if (this.settings.allowPassThroughExpress === true && code) {
      return { ok: true, expressCode: code, matchedBy: 'passthrough' };
    }
    return { ok: false, reason: `UNKNOWN_EXPRESS:${code || name || 'EMPTY'}` };
  }

  /**
   * 拉取商城待发货订单（type=3 按更新时间）。
   * 游标重叠 5 分钟，避免边界漏单；去重由 order_links 保证。
   *
   * 返回 { orders, complete }：
   * - complete=false 表示触及翻页上限（或中途失败），本窗口数据不完整，
   *   调用方不得推进游标，否则会永久漏掉剩余订单。
   */
  async fetchMallOrders(window) {
    const orders = [];
    let page = 1;
    const pageSize = 50;
    const maxPages = 40; // 单次最多 2000 单，防止异常情况下无限翻页

    while (page <= maxPages) {
      let result;
      try {
        result = await this.mall.listOrders({
          startTime: window.startTime,
          endTime: window.endTime,
          statusList: [2],
          expressType: 1,
          currentIndex: page,
          pageSize,
        });
      } catch (error) {
        // 任一页失败即视为窗口不完整，不推进游标
        this.logger.warn(`[mall] 拉单第 ${page} 页失败: ${error.message}`);
        return { orders, complete: false, reason: 'PAGE_FAILED', page };
      }
      orders.push(...result.records);
      // 只有服务端明确表示「没有下一页」才算读完。
      // 空页 + hasMore=true 是异常信号（可能上游分页抖动），必须视为未读完，
      // 否则会推进游标导致漏单。
      if (!result.hasMore) {
        return { orders, complete: true };
      }
      if (result.records.length === 0) {
        return { orders, complete: false, reason: 'EMPTY_PAGE_BUT_HAS_MORE', page };
      }
      page += 1;
    }
    // 触及上限：窗口未读完
    return { orders, complete: false, reason: 'PAGE_LIMIT', page: maxPages };
  }

  /**
   * 不确定响应的兜底：先用 so_id 查一次，确认是否已存在。
   * 官方 /open/logistic/query 支持 so_ids（最多 20 个），传 so_ids 时除时间条件外不受其他条件限制。
   * 注意：该接口只返回「已发货」订单，未发货订单查不到。因此查询不到不代表未上传，
   * 只能说明「尚未发货」。本方法仅用于避免对已发货订单重复上传。
   */
  async confirmUploadedOnJst(shopId, soId) {
    try {
      const res = await this.jst.queryLogistics({ shopId, soIds: [soId] });
      return res.orders.some((r) => String(r.so_id) === String(soId));
    } catch (error) {
      this.logger.warn(`[jst] 确认上传状态失败 so_id=${soId}: ${error.message}`);
      return false;
    }
  }

  async uploadOne(order, runId) {
    const orderCode = String(order.order_code);
    const log = async (action, status, reason, detail) => {
      await this.store.addLog({
        run_id: runId,
        order_code: orderCode,
        direction: 'mall->jst',
        action,
        status,
        reason,
        detail: detail ? JSON.stringify(detail).slice(0, 2000) : null,
        created_at: this.nowSeconds(),
      });
    };

    const existing = await this.store.getOrderLink(orderCode);
    // 店铺编号是聚水潭必填项（缺失会被官方以 130 店铺编号不存在拒绝）。
    // 配置缺失属于环境问题而非单据问题：记 pending 并跳过，不消耗重试配额，
    // 也不把 shop_id=null 的报文发出去。
    if (!this.settings.jstShopId) {
      await log('upload', 'pending', 'JST_SHOP_ID_NOT_CONFIGURED');
      await this.store.upsertOrderLink({
        order_code: orderCode,
        status: 'pending_action',
        last_error: 'JST_SHOP_ID_NOT_CONFIGURED',
        next_retry_at: null,
      });
      return { kind: 'pending', reason: 'JST_SHOP_ID_NOT_CONFIGURED' };
    }
    // 已进入 ERP 流程的订单（无论后续发货成功与否）都不得再次上传：
    // 聚水潭按 shop_id + so_id 更新，重复推送可能覆盖 ERP 内已发生的操作。
    if (existing && ['uploaded', 'delivered', 'pending_action'].includes(existing.status)) {
      await log('upload', 'skipped', `ALREADY_IN_ERP:${existing.status}`);
      return { kind: 'skipped' };
    }
    // 上传失败单由独立的重试扫描处理；正常窗口扫描不得重复触达未到期项
    if (existing && existing.status === 'upload_failed' && !this.isRetryDue(existing)) {
      await log('upload', 'skipped', 'RETRY_NOT_DUE', { next_retry_at: existing.next_retry_at });
      return { kind: 'skipped' };
    }

    const eligibility = evaluateUploadEligibility(order, { now: this.clock() });
    if (!eligibility.eligible) {
      await log('upload', 'skipped', eligibility.reason);
      await this.store.upsertOrderLink({
        order_code: orderCode,
        status: 'skipped',
        last_error: eligibility.reason,
      });
      return { kind: 'skipped', reason: eligibility.reason };
    }
    // 本工具已跟踪到该订单存在活跃售后时不上传（售后段会单独处理）
    const activeAfterSale = (await this.store.listAfterSaleLinksByOrder(orderCode)).find((as) =>
      [1, 2, 3, 4].includes(Number(as.mall_status)),
    );
    if (activeAfterSale) {
      const reason = `MALL_AFTERSALE_IN_PROGRESS:${activeAfterSale.after_sale_sn}`;
      await log('upload', 'skipped', reason);
      await this.store.upsertOrderLink({ order_code: orderCode, status: 'skipped', last_error: reason });
      return { kind: 'skipped', reason };
    }

    let payload;
    try {
      payload = buildJushuitanOrder(order, {
        shopId: this.settings.jstShopId,
        skuMapping: this.settings.skuMapping || {},
        amountSource: 'list',
      });
    } catch (error) {
      await log('upload', 'failed', 'BUILD_PAYLOAD_FAILED', { message: error.message });
      await this.store.upsertOrderLink({
        order_code: orderCode,
        status: 'upload_failed',
        last_error: error.message,
        next_retry_at: this.nextRetryAt(Number(existing?.attempt_count || 0)),
      });
      return { kind: 'failed', reason: error.message };
    }

    const payloadHash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    // 同一订单内容未变且已上传过，不重复推送
    if (existing && existing.status === 'uploaded' && existing.payload_hash === payloadHash) {
      await log('upload', 'skipped', 'UNCHANGED_PAYLOAD');
      return { kind: 'skipped' };
    }

    try {
      const { result } = await this.jst.uploadOrder(payload);
      // 响应不明确成功（无 datas / 无 issuccess / o_id 为空）一律按不确定处理，
      // 不写 uploaded，避免把「没进 ERP」当成已上传。
      if (result?.issuccess === false) {
        await log('upload', 'failed', result?.msg || 'JST_REJECTED', { result });
        await this.store.upsertOrderLink({
          order_code: orderCode,
          status: 'upload_failed',
          last_error: result?.msg || 'JST_REJECTED',
          payload_hash: payloadHash,
          next_retry_at: this.nextRetryAt(Number(existing?.attempt_count || 0)),
        });
        return { kind: 'failed', reason: result?.msg };
      }
      if (result?.issuccess !== true) {
        await log('upload', 'failed', 'AMBIGUOUS_UPLOAD_RESPONSE', { result });
        await this.store.upsertOrderLink({
          order_code: orderCode,
          status: 'upload_failed',
          last_error: 'AMBIGUOUS_UPLOAD_RESPONSE',
          payload_hash: payloadHash,
          next_retry_at: this.nextRetryAt(Number(existing?.attempt_count || 0)),
        });
        return { kind: 'failed', reason: 'AMBIGUOUS_UPLOAD_RESPONSE' };
      }
      const oId = result?.o_id ? String(result.o_id) : null;
      await log('upload', 'success', null, { o_id: oId });
      await this.store.upsertOrderLink({
        order_code: orderCode,
        jst_o_id: oId,
        jst_so_id: orderCode,
        shop_id: this.settings.jstShopId,
        status: 'uploaded',
        uploaded_at: this.nowSeconds(),
        last_error: null,
        payload_hash: payloadHash,
      });
      return { kind: 'uploaded', oId };
    } catch (error) {
      // 不确定响应：先查后重试
      if (error.retryable) {
        const confirmed = await this.confirmUploadedOnJst(this.settings.jstShopId, orderCode);
        if (confirmed) {
          await log('upload', 'success', 'CONFIRMED_AFTER_UNCERTAIN_RESPONSE');
          await this.store.upsertOrderLink({
            order_code: orderCode,
            jst_so_id: orderCode,
            shop_id: this.settings.jstShopId,
            status: 'uploaded',
            uploaded_at: this.nowSeconds(),
            payload_hash: payloadHash,
          });
          return { kind: 'uploaded' };
        }
      }
      await log('upload', 'failed', error.retryable ? 'UNCERTAIN_RESPONSE' : 'JST_ERROR', {
        message: error.message,
        code: error.code,
      });
      await this.store.upsertOrderLink({
        order_code: orderCode,
        status: 'upload_failed',
        last_error: error.message,
        payload_hash: payloadHash,
        next_retry_at: this.nextRetryAt(Number(existing?.attempt_count || 0)),
      });
      return { kind: 'failed', reason: error.message };
    }
  }

  /**
   * 上传失败后的下次重试时间：指数退避，上限 6 小时。
   * attempt_count 存在订单关联上，每次 upsert 自增。
   * 独立于商城「更新时间」窗口，避免窗口滑过后旧失败单永远漏掉。
   */
  nextRetryAt(attemptCount = 0) {
    const base = Math.min(60 * 2 ** Math.min(attemptCount, 8), 6 * 3600);
    return this.nowSeconds() + base;
  }

  isRetryDue(link) {
    if (!link) return false;
    const next = Number(link.next_retry_at || 0);
    return !next || next <= this.nowSeconds();
  }

  // ==================== 售后同步 ====================

  /**
   * 不确定响应的兜底：售后上传按 outer_as_id 精确查询，确认 ERP 侧是否已存在。
   * 查询失败或查不到都返回 false（视为未确认），由调用方落 upload_failed 等待重试，
   * 绝不把「查不到」当成「未上传」而立即重发——重试由下一轮的退避扫描统一处理。
   */
  async confirmAfterSaleOnJst(shopId, outerAsId) {
    try {
      const res = await this.jst.queryRefunds({ shopId, soIds: [], pageIndex: 1, pageSize: 50, outerAsIds: [outerAsId] });
      return (res.refunds || []).some((r) => String(r.outer_as_id) === String(outerAsId));
    } catch (error) {
      this.logger.warn(`[jst] 确认售后上传状态失败 outer_as_id=${outerAsId}: ${error.message}`);
      return false;
    }
  }

  /**
   * 商城售后单 → 聚水潭售后上传（单条）。
   *
   * 幂等：after_sale_sn 主键。已上传成功的不重复上传；
   * 商城侧已终态（已拒绝/已关闭）的不再上传，避免把人工结论覆盖回 ERP。
   * 响应不确定（超时/限流）：先查后重发，查不到不立即重发。
   */
  async uploadAfterSaleOne(record, runId, { force = false } = {}) {
    const afterSaleSn = String(record.after_sale_sn);
    const orderCode = String(record.order_sn || '');
    const log = async (action, status, reason, detail) => {
      await this.store.addLog({
        run_id: runId,
        order_code: orderCode || null,
        direction: 'mall->jst',
        action,
        status,
        reason,
        detail: detail ? JSON.stringify(detail).slice(0, 2000) : null,
        created_at: this.nowSeconds(),
      });
    };

    const existing = await this.store.getAfterSaleLink(afterSaleSn);
    const mallStatus = Number(record.refund_status);
    const refundCents = Math.round(Number(record.refund_price || 0));
    const baseFields = {
      after_sale_sn: afterSaleSn,
      order_code: orderCode,
      outer_as_id: afterSaleSn,
      mall_status: mallStatus,
      type: String(record.type || ''),
      return_type: Number(record.return_type) || null,
      refund_price: refundCents,
    };

    // 商城侧已终态：只对齐本地状态，不再上传
    if (isMallAfterSaleTerminal(mallStatus)) {
      if (existing && existing.sync_status !== 'skipped') {
        await this.store.upsertAfterSaleLink({
          ...baseFields,
          sync_status: 'skipped',
          last_error: `MALL_AFTERSALE_TERMINAL:${mallStatus}`,
          next_retry_at: null,
          payload_hash: existing.payload_hash,
          uploaded_at: existing.uploaded_at,
        });
        await log('aftersale-upload', 'skipped', `MALL_AFTERSALE_TERMINAL:${mallStatus}`);
      }
      return { kind: 'skipped', reason: `MALL_AFTERSALE_TERMINAL:${mallStatus}` };
    }

    // 已成功上传：不重复上传（金额或状态变化时才允许更新，见下方 hash 判断）
    if (existing?.sync_status === 'uploaded') {
      let payload;
      try {
        payload = buildJushuitanAfterSale(record, {
          shopId: this.settings.jstShopId,
          skuMapping: this.settings.skuMapping || {},
        });
      } catch {
        // 报文构造失败不影响「已上传」结论，按未变化处理
        payload = null;
      }
      const hash = payload
        ? crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex')
        : existing.payload_hash;
      if (hash === existing.payload_hash) {
        await log('aftersale-upload', 'skipped', 'UNCHANGED_PAYLOAD');
        return { kind: 'skipped', reason: 'UNCHANGED_PAYLOAD' };
      }
      // 内容变化（如金额/状态）：走下方正常上传路径更新 ERP
    }

    // 未到期不重试（手动执行 force 绕过退避）
    if (!force && existing?.sync_status === 'upload_failed' && !this.isRetryDue(existing)) {
      await log('aftersale-upload', 'skipped', 'RETRY_NOT_DUE', { next_retry_at: existing.next_retry_at });
      return { kind: 'skipped', reason: 'RETRY_NOT_DUE' };
    }

    // 店铺编号未配置：环境问题，记 pending 等人工补配置，不进入失败重试循环
    if (!this.settings.jstShopId) {
      await log('aftersale-upload', 'pending', 'JST_SHOP_ID_NOT_CONFIGURED');
      await this.store.upsertAfterSaleLink({
        ...baseFields,
        sync_status: 'pending',
        last_error: 'JST_SHOP_ID_NOT_CONFIGURED',
        next_retry_at: null,
      });
      return { kind: 'pending', reason: 'JST_SHOP_ID_NOT_CONFIGURED' };
    }

    let payload;
    try {
      payload = buildJushuitanAfterSale(record, {
        shopId: this.settings.jstShopId,
        skuMapping: this.settings.skuMapping || {},
      });
    } catch (error) {
      await log('aftersale-upload', 'failed', 'BUILD_PAYLOAD_FAILED', { message: error.message });
      await this.store.upsertAfterSaleLink({
        ...baseFields,
        sync_status: 'upload_failed',
        last_error: error.message,
        next_retry_at: this.nextRetryAt(Number(existing?.attempt_count || 0)),
      });
      return { kind: 'failed', reason: error.message };
    }

    const payloadHash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    if (existing?.payload_hash === payloadHash && existing?.sync_status === 'uploaded') {
      await log('aftersale-upload', 'skipped', 'UNCHANGED_PAYLOAD');
      return { kind: 'skipped', reason: 'UNCHANGED_PAYLOAD' };
    }

    try {
      const { result } = await this.jst.uploadAfterSale(payload);
      if (result?.issuccess !== true) {
        const reason = result?.msg || 'AMBIGUOUS_AFTERSALE_RESPONSE';
        await log('aftersale-upload', 'failed', reason, { result });
        await this.store.upsertAfterSaleLink({
          ...baseFields,
          sync_status: 'upload_failed',
          last_error: reason,
          payload_hash: payloadHash,
          next_retry_at: this.nextRetryAt(Number(existing?.attempt_count || 0)),
        });
        return { kind: 'failed', reason };
      }
      await log('aftersale-upload', 'success', null, { as_id: result.as_id });
      await this.store.upsertAfterSaleLink({
        ...baseFields,
        jst_as_id: result.as_id ? String(result.as_id) : existing?.jst_as_id ?? null,
        sync_status: 'uploaded',
        payload_hash: payloadHash,
        uploaded_at: this.nowSeconds(),
        last_error: null,
        next_retry_at: null,
      });
      return { kind: 'uploaded', asId: result.as_id };
    } catch (error) {
      if (error.retryable) {
        const confirmed = await this.confirmAfterSaleOnJst(this.settings.jstShopId, afterSaleSn);
        if (confirmed) {
          await log('aftersale-upload', 'success', 'CONFIRMED_AFTER_UNCERTAIN_RESPONSE');
          await this.store.upsertAfterSaleLink({
            ...baseFields,
            sync_status: 'uploaded',
            payload_hash: payloadHash,
            uploaded_at: existing?.uploaded_at ?? this.nowSeconds(),
            last_error: null,
            next_retry_at: null,
          });
          return { kind: 'uploaded' };
        }
      }
      await log('aftersale-upload', 'failed', error.retryable ? 'UNCERTAIN_RESPONSE' : 'JST_ERROR', {
        message: error.message,
        code: error.code,
      });
      await this.store.upsertAfterSaleLink({
        ...baseFields,
        sync_status: 'upload_failed',
        last_error: error.message,
        payload_hash: payloadHash,
        next_retry_at: this.nextRetryAt(Number(existing?.attempt_count || 0)),
      });
      return { kind: 'failed', reason: error.message };
    }
  }

  /**
   * 聚水潭售后结果 → 商城。
   *
   * 能力边界：商城开放平台只有售后「查询」，没有退款审核/执行/状态写入接口。
   * 因此这里只做「读商城现状 + 生成人工待办」，绝不调用任何商城写接口。
   */
  async applyJstAfterSaleResult(refund, runId) {
    const outerAsId = String(refund.outer_as_id || '').trim();
    if (!outerAsId) return { kind: 'skipped', reason: 'OUTER_AS_ID_MISSING' };
    const link = await this.store.getAfterSaleLink(outerAsId);
    if (!link) return { kind: 'skipped', reason: 'AFTERSALE_NOT_TRACKED' };

    const orderCode = String(link.order_code);
    const log = async (status, reason, detail) => {
      await this.store.addLog({
        run_id: runId,
        order_code: orderCode,
        direction: 'jst->mall',
        action: 'aftersale-status',
        status,
        reason,
        detail: detail ? JSON.stringify(detail).slice(0, 2000) : null,
        created_at: this.nowSeconds(),
      });
    };

    let mallStatus = Number(link.mall_status);
    // 先读商城最新售后状态，避免用过期状态判断「能否推进」
    try {
      const detail = await this.mall.getAfterSaleDetail({ afterSaleSn: outerAsId });
      const current = (detail.records || []).find((r) => String(r.after_sale_sn) === outerAsId);
      if (current) mallStatus = Number(current.refund_status);
    } catch (error) {
      await log('pending', 'MALL_AFTERSALE_DETAIL_UNAVAILABLE', { message: error.message });
      await this.store.upsertAfterSaleLink({
        ...link,
        jst_status: refund.status,
        jst_shop_status: refund.shop_status,
        sync_status: 'pending',
        last_error: 'MALL_AFTERSALE_DETAIL_UNAVAILABLE',
        next_retry_at: this.nextRetryAt(Number(link.attempt_count || 0)),
      });
      return { kind: 'pending', reason: 'MALL_AFTERSALE_DETAIL_UNAVAILABLE' };
    }

    const jstRefundYuan = Number(refund.refund);
    const jstRefundCents = Number.isFinite(jstRefundYuan) ? Math.round(jstRefundYuan * 100) : null;
    const verdict = mapJstResultToMall({
      jstStatus: refund.status,
      jstShopStatus: refund.shop_status,
      mallStatus,
      returnType: link.return_type,
      refundCents: Number(link.refund_price),
      jstRefundCents,
      hasReturnLogistics: Boolean(refund.l_id || refund.logistics_company),
    });

    if (verdict.action === 'none') {
      await log('skipped', verdict.reason);
      await this.store.upsertAfterSaleLink({
        ...link,
        mall_status: mallStatus,
        jst_status: refund.status,
        jst_shop_status: refund.shop_status,
        sync_status: link.sync_status === 'upload_failed' ? 'upload_failed' : 'uploaded',
        last_error: null,
        next_retry_at: null,
      });
      return { kind: 'skipped', reason: verdict.reason };
    }

    // verdict.action === 'pending'：商城无写入接口，只能落待办
    await log('pending', verdict.reason, {
      target_mall_status: verdict.targetMallStatus,
      jst_status: refund.status,
      jst_shop_status: refund.shop_status,
    });
    await this.store.upsertAfterSaleLink({
      ...link,
      mall_status: mallStatus,
      jst_status: refund.status,
      jst_shop_status: refund.shop_status,
      sync_status: 'pending_write',
      last_error: verdict.reason,
      next_retry_at: null,
    });
    return { kind: 'pending', reason: verdict.reason };
  }

  /**
   * 聚水潭 -> 商城：查询已上传订单的发货信息并回传。
   * 只在「整单发货 + 单包裹 + 单一物流单号 + 物流公司可映射」时调用商城发货接口。
   */
  async shipBackOne(link, runId, { force = false } = {}) {
    const orderCode = String(link.order_code);
    const log = async (action, status, reason, detail) => {
      await this.store.addLog({
        run_id: runId,
        order_code: orderCode,
        direction: 'jst->mall',
        action,
        status,
        reason,
        detail: detail ? JSON.stringify(detail).slice(0, 2000) : null,
        created_at: this.nowSeconds(),
      });
    };
    const markPending = async (reason) => {
      const current = await this.store.getOrderLink(orderCode);
      await this.store.upsertOrderLink({
        order_code: orderCode,
        status: 'pending_action',
        last_error: reason,
        // 待处理退避：避免长期无解的异常单每轮重复占用回传配额，饿死新订单。
        // 指数退避，上限 6 小时；人工在界面处理后可手动执行立即重试。
        next_retry_at: this.nextRetryAt(Number(current?.attempt_count || 0)),
      });
      return { kind: 'pending', reason };
    };

    // ---- 步骤 0：先读商城详情，拿不到证据就不动 ----
    // 详情是唯一可信的商品行身份与当前状态来源，缺失即视为无法证明。
    let detail = null;
    try {
      detail = await this.mall.getOrderDetail(orderCode);
    } catch (error) {
      await log('shipback', 'pending', 'MALL_DETAIL_UNAVAILABLE', { message: error.message });
      return markPending('MALL_DETAIL_UNAVAILABLE');
    }
    if (!detail || !detail.order_sn) {
      await log('shipback', 'pending', 'MALL_DETAIL_MISSING');
      return markPending('MALL_DETAIL_MISSING');
    }
    if (String(detail.order_sn) !== orderCode) {
      await log('shipback', 'pending', 'MALL_DETAIL_ORDER_MISMATCH', {
        requested: orderCode,
        returned: String(detail.order_sn),
      });
      return markPending('MALL_DETAIL_ORDER_MISMATCH');
    }

    // 商城状态必须是「待发货」才允许由本工具发货。
    // 已发货（3）、已完成（4）、已关闭（5）都不能写，避免覆盖人工操作或复活关闭单。
    const mallStatus = Number(detail.status);
    if (mallStatus !== MALL_STATUS.PENDING_SHIP) {
      const reason = `MALL_STATUS_NOT_SHIPPABLE:${mallStatus}`;
      await log('shipback', 'pending', reason, {
        status: mallStatus,
        express_no: detail.express_no || null,
      });
      // 商城侧已发货：说明此前某次回传已生效但本地没记录，对齐为 delivered 后跳过
      if (mallStatus === MALL_STATUS.PENDING_RECEIPT || mallStatus === MALL_STATUS.FINISHED) {
        await this.store.upsertOrderLink({
          order_code: orderCode,
          status: 'delivered',
          delivered_at: Number(detail.send_time) || this.nowSeconds(),
          last_error: null,
        });
        return { kind: 'skipped', reason: 'MALL_ALREADY_SHIPPED' };
      }
      return markPending(reason);
    }

    // ---- 步骤 0b：售后/取消标记拦截 ----
    // 已传 ERP 后商城可能发生取消或退款；即使 status 仍为待发货，
    // 只要出现售后/取消标记，就必须阻止自动回传发货，交人工处理。
    if (Number(detail.refund_status) === 1) {
      await log('shipback', 'pending', 'MALL_REFUND_IN_PROGRESS', {
        status: mallStatus,
        refund_status: detail.refund_status,
      });
      return markPending('MALL_REFUND_IN_PROGRESS');
    }
    if (detail.cancel_remark) {
      await log('shipback', 'pending', 'MALL_ORDER_CANCELLED', { cancel_remark: String(detail.cancel_remark) });
      return markPending('MALL_ORDER_CANCELLED');
    }

    // ---- 步骤 0c：已跟踪的售后单拦截 ----
    // 商城订单详情的 refund_status 可能滞后于售后单；本工具已扫描到的活跃售后
    // （待审核/待退货/待收货/退款中）同样必须阻止自动发货。
    // 只有商城侧售后已终态（已拒绝/已关闭/已完成）才解除拦截。
    const trackedAfterSales = await this.store.listAfterSaleLinksByOrder(orderCode);
    const activeAfterSale = trackedAfterSales.find((as) => [1, 2, 3, 4].includes(Number(as.mall_status)));
    if (activeAfterSale) {
      await log('shipback', 'pending', 'MALL_AFTERSALE_IN_PROGRESS', {
        after_sale_sn: activeAfterSale.after_sale_sn,
        mall_status: activeAfterSale.mall_status,
      });
      return markPending(`MALL_AFTERSALE_IN_PROGRESS:${activeAfterSale.after_sale_sn}`);
    }

    // ---- 步骤 1：拉聚水潭物流信息，必须拉全 ----
    let page;
    try {
      page = await this.jst.queryLogistics({
        shopId: link.shop_id,
        soIds: [orderCode],
        pageIndex: 1,
        pageSize: 50,
      });
    } catch (error) {
      await log('shipback', 'pending', 'LOGISTICS_QUERY_FAILED', { message: error.message });
      return markPending('LOGISTICS_QUERY_FAILED');
    }
    const rows = [...page.orders];
    // 翻页：has_next 为真但翻页失败时必须视为「证据不全」，不得用部分数据回传。
    let guard = 0;
    while (page.hasNext && guard < 5) {
      guard += 1;
      try {
        page = await this.jst.queryLogistics({
          shopId: link.shop_id,
          soIds: [orderCode],
          pageIndex: (page.pageIndex || 1) + 1,
          pageSize: 50,
        });
      } catch (error) {
        await log('shipback', 'pending', 'LOGISTICS_PAGINATION_INCOMPLETE', { message: error.message });
        return markPending('LOGISTICS_PAGINATION_INCOMPLETE');
      }
      rows.push(...page.orders);
    }
    // 仍为真说明超过 5 页（>250 行），数据不可信
    if (page.hasNext) {
      await log('shipback', 'pending', 'LOGISTICS_PAGINATION_TRUNCATED');
      return markPending('LOGISTICS_PAGINATION_TRUNCATED');
    }

    if (rows.length === 0) {
      await log('shipback', 'pending', 'NOT_SHIPPED_YET');
      return { kind: 'pending' };
    }

    // ---- 步骤 2：行身份校验（订单号 + 店铺）----
    // 官方响应里每行都带 shop_id / so_id，必须逐行核对，防止串单。
    for (const row of rows) {
      if (String(row.so_id) !== orderCode) {
        await log('shipback', 'pending', 'LOGISTICS_ROW_ORDER_MISMATCH', {
          expected: orderCode,
          actual: String(row.so_id),
        });
        return markPending('LOGISTICS_ROW_ORDER_MISMATCH');
      }
      if (link.shop_id && row.shop_id !== undefined && String(row.shop_id) !== String(link.shop_id)) {
        await log('shipback', 'pending', 'LOGISTICS_ROW_SHOP_MISMATCH', {
          expected: String(link.shop_id),
          actual: String(row.shop_id),
        });
        return markPending('LOGISTICS_ROW_SHOP_MISMATCH');
      }
    }

    // ---- 步骤 3：多包裹 / 拆单 ----
    const distinctTracking = new Set(rows.map((r) => String(r.l_id || '').trim()).filter(Boolean));
    const packageCount = distinctTracking.size || rows.length;
    if (packageCount > 1) {
      await log('shipback', 'pending', 'MULTIPLE_PACKAGES', { packageCount, tracking: [...distinctTracking] });
      return markPending(`MULTIPLE_PACKAGES:${packageCount}`);
    }

    // ---- 步骤 4：商品行逐条匹配 ----
    // 只有「每一行都能在另一侧找到同身份、同数量」才算完整发货。
    // 任一侧缺明细、或对不上，一律待处理。
    const mallItems = Array.isArray(detail.detail_list) ? detail.detail_list : [];
    const jstItems = [];
    for (const row of rows) {
      for (const item of row.items || []) jstItems.push(item);
    }

    if (mallItems.length === 0) {
      await log('shipback', 'pending', 'MALL_ITEMS_MISSING');
      return markPending('MALL_ITEMS_MISSING');
    }
    if (jstItems.length === 0) {
      await log('shipback', 'pending', 'JST_ITEMS_MISSING');
      return markPending('JST_ITEMS_MISSING');
    }

    // 聚水潭 outer_oi_id 即上传时传入的商城 order_detail_id，是最可靠的行身份。
    const mallByOuterId = new Map();
    const mallBySku = new Map();
    for (const item of mallItems) {
      const outerId = String(item.order_detail_id || '').trim();
      if (outerId) mallByOuterId.set(outerId, item);
      const sku = String(item.sku_no || item.sku_id || '').trim();
      if (sku) mallBySku.set(sku, item);
    }

    const mismatches = [];
    for (const item of jstItems) {
      const outerId = String(item.outer_oi_id || '').trim();
      const sku = String(item.sku_id || '').trim();
      const matched = (outerId && mallByOuterId.get(outerId)) || (sku && mallBySku.get(sku)) || null;

      if (!matched) {
        mismatches.push({ outer_oi_id: outerId, sku_id: sku, reason: 'NO_MATCH' });
        continue;
      }
      const mallQty = Number(matched.goods_num);
      const jstQty = Number(item.qty);
      if (!Number.isFinite(mallQty) || !Number.isFinite(jstQty) || jstQty !== mallQty) {
        mismatches.push({
          outer_oi_id: outerId,
          sku_id: sku,
          reason: 'QTY_MISMATCH',
          mall_qty: mallQty,
          jst_qty: jstQty,
        });
      }
    }

    // 商城侧每一行都必须被聚水潭覆盖，否则就是部分发货
    const matchedOuterIds = new Set(jstItems.map((i) => String(i.outer_oi_id || '').trim()).filter(Boolean));
    const matchedSkus = new Set(jstItems.map((i) => String(i.sku_id || '').trim()).filter(Boolean));
    for (const item of mallItems) {
      const outerId = String(item.order_detail_id || '').trim();
      const sku = String(item.sku_no || item.sku_id || '').trim();
      const covered = (outerId && matchedOuterIds.has(outerId)) || (sku && matchedSkus.has(sku));
      if (!covered) {
        mismatches.push({ outer_oi_id: outerId, sku_id: sku, reason: 'NOT_SHIPPED' });
      }
    }

    if (mismatches.length > 0) {
      // 区分「数量对不上/有商品没发」（部分发货）与「行身份对不上」（证据不足），
      // 两者都待处理，但原因码便于人工判断。
      const onlyQtyOrNotShipped = mismatches.every(
        (m) => m.reason === 'QTY_MISMATCH' || m.reason === 'NOT_SHIPPED',
      );
      const reason = onlyQtyOrNotShipped ? 'PARTIAL_SHIPPED' : 'ITEM_EVIDENCE_MISMATCH';
      await log('shipback', 'pending', reason, { mismatches: mismatches.slice(0, 20) });
      return markPending(
        onlyQtyOrNotShipped
          ? `PARTIAL_SHIPPED:${jstItems.reduce((s, i) => s + Number(i.qty || 0), 0)}/${mallItems.reduce((s, i) => s + Number(i.goods_num || 0), 0)}`
          : reason,
      );
    }

    const mallQtyTotal = mallItems.reduce((s, it) => s + Number(it.goods_num || 0), 0);
    const jstQtyTotal = jstItems.reduce((s, it) => s + Number(it.qty || 0), 0);
    if (jstQtyTotal !== mallQtyTotal) {
      await log('shipback', 'pending', 'PARTIAL_SHIPPED', { mallQty: mallQtyTotal, jstQty: jstQtyTotal });
      return markPending(`PARTIAL_SHIPPED:${jstQtyTotal}/${mallQtyTotal}`);
    }

    const row = rows[0];
    const verdict = evaluateShipBack(row, { packageCount });
    if (!verdict.ok) {
      await log('shipback', 'pending', verdict.reason, {
        send_date: row?.send_date,
        l_id: row?.l_id,
        lc_id: row?.lc_id,
        logistics_company: row?.logistics_company,
      });
      return markPending(verdict.reason);
    }

    // ---- 步骤 5：保护手工发货 ----
    const mallExpressNo = String(detail.express_no || '').trim();
    if (mallExpressNo && mallExpressNo !== verdict.logisticsNo) {
      await log('shipback', 'pending', 'MANUAL_SHIPPING_CONFLICT', {
        mall_express_no: mallExpressNo,
        jst_l_id: verdict.logisticsNo,
      });
      return markPending('MANUAL_SHIPPING_CONFLICT');
    }
    if (mallExpressNo && mallExpressNo === verdict.logisticsNo) {
      await log('shipback', 'skipped', 'ALREADY_SYNCED');
      await this.store.upsertOrderLink({
        order_code: orderCode,
        status: 'delivered',
        delivered_at: this.nowSeconds(),
        last_error: null,
      });
      return { kind: 'skipped' };
    }

    const mapped = this.resolveExpressCode(row.lc_id, row.logistics_company);
    if (!mapped.ok) {
      await log('shipback', 'pending', mapped.reason, {
        lc_id: row.lc_id,
        logistics_company: row.logistics_company,
      });
      return markPending(mapped.reason);
    }

    try {
      const payload = await this.mall.deliverOrder({
        orderSn: orderCode,
        expressCode: mapped.expressCode,
        expressNo: verdict.logisticsNo,
      });
      // 官方成功返回 data=true；其他情况一律按不确定处理
      if (payload?.data !== true) {
        await log('shipback', 'failed', 'AMBIGUOUS_DELIVERY_RESPONSE', { payload });
        await this.store.upsertOrderLink({
          order_code: orderCode,
          status: 'failed',
          last_error: 'AMBIGUOUS_DELIVERY_RESPONSE',
        });
        return { kind: 'failed', reason: 'AMBIGUOUS_DELIVERY_RESPONSE' };
      }
      await log('shipback', 'success', null, {
        express_code: mapped.expressCode,
        express_no: verdict.logisticsNo,
        matched_by: mapped.matchedBy,
      });
      await this.store.upsertOrderLink({
        order_code: orderCode,
        status: 'delivered',
        delivered_at: this.nowSeconds(),
        last_error: null,
      });
      return { kind: 'delivered' };
    } catch (error) {
      // 网络不确定：不直接标失败，下一轮先读详情确认是否已发货
      if (error.retryable) {
        await log('shipback', 'pending', 'DELIVERY_UNCERTAIN', { message: error.message });
        return markPending('DELIVERY_UNCERTAIN');
      }
      await log('shipback', 'failed', 'MALL_DELIVERY_FAILED', { message: error.message, code: error.code });
      await this.store.upsertOrderLink({
        order_code: orderCode,
        status: 'failed',
        last_error: error.message,
      });
      return { kind: 'failed', reason: error.message };
    }
  }

  /**
   * 执行一次同步。返回统计。
   * @param {object} opts
   * @param {'timer'|'manual'|'startup'} opts.trigger
   * @param {boolean} opts.force 为 true 时即使 paused 也执行（手动执行）
   */
  async runOnce({ trigger = 'manual', force = false } = {}) {
    const startedAt = this.nowSeconds();
    this.deadline = this.clock() + this.timeBudgetMs;
    const runId = `run-${startedAt}-${crypto.randomBytes(3).toString('hex')}`;
    const mode = this.mode;

    if (!force) {
      const running = await this.store.getState(this.stateKeys.running, false) === true;
      if (!running) {
        await this.store.createRun({
          id: runId,
          started_at: startedAt,
          trigger,
          status: 'skipped',
          message: '同步未启动（paused）',
        });
        await this.store.finishRun({
          id: runId,
          finished_at: this.nowSeconds(),
          status: 'skipped',
          message: '同步未启动（paused）',
        });
        return { runId, status: 'skipped', message: 'paused' };
      }
    }

    const lockAcquired = await this.store.acquireLock(this.lockName, this.lockOwner, DEFAULT_LOCK_TTL_MS);
    if (!lockAcquired) {
      return { runId, status: 'busy', message: '另一轮同步正在执行' };
    }

    await this.store.createRun({ id: runId, started_at: startedAt, trigger, status: 'running' });
    const stats = { uploaded: 0, delivered: 0, skipped: 0, failed: 0, pending: 0 };
    let message = 'ok';

    try {
      // ---- 0) 聚水潭令牌续期 ----
      // 云端无人值守，必须在每轮开头检查并续期，否则 30 天后必然失效。
      // 过期未续时直接中断本轮，避免用失效令牌空转并产生大量失败记录。
      const tokenState = await this.ensureFreshToken(runId);
      if (tokenState.action === 'blocked' || tokenState.action === 'failed') {
        // 获取/续期失败：中断本轮，避免用失效令牌空转产生大量失败记录。
        // 错误详情已落执行记录（含「检查 App Secret / IP 白名单」的可操作提示）。
        message = `聚水潭令牌获取或续期失败（${tokenState.reason}），请查看执行记录中的具体原因`;
        await this.store.finishRun({
          id: runId,
          finished_at: this.nowSeconds(),
          status: 'failed',
          ...stats,
          message,
        });
        return { runId, status: 'failed', stats, message };
      }

      // ---- 1) 商城 -> 聚水潭 ----
      const cursor = Number(await this.store.getState(this.cursorKey, 0));
      const now = this.nowSeconds();
      // 首跑：默认从「启动时间」起，可选小范围回补
      let startTime;
      if (cursor > 0) {
        startTime = cursor - 300; // 游标重叠 5 分钟，配合幂等去重
      } else {
        // 首跑窗口：默认回看 60 分钟，覆盖「启动前已创建但仍待发货」的订单。
        // 商城订单 update_time 与本服务时钟可能有偏差，且首次启动时用户期望
        // 看到现有待发货单被处理；更早的历史单可由用户显式调大 backfillMinutes。
        // 游标一旦建立，后续按「游标 - 5 分钟重叠」推进，不会反复回看 60 分钟。
        // backfillMinutes 为 0/未设置 → 默认回看 60 分钟
        const configured = Number(this.settings.backfillMinutes || 0);
        const backfillMinutes = configured > 0 ? configured : 60;
        // 默认不回补历史订单（避免把启动前已线下处理的订单推入 ERP）。
        // 但窗口左边界再向前留 1 分钟，吸收「启动瞬间已存在、尚未处理」的订单。
        startTime = now - Math.max(backfillMinutes, 1) * 60;
      }
      const window = { startTime, endTime: now };

      const fetched = await this.fetchMallOrders(window);
      const orders = fetched.orders;
      let uploadedCount = 0;
      let truncated = false;
      for (const order of orders) {
        if (uploadedCount >= this.batchLimits.upload || this.isOutOfBudget()) {
          truncated = true;
          this.logger.warn(
            `[sync] 本轮上传配额用尽（已处理 ${uploadedCount} 单，剩余预算 ${Math.round(this.remainingMs() / 1000)}s），余下订单下轮继续`,
          );
          break;
        }
        try {
          const r = await this.uploadOne(order, runId);
          if (r.kind in stats) stats[r.kind] += 1;
          uploadedCount += 1;
        } catch (error) {
          stats.failed += 1;
          uploadedCount += 1;
          await this.store.addLog({
            run_id: runId,
            order_code: String(order.order_code),
            direction: 'mall->jst',
            action: 'upload',
            status: 'failed',
            reason: 'UNEXPECTED_ERROR',
            detail: JSON.stringify({ message: error.message }).slice(0, 2000),
            created_at: this.nowSeconds(),
          });
        }
      }

      // 推进游标：只有窗口完整读完才推进。
      // 触及翻页上限或中途失败时不推进，下一轮从同一位置继续，避免永久漏单。
      if (fetched.complete && !truncated) {
        await this.store.saveState({
          [this.cursorKey]: now,
          [this.stateKeys.lastRunAt]: startedAt,
        });
      } else if (truncated) {
        // 预算/配额用尽：游标停在原处，下一轮用重叠窗口重新拉取。
        // 已成功的订单由 order_links 幂等去重，不会重复上传。
        this.logger.warn('[sync] 本轮未处理完全部订单，游标不推进');
        await this.store.saveState({ [this.stateKeys.lastRunAt]: startedAt });
        await this.store.addLog({
          run_id: runId,
          order_code: null,
          direction: 'mall->jst',
          action: 'fetch',
          status: 'pending',
          reason: 'BATCH_TRUNCATED',
          detail: JSON.stringify({ processed: uploadedCount, fetched: orders.length }),
          created_at: this.nowSeconds(),
        });
      } else {
        this.logger.warn(
          `[sync] 窗口未读完（${fetched.reason}，第 ${fetched.page} 页），本轮不推进游标`,
        );
        await this.store.saveState({ [this.stateKeys.lastRunAt]: startedAt });
        await this.store.addLog({
          run_id: runId,
          order_code: null,
          direction: 'mall->jst',
          action: 'fetch',
          status: 'pending',
          reason: `WINDOW_INCOMPLETE:${fetched.reason}`,
          detail: JSON.stringify({ page: fetched.page, fetched: orders.length }),
          created_at: this.nowSeconds(),
        });
      }

      // ---- 1b) 上传失败独立重试 ----
      // 不依赖商城更新时间窗口：窗口滑过后旧失败单仍会在这里被重新触达。
      // 每轮最多处理 200 条，到期（next_retry_at <= now）才重试。
      const retryables = await this.store.listRetryableUploads(now, { limit: 200 });
      let retried = 0;
      for (const link of retryables) {
        if (retried >= this.batchLimits.retry || this.isOutOfBudget()) {
          break;
        }
        retried += 1;
        // 复用 uploadOne：它会重新读商城订单、重新判定资格。
        // 若订单已不在待发货窗口内，getOrderDetail 拿到后按当前状态判定。
        try {
          const detail = await this.mall.getOrderDetail(String(link.order_code));
          if (!detail) {
            await this.store.addLog({
              run_id: runId,
              order_code: String(link.order_code),
              direction: 'mall->jst',
              action: 'upload-retry',
              status: 'skipped',
              reason: 'ORDER_NOT_FOUND_ON_RETRY',
              created_at: this.nowSeconds(),
            });
            continue;
          }
          const r = await this.uploadOne(detail, runId);
          if (r.kind in stats) stats[r.kind] += 1;
        } catch (error) {
          stats.failed += 1;
          await this.store.addLog({
            run_id: runId,
            order_code: String(link.order_code),
            direction: 'mall->jst',
            action: 'upload-retry',
            status: 'failed',
            reason: 'RETRY_ERROR',
            detail: JSON.stringify({ message: error.message }).slice(0, 2000),
            created_at: this.nowSeconds(),
          });
        }
      }

      // ---- 1c) 商城售后单 -> 聚水潭 ----
      // 只扫描「近 afterSaleScanWindowHours 内有变化」且已进入 ERP 流程的订单，
      // 按 order_sn 查商城售后详情（可返回多笔），after_sale_sn 幂等。
      //
      // 为什么不做全量扫描：售后详情接口每单一次调用，若对 500 单逐个查询，
      // 最坏情况会耗尽整轮 45 秒预算，既挤占订单上传/回传，尾部订单也永远扫不到。
      // 因此：候选集按「变化时间新→旧」排序 + 独立小配额 afterSaleScanOrders，
      // 保证新订单优先覆盖；触及配额时记 AFTERSALE_SCAN_TRUNCATED，不静默跳过。
      // 发货前退款（docId=171）：已上传且商城未发货的订单，若存在售后单，
      // 重传订单上传更新 items[].refund_status，让 ERP 拦截对应商品出库。
      const afterSaleScanLimit = Math.min(
        Number(this.batchLimits.afterSaleScanOrders || 50),
        Number(this.batchLimits.afterSaleScanOrders || 50),
      );
      const trackedOrders = await this.store.listOrdersForAfterSaleScan({
        windowSeconds: DEFAULT_AFTER_SALE_SCAN_WINDOW_HOURS * 3600,
        limit: afterSaleScanLimit,
      });
      const seenOrders = new Set();
      let afterSaleScanned = 0;
      let afterSaleScanTruncated = false;
      const refundMarksByOrder = new Map(); // order_code -> Map(order_detail_id -> refund_status text)
      for (const link of trackedOrders) {
        if (afterSaleScanned >= afterSaleScanLimit || this.isOutOfBudget()) {
          afterSaleScanTruncated = true;
          break;
        }
        const orderCode = String(link.order_code);
        if (seenOrders.has(orderCode)) continue;
        seenOrders.add(orderCode);
        let detail;
        try {
          detail = await this.mall.getAfterSaleDetail({ orderSn: orderCode });
        } catch (error) {
          afterSaleScanned += 1;
          await this.store.addLog({
            run_id: runId,
            order_code: orderCode,
            direction: 'mall->jst',
            action: 'aftersale-fetch',
            status: 'pending',
            reason: 'MALL_AFTERSALE_DETAIL_UNAVAILABLE',
            detail: JSON.stringify({ message: error.message }).slice(0, 2000),
            created_at: this.nowSeconds(),
          });
          continue;
        }
        afterSaleScanned += 1;
        const records = detail.records || [];
        if (records.length === 0) continue;
        for (const record of records) {
          if (this.isOutOfBudget()) break;
          try {
            await this.uploadAfterSaleOne(record, runId, { force });
          } catch (error) {
            stats.failed += 1;
            await this.store.addLog({
              run_id: runId,
              order_code: orderCode,
              direction: 'mall->jst',
              action: 'aftersale-upload',
              status: 'failed',
              reason: 'UNEXPECTED_ERROR',
              detail: JSON.stringify({ message: error.message }).slice(0, 2000),
              created_at: this.nowSeconds(),
            });
          }
        }
        // 记录活跃售后（待审核/待退货/待收货/退款中）对应的商品行，供发货前退款使用
        const active = records.filter((r) => [1, 2, 3, 4].includes(Number(r.refund_status)));
        if (active.length) {
          // marks: order_detail_id -> 该行累计退款数量（同一行可能有多张售后单）
          const marks = new Map();
          for (const r of active) {
            const outerId = String(r.order_detail_id || '').trim();
            if (!outerId) continue;
            marks.set(outerId, Number(marks.get(outerId) || 0) + Math.max(1, Number(r.goods_num) || 1));
          }
          if (marks.size) refundMarksByOrder.set(orderCode, marks);
        }
      }
      if (afterSaleScanTruncated) {
        await this.store.addLog({
          run_id: runId,
          order_code: null,
          direction: 'mall->jst',
          action: 'aftersale-scan',
          status: 'pending',
          reason: 'AFTERSALE_SCAN_TRUNCATED',
          detail: JSON.stringify({
            scanned: afterSaleScanned,
            limit: afterSaleScanLimit,
            windowHours: DEFAULT_AFTER_SALE_SCAN_WINDOW_HOURS,
            note: '候选订单按变化时间新到旧排序，被截断的是最旧的一批；下一轮继续',
          }),
          created_at: this.nowSeconds(),
        });
      }

      // ---- 1c-2) 发货前退款：重传订单更新 items[].refund_status ----
      // 仅对「已上传 ERP 但商城尚未发货」的订单执行；整单全部商品都在退款时，
      // 按官方 docId=171 走订单取消（shop_status=CANCELLED）而不是标记部分退款。
      // 同一订单一轮只推一次；payload 不变时 ERP 侧幂等（shop_id + so_id 更新）。
      for (const [orderCode, marks] of refundMarksByOrder) {
        if (this.isOutOfBudget()) break;
        const link = await this.store.getOrderLink(orderCode);
        if (!link || link.status !== 'uploaded') continue;
        try {
          const detail = await this.mall.getOrderDetail(orderCode);
          if (Number(detail.status) !== MALL_STATUS.PENDING_SHIP) continue;
          // 按行聚合退款数量后再判断「整单全退」：
          // 一行买 3 件、只退 1 件时，该行不算全退，更不能判整单退款。
          const items = detail.detail_list || [];
          let allRefunding = items.length > 0;
          for (const item of items) {
            const outerId = String(item.order_detail_id || '').trim();
            const refundedQty = Number(marks.get(outerId) || 0);
            const lineQty = Math.max(1, Number(item.goods_num) || 1);
            if (refundedQty < lineQty) {
              allRefunding = false;
              break;
            }
          }
          // 只对「确实有退款数量」的行打 refund_status；部分数量同样标记该行，
          // 由 ERP 按数量拦截出库（官方 docId=171 的行级语义）。
          const itemRefundStatus = {};
          for (const [outerId, qty] of marks) {
            if (qty > 0) itemRefundStatus[outerId] = 'success';
          }
          const payload = buildJushuitanOrder(detail, {
            shopId: this.settings.jstShopId,
            skuMapping: this.settings.skuMapping || {},
            amountSource: 'detail',
            itemRefundStatus: allRefunding ? {} : itemRefundStatus,
          });
          if (allRefunding) {
            // 整单退款：订单转取消，ERP 不再出库
            payload.shop_status = 'CANCELLED';
          }
          const { result } = await this.jst.uploadOrder(payload);
          if (result?.issuccess === true) {
            await this.store.addLog({
              run_id: runId,
              order_code: orderCode,
              direction: 'mall->jst',
              action: 'preship-refund',
              status: 'success',
              reason: allRefunding ? 'ORDER_CANCELLED_IN_ERP' : 'ITEM_REFUND_MARKED',
              detail: JSON.stringify({ marked: [...marks.keys()], all: allRefunding }),
              created_at: this.nowSeconds(),
            });
          } else {
            await this.store.addLog({
              run_id: runId,
              order_code: orderCode,
              direction: 'mall->jst',
              action: 'preship-refund',
              status: 'pending',
              reason: result?.msg || 'AMBIGUOUS_PRESHIP_REFUND_RESPONSE',
              created_at: this.nowSeconds(),
            });
          }
        } catch (error) {
          await this.store.addLog({
            run_id: runId,
            order_code: orderCode,
            direction: 'mall->jst',
            action: 'preship-refund',
            status: 'pending',
            reason: 'PRESHIP_REFUND_UPDATE_FAILED',
            detail: JSON.stringify({ message: error.message }).slice(0, 2000),
            created_at: this.nowSeconds(),
          });
        }
      }

      // ---- 1c-3) 售后上传失败独立重试（不依赖商城售后详情再扫描）----
      const retryableAfterSales = await this.store.listRetryableAfterSaleUploads(now, { limit: 100 });
      let afterSaleRetried = 0;
      for (const link of retryableAfterSales) {
        if (afterSaleRetried >= this.batchLimits.retry || this.isOutOfBudget()) break;
        afterSaleRetried += 1;
        try {
          const detail = await this.mall.getAfterSaleDetail({ afterSaleSn: link.after_sale_sn });
          const record = (detail.records || [])[0];
          if (!record) {
            await this.store.addLog({
              run_id: runId,
              order_code: String(link.order_code),
              direction: 'mall->jst',
              action: 'aftersale-retry',
              status: 'skipped',
              reason: 'AFTERSALE_NOT_FOUND_ON_RETRY',
              created_at: this.nowSeconds(),
            });
            continue;
          }
          await this.uploadAfterSaleOne(record, runId, { force });
        } catch (error) {
          stats.failed += 1;
          await this.store.addLog({
            run_id: runId,
            order_code: String(link.order_code),
            direction: 'mall->jst',
            action: 'aftersale-retry',
            status: 'failed',
            reason: 'RETRY_ERROR',
            detail: JSON.stringify({ message: error.message }).slice(0, 2000),
            created_at: this.nowSeconds(),
          });
        }
      }

      // ---- 1d) 聚水潭售后状态增量 -> 本地落库 + 商城待办 ----
      // 官方要求用 start_ts（行版本号）增量，禁用 modified_begin/end 时间分页。
      // 推进规则：查询为 ts > start_ts 的严格递增游标，因此只要「已处理记录中的最大 ts」
      // 之前的记录全部处理过，就可以把游标推进到该 ts——包括翻页中途因配额停止的情形，
      // 下一轮从该 ts 继续拉余量，不会漏单也不会重复。
      // 不推进的仅两种情况：任一页请求异常（数据可能不完整）；
      // 页内记录未处理完就中断（预算耗尽），此时页内可能还有更小 ts 的记录。
      const afterSaleStartTs = Number(await this.store.getState(this.afterSaleCursorKey, 0));
      let afterSaleTs = afterSaleStartTs;
      // 已处理记录的最大 ts；只有整页处理完才同步到 afterSaleTs
      let afterSaleProcessedTs = afterSaleStartTs;
      let afterSalePage = 1;
      let afterSaleHasNext = true;
      let afterSaleWindowBroken = false;
      let afterSalePageInterrupted = false;
      let afterSaleFetched = 0;
      const maxAfterSalePages = 10; // 10 × 50 = 500 条/轮，配额上限
      while (afterSaleHasNext && afterSalePage <= maxAfterSalePages && !this.isOutOfBudget()) {
        let pageResult;
        try {
          pageResult = await this.jst.queryRefunds({
            startTs: afterSaleTs,
            pageIndex: afterSalePage,
            pageSize: 50,
          });
        } catch (error) {
          await this.store.addLog({
            run_id: runId,
            order_code: null,
            direction: 'jst->mall',
            action: 'aftersale-query',
            status: 'pending',
            reason: 'AFTERSALE_QUERY_FAILED',
            detail: JSON.stringify({ message: error.message, page: afterSalePage }).slice(0, 2000),
            created_at: this.nowSeconds(),
          });
          afterSaleHasNext = false;
          afterSaleWindowBroken = true;
          break;
        }
        const refunds = pageResult.refunds || [];
        let pageMaxTs = afterSaleTs;
        for (const refund of refunds) {
          afterSaleFetched += 1;
          // ts 是 rowversion，官方声明为 string；不可解析时视为证据不足，整页不推进游标
          const ts = parseRowversion(refund.ts);
          if (ts === null) {
            afterSaleWindowBroken = true;
            await this.store.addLog({
              run_id: runId,
              order_code: String(refund.so_id || ''),
              direction: 'jst->mall',
              action: 'aftersale-query',
              status: 'pending',
              reason: 'AFTERSALE_TS_UNPARSABLE',
              detail: JSON.stringify({ ts: refund.ts, outer_as_id: refund.outer_as_id }).slice(0, 2000),
              created_at: this.nowSeconds(),
            });
          } else if (ts > pageMaxTs) {
            pageMaxTs = ts;
          }
          try {
            const r = await this.applyJstAfterSaleResult(refund, runId);
            if (r.kind === 'pending') stats.pending += 1;
          } catch (error) {
            stats.failed += 1;
            await this.store.addLog({
              run_id: runId,
              order_code: String(refund.so_id || ''),
              direction: 'jst->mall',
              action: 'aftersale-status',
              status: 'failed',
              reason: 'UNEXPECTED_ERROR',
              detail: JSON.stringify({ message: error.message }).slice(0, 2000),
              created_at: this.nowSeconds(),
            });
          }
          if (this.isOutOfBudget()) {
            afterSalePageInterrupted = true;
            break;
          }
        }
        // 整页处理完才把 pageMaxTs 计入可推进游标
        if (!afterSalePageInterrupted) {
          afterSaleProcessedTs = pageMaxTs;
        }
        if (!pageResult.hasNext) {
          afterSaleHasNext = false;
        } else if (refunds.length === 0) {
          // 空页但 has_next=true：异常信号，视为未读完
          afterSaleHasNext = false;
          afterSaleWindowBroken = true;
          await this.store.addLog({
            run_id: runId,
            order_code: null,
            direction: 'jst->mall',
            action: 'aftersale-query',
            status: 'pending',
            reason: 'EMPTY_PAGE_BUT_HAS_MORE',
            created_at: this.nowSeconds(),
          });
        } else if (afterSalePageInterrupted) {
          afterSaleHasNext = false;
        } else {
          afterSalePage += 1;
        }
        if (afterSaleFetched >= this.batchLimits.afterSaleQuery && !afterSalePageInterrupted) {
          afterSaleHasNext = false;
          break;
        }
      }
      if (afterSaleWindowBroken || afterSalePageInterrupted) {
        // 数据不完整或页内未处理完：不推进游标，下轮从同一 ts 重拉；已处理记录靠 after_sale_links 幂等
        await this.store.addLog({
          run_id: runId,
          order_code: null,
          direction: 'jst->mall',
          action: 'aftersale-query',
          status: 'pending',
          reason: 'AFTERSALE_WINDOW_INCOMPLETE',
          detail: JSON.stringify({ fetched: afterSaleFetched, lastTs: afterSaleTs }),
          created_at: this.nowSeconds(),
        });
      } else if (afterSaleProcessedTs > afterSaleStartTs) {
        afterSaleTs = afterSaleProcessedTs;
        await this.store.saveState({ [this.afterSaleCursorKey]: afterSaleTs });
      }

      // ---- 2) 聚水潭 -> 商城 ----
      // 先按状态过滤再取 limit：否则大量 delivered/skipped 会挤占名额，
      // 让老订单长期得不到回传机会（饥饿）。
      const links = await this.store.listOrderLinksByStatus(
        ['uploaded', 'pending_action'],
        { limit: 500 },
      );

      let shippedCount = 0;
      for (const link of links) {
        if (shippedCount >= this.batchLimits.shipBack || this.isOutOfBudget()) {
          this.logger.warn(`[sync] 本轮回传配额用尽（已处理 ${shippedCount} 单），余下订单下轮继续`);
          break;
        }
        // 待处理退避：未到期的 pending_action 跳过本轮，避免长期异常单占满配额。
        // 手动执行（force）绕过退避，让人工处理后能立即重试。
        if (!force && link.status === 'pending_action' && !this.isRetryDue(link)) {
          continue;
        }
        try {
          const r = await this.shipBackOne(link, runId, { force });
          if (r.kind in stats) stats[r.kind] += 1;
          shippedCount += 1;
        } catch (error) {
          stats.failed += 1;
          shippedCount += 1;
          await this.store.addLog({
            run_id: runId,
            order_code: String(link.order_code),
            direction: 'jst->mall',
            action: 'shipback',
            status: 'failed',
            reason: 'UNEXPECTED_ERROR',
            detail: JSON.stringify({ message: error.message }).slice(0, 2000),
            created_at: this.nowSeconds(),
          });
        }
      }

      const total = stats.uploaded + stats.delivered + stats.skipped + stats.failed + stats.pending;
      message = `处理 ${total} 条：上传 ${stats.uploaded}，回传 ${stats.delivered}，跳过 ${stats.skipped}，待处理 ${stats.pending}，失败 ${stats.failed}`;
      await this.store.finishRun({
        id: runId,
        finished_at: this.nowSeconds(),
        status: stats.failed > 0 ? 'partial' : 'success',
        ...stats,
        message,
      });
      return { runId, status: stats.failed > 0 ? 'partial' : 'success', stats, message };
    } catch (error) {
      message = `同步中断: ${error.message}`;
      this.logger.error(`[sync] ${message}`);
      await this.store.finishRun({
        id: runId,
        finished_at: this.nowSeconds(),
        status: 'failed',
        ...stats,
        message,
      });
      return { runId, status: 'failed', stats, message };
    } finally {
      await this.store.releaseLock(this.lockName, this.lockOwner);
      // 计算下次运行时间
      const intervalMinutes = Math.max(1, Number(this.settings.intervalMinutes || 5));
      const stillRunning = (await this.store.getState(this.stateKeys.running, false)) === true;
      await this.store.saveState({
        [this.stateKeys.nextRunAt]: stillRunning ? this.nowSeconds() + intervalMinutes * 60 : null,
      });
    }
  }
}

module.exports = { SyncEngine };
