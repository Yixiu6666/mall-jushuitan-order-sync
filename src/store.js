/**
 * 持久化层。
 *
 * 主实现用 Node 内置 `node:sqlite`（零外部依赖）；当运行时不支持时
 * 自动降级为 JSON 文件存储，保证「重启续跑 / 游标 / 锁 / 审计记录」在任何环境可用。
 *
 * 表结构：
 * - settings        单行配置（凭证为密文）
 * - sync_state      游标与计数
 * - order_links     商城订单号 <-> 聚水潭 o_id 映射（幂等依据）
 * - sync_runs       每次执行的可核查记录
 * - sync_logs       逐条订单结果
 * - locks           分布式互斥锁
 */

const fs = require('fs');
const path = require('path');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS order_links (
  order_code TEXT PRIMARY KEY,
  jst_o_id TEXT,
  jst_so_id TEXT,
  shop_id TEXT,
  status TEXT NOT NULL,
  uploaded_at INTEGER,
  delivered_at INTEGER,
  attempt_count INTEGER DEFAULT 0,
  last_error TEXT,
  payload_hash TEXT,
  next_retry_at INTEGER
);
CREATE TABLE IF NOT EXISTS sync_runs (
  id TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  uploaded INTEGER DEFAULT 0,
  delivered INTEGER DEFAULT 0,
  skipped INTEGER DEFAULT 0,
  failed INTEGER DEFAULT 0,
  pending INTEGER DEFAULT 0,
  message TEXT
);
CREATE TABLE IF NOT EXISTS sync_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  order_code TEXT,
  direction TEXT NOT NULL,
  action TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  detail TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS locks (
  name TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS after_sale_links (
  after_sale_sn TEXT PRIMARY KEY,
  order_code TEXT NOT NULL,
  jst_as_id TEXT,
  outer_as_id TEXT,
  mall_status INTEGER,
  jst_status TEXT,
  jst_shop_status TEXT,
  type TEXT,
  return_type INTEGER,
  refund_price INTEGER,
  sync_status TEXT NOT NULL,
  last_error TEXT,
  next_retry_at INTEGER,
  attempt_count INTEGER DEFAULT 0,
  payload_hash TEXT,
  uploaded_at INTEGER,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_logs_run ON sync_logs(run_id);
CREATE INDEX IF NOT EXISTS idx_logs_created ON sync_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_runs_started ON sync_runs(started_at);
CREATE INDEX IF NOT EXISTS idx_as_order ON after_sale_links(order_code);
CREATE INDEX IF NOT EXISTS idx_as_sync ON after_sale_links(sync_status, next_retry_at);
`;

class SqliteStore {
  constructor(filePath) {
    const { DatabaseSync } = require('node:sqlite');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.db = new DatabaseSync(filePath);
    this.db.exec(SCHEMA);
    // 旧库升级：补 next_retry_at 列（已存在时忽略错误）
    try {
      this.db.exec('ALTER TABLE order_links ADD COLUMN next_retry_at INTEGER');
    } catch {
      /* 列已存在 */
    }
  }

  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE id = 1').get();
    if (!row) return fallback;
    try {
      const obj = JSON.parse(row.value);
      return key in obj ? obj[key] : fallback;
    } catch {
      return fallback;
    }
  }

  getAllSettings() {
    const row = this.db.prepare('SELECT value FROM settings WHERE id = 1').get();
    if (!row) return {};
    try {
      return JSON.parse(row.value);
    } catch {
      return {};
    }
  }

  saveSettings(patch) {
    const current = this.getAllSettings();
    const next = { ...current, ...patch };
    this.db
      .prepare(
        `INSERT INTO settings (id, value) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET value = excluded.value`,
      )
      .run(JSON.stringify(next));
    return next;
  }

  getState(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM sync_state WHERE id = 1').get();
    if (!row) return fallback;
    try {
      const obj = JSON.parse(row.value);
      return key in obj ? obj[key] : fallback;
    } catch {
      return fallback;
    }
  }

  saveState(patch) {
    const row = this.db.prepare('SELECT value FROM sync_state WHERE id = 1').get();
    const current = row ? JSON.parse(row.value) : {};
    const next = { ...current, ...patch };
    this.db
      .prepare(
        `INSERT INTO sync_state (id, value) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET value = excluded.value`,
      )
      .run(JSON.stringify(next));
    return next;
  }

  upsertOrderLink(link) {
    this.db
      .prepare(
        `INSERT INTO order_links
          (order_code, jst_o_id, jst_so_id, shop_id, status, uploaded_at, delivered_at, attempt_count, last_error, payload_hash, next_retry_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(order_code) DO UPDATE SET
          jst_o_id = COALESCE(excluded.jst_o_id, order_links.jst_o_id),
          jst_so_id = COALESCE(excluded.jst_so_id, order_links.jst_so_id),
          shop_id = COALESCE(excluded.shop_id, order_links.shop_id),
          status = excluded.status,
          uploaded_at = COALESCE(excluded.uploaded_at, order_links.uploaded_at),
          delivered_at = COALESCE(excluded.delivered_at, order_links.delivered_at),
          attempt_count = order_links.attempt_count + 1,
          last_error = excluded.last_error,
          payload_hash = COALESCE(excluded.payload_hash, order_links.payload_hash),
          next_retry_at = excluded.next_retry_at`,
      )
      .run(
        link.order_code,
        link.jst_o_id ?? null,
        link.jst_so_id ?? null,
        link.shop_id ? String(link.shop_id) : null,
        link.status,
        link.uploaded_at ?? null,
        link.delivered_at ?? null,
        link.attempt_count ?? 1,
        link.last_error ?? null,
        link.payload_hash ?? null,
        link.next_retry_at ?? null,
      );
  }

  getOrderLink(orderCode) {
    return this.db.prepare('SELECT * FROM order_links WHERE order_code = ?').get(String(orderCode)) || null;
  }

  listOrderLinks({ limit = 200 } = {}) {
    return this.db
      .prepare('SELECT * FROM order_links ORDER BY uploaded_at DESC LIMIT ?')
      .all(Number(limit));
  }

  /**
   * 按状态筛选后再限制条数。
   * 必须先 WHERE 再 LIMIT：否则大量已完结订单会占满名额，导致待回传订单饥饿。
   */
  listOrderLinksByStatus(statuses, { limit = 500 } = {}) {
    const list = Array.isArray(statuses) ? statuses : [statuses];
    if (list.length === 0) return [];
    const placeholders = list.map(() => '?').join(',');
    return this.db
      .prepare(
        `SELECT * FROM order_links
         WHERE status IN (${placeholders})
         ORDER BY uploaded_at ASC
         LIMIT ?`,
      )
      .all(...list, Number(limit));
  }

  /**
   * 售后扫描候选：只取「近 windowSeconds 内有变化」且已进入 ERP 流程的订单，
   * 按新到旧排序（新订单优先被覆盖，避免老订单占满配额导致饥饿）。
   *
   * 不做全量扫描的理由：售后详情接口每单一次调用，500 单/轮在最坏情况下
   * 会耗尽 45 秒预算，挤占订单上传与回传，且尾部订单永远扫不到。
   */
  listOrdersForAfterSaleScan({ windowSeconds, limit = 50 } = {}) {
    const cutoff = Math.floor(Date.now() / 1000) - Number(windowSeconds);
    return this.db
      .prepare(
        `SELECT * FROM order_links
         WHERE status IN ('uploaded', 'pending_action', 'delivered')
           AND COALESCE(delivered_at, uploaded_at, 0) >= ?
         ORDER BY COALESCE(delivered_at, uploaded_at, 0) DESC
         LIMIT ?`,
      )
      .all(Number(cutoff), Number(limit));
  }

  /**
   * 到期可重试的上传失败单。独立于商城更新时间窗口，
   * 保证旧失败单在窗口滑过后仍能被重新扫描到。
   */
  listRetryableUploads(nowSeconds, { limit = 200 } = {}) {
    return this.db
      .prepare(
        `SELECT * FROM order_links
         WHERE status = 'upload_failed'
           AND (next_retry_at IS NULL OR next_retry_at <= ?)
         ORDER BY COALESCE(next_retry_at, uploaded_at, 0) ASC
         LIMIT ?`,
      )
      .all(Number(nowSeconds), Number(limit));
  }

  // ---------- 售后关联 ----------

  upsertAfterSaleLink(link) {
    this.db
      .prepare(
        `INSERT INTO after_sale_links
          (after_sale_sn, order_code, jst_as_id, outer_as_id, mall_status, jst_status, jst_shop_status,
           type, return_type, refund_price, sync_status, last_error, next_retry_at, attempt_count,
           payload_hash, uploaded_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(after_sale_sn) DO UPDATE SET
          order_code = excluded.order_code,
          jst_as_id = COALESCE(excluded.jst_as_id, after_sale_links.jst_as_id),
          outer_as_id = COALESCE(excluded.outer_as_id, after_sale_links.outer_as_id),
          mall_status = COALESCE(excluded.mall_status, after_sale_links.mall_status),
          jst_status = COALESCE(excluded.jst_status, after_sale_links.jst_status),
          jst_shop_status = COALESCE(excluded.jst_shop_status, after_sale_links.jst_shop_status),
          type = COALESCE(excluded.type, after_sale_links.type),
          return_type = COALESCE(excluded.return_type, after_sale_links.return_type),
          refund_price = COALESCE(excluded.refund_price, after_sale_links.refund_price),
          sync_status = excluded.sync_status,
          last_error = excluded.last_error,
          next_retry_at = excluded.next_retry_at,
          attempt_count = after_sale_links.attempt_count + 1,
          payload_hash = COALESCE(excluded.payload_hash, after_sale_links.payload_hash),
          uploaded_at = COALESCE(excluded.uploaded_at, after_sale_links.uploaded_at),
          updated_at = excluded.updated_at`,
      )
      .run(
        String(link.after_sale_sn),
        String(link.order_code),
        link.jst_as_id ?? null,
        link.outer_as_id ?? null,
        link.mall_status ?? null,
        link.jst_status ?? null,
        link.jst_shop_status ?? null,
        link.type ?? null,
        link.return_type ?? null,
        link.refund_price ?? null,
        link.sync_status,
        link.last_error ?? null,
        link.next_retry_at ?? null,
        link.attempt_count ?? 0,
        link.payload_hash ?? null,
        link.uploaded_at ?? null,
        link.updated_at ?? Math.floor(Date.now() / 1000),
      );
  }

  getAfterSaleLink(afterSaleSn) {
    return (
      this.db
        .prepare('SELECT * FROM after_sale_links WHERE after_sale_sn = ?')
        .get(String(afterSaleSn)) || null
    );
  }

  /** 某订单下的全部售后单（回传前拦截用）。 */
  listAfterSaleLinksByOrder(orderCode) {
    return this.db
      .prepare('SELECT * FROM after_sale_links WHERE order_code = ?')
      .all(String(orderCode));
  }

  listAfterSaleLinks({ limit = 500, syncStatus } = {}) {
    if (syncStatus) {
      return this.db
        .prepare(
          `SELECT * FROM after_sale_links WHERE sync_status = ?
           ORDER BY COALESCE(updated_at, uploaded_at, 0) DESC LIMIT ?`,
        )
        .all(String(syncStatus), Number(limit));
    }
    return this.db
      .prepare(
        'SELECT * FROM after_sale_links ORDER BY COALESCE(updated_at, uploaded_at, 0) DESC LIMIT ?',
      )
      .all(Number(limit));
  }

  /** 待回写商城的售后单（聚水潭已有结果，但商城无写入接口）。 */
  listAfterSalePendingWrite({ limit = 200 } = {}) {
    return this.db
      .prepare(
        `SELECT * FROM after_sale_links
         WHERE sync_status IN ('pending_write', 'pending')
         ORDER BY COALESCE(updated_at, uploaded_at, 0) ASC
         LIMIT ?`,
      )
      .all(Number(limit));
  }

  /** 到期可重试的售后上传失败单。 */
  listRetryableAfterSaleUploads(nowSeconds, { limit = 100 } = {}) {
    return this.db
      .prepare(
        `SELECT * FROM after_sale_links
         WHERE sync_status = 'upload_failed'
           AND (next_retry_at IS NULL OR next_retry_at <= ?)
         ORDER BY COALESCE(next_retry_at, updated_at, 0) ASC
         LIMIT ?`,
      )
      .all(Number(nowSeconds), Number(limit));
  }

  createRun(run) {
    this.db
      .prepare(
        `INSERT INTO sync_runs
          (id, started_at, finished_at, trigger, status, uploaded, delivered, skipped, failed, pending, message)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.started_at,
        run.finished_at ?? null,
        run.trigger,
        run.status,
        run.uploaded ?? 0,
        run.delivered ?? 0,
        run.skipped ?? 0,
        run.failed ?? 0,
        run.pending ?? 0,
        run.message ?? null,
      );
  }

  finishRun(run) {
    this.db
      .prepare(
        `UPDATE sync_runs SET finished_at = ?, status = ?, uploaded = ?, delivered = ?,
          skipped = ?, failed = ?, pending = ?, message = ? WHERE id = ?`,
      )
      .run(
        run.finished_at,
        run.status,
        run.uploaded ?? 0,
        run.delivered ?? 0,
        run.skipped ?? 0,
        run.failed ?? 0,
        run.pending ?? 0,
        run.message ?? null,
        run.id,
      );
  }

  listRuns({ limit = 50 } = {}) {
    return this.db
      .prepare('SELECT * FROM sync_runs ORDER BY started_at DESC LIMIT ?')
      .all(Number(limit));
  }

  addLog(entry) {
    this.db
      .prepare(
        `INSERT INTO sync_logs
          (run_id, order_code, direction, action, status, reason, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.run_id,
        entry.order_code ?? null,
        entry.direction,
        entry.action,
        entry.status,
        entry.reason ?? null,
        entry.detail ?? null,
        entry.created_at,
      );
  }

  listLogs({ limit = 300, runId } = {}) {
    if (runId) {
      return this.db
        .prepare('SELECT * FROM sync_logs WHERE run_id = ? ORDER BY id DESC LIMIT ?')
        .all(runId, Number(limit));
    }
    return this.db
      .prepare('SELECT * FROM sync_logs ORDER BY id DESC LIMIT ?')
      .all(Number(limit));
  }

  countByActionStatus(action, status) {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM sync_logs WHERE action = ? AND status = ?')
      .get(action, status);
    return row?.n || 0;
  }

  acquireLock(name, owner, ttlMs) {
    const now = Date.now();
    const expires = now + ttlMs;
    this.db
      .prepare('DELETE FROM locks WHERE expires_at < ?')
      .run(now);
    try {
      this.db
        .prepare('INSERT INTO locks (name, owner, acquired_at, expires_at) VALUES (?, ?, ?, ?)')
        .run(name, owner, now, expires);
      return true;
    } catch {
      return false;
    }
  }

  releaseLock(name, owner) {
    this.db.prepare('DELETE FROM locks WHERE name = ? AND owner = ?').run(name, owner);
  }

  close() {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }
}

module.exports = { SqliteStore, SCHEMA };
