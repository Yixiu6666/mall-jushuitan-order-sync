/**
 * CloudBase 云数据库版持久化层。
 *
 * 与 src/store.js（SQLite）方法签名完全一致，供同一个 SyncEngine 复用，
 * 保证本地与云端业务逻辑一致。区别只有两点：全部方法为 async，数据落在云数据库。
 *
 * 核验依据（@cloudbase/node-sdk@4.2.2 本地解包的 types/db.d.ts）：
 * - `db.collection(name)` → CollectionReference：`.doc(id).get()/set()/update()`、
 *   `.where().orderBy().limit().get()/remove()`、`.add({data})`、`.count()`
 * - `db.runTransaction(callback, times?)` → 事务，callback 收到 Transaction，
 *   `transaction.collection(name)` 的读写都在同一事务内
 * - `db.command.in(list)` → IN 查询
 *
 * 锁实现：CloudBase 云数据库没有「唯一约束冲突即报错」的语义保证，因此用
 * `runTransaction` 做「读-判-写」原子化，避免并发双写。文档与 SDK 类型均确认该 API 存在。
 */

const COLLECTIONS = {
  settings: 'sync_settings',
  state: 'sync_state',
  links: 'sync_order_links',
  afterSaleLinks: 'sync_after_sale_links',
  runs: 'sync_runs',
  logs: 'sync_logs',
  locks: 'sync_locks',
};

const SINGLETON_ID = 'singleton';
const MAX_READ_LIMIT = 1000;

class CloudBaseStore {
  constructor(db) {
    this.db = db;
  }

  _col(name) {
    return this.db.collection(name);
  }

  /**
   * 确保集合存在。CloudBase 的 count() 对不存在的集合会抛错，
   * 捕获后调用 createCollection；两者都失败时静默（可能无权限或已存在）。
   */
  async ensureCollections() {
    for (const name of Object.values(COLLECTIONS)) {
      try {
        await this._col(name).count();
      } catch {
        try {
          await this.db.createCollection(name);
        } catch {
          /* 已存在或无权限，忽略 */
        }
      }
    }
  }

  // ---------- settings ----------

  async getAllSettings() {
    try {
      const res = await this._col(COLLECTIONS.settings).doc(SINGLETON_ID).get();
      const doc = res.data?.[0];
      return doc ? { ...doc } : {};
    } catch {
      return {};
    }
  }

  async getSetting(key, fallback = null) {
    const all = await this.getAllSettings();
    return key in all ? all[key] : fallback;
  }

  async saveSettings(patch) {
    const current = await this.getAllSettings();
    const next = { ...current, ...patch, _id: SINGLETON_ID };
    await this._col(COLLECTIONS.settings).doc(SINGLETON_ID).set(next);
    return next;
  }

  // ---------- state ----------

  async _readState() {
    try {
      const res = await this._col(COLLECTIONS.state).doc(SINGLETON_ID).get();
      const doc = res.data?.[0];
      return doc ? { ...doc } : {};
    } catch {
      return {};
    }
  }

  async getState(key, fallback = null) {
    const all = await this._readState();
    return key in all ? all[key] : fallback;
  }

  async saveState(patch) {
    const current = await this._readState();
    const next = { ...current, ...patch, _id: SINGLETON_ID };
    await this._col(COLLECTIONS.state).doc(SINGLETON_ID).set(next);
    return next;
  }

  // ---------- order links ----------

  async upsertOrderLink(link) {
    const orderCode = String(link.order_code);
    const existing = await this.getOrderLink(orderCode);
    const now = Math.floor(Date.now() / 1000);
    const next = {
      _id: orderCode,
      order_code: orderCode,
      jst_o_id: link.jst_o_id ?? existing?.jst_o_id ?? null,
      jst_so_id: link.jst_so_id ?? existing?.jst_so_id ?? null,
      shop_id:
        link.shop_id !== undefined && link.shop_id !== null
          ? String(link.shop_id)
          : existing?.shop_id ?? null,
      status: link.status,
      uploaded_at: link.uploaded_at ?? existing?.uploaded_at ?? null,
      delivered_at: link.delivered_at ?? existing?.delivered_at ?? null,
      attempt_count: Number(existing?.attempt_count || 0) + 1,
      last_error: link.last_error ?? null,
      payload_hash: link.payload_hash ?? existing?.payload_hash ?? null,
      next_retry_at: link.next_retry_at ?? existing?.next_retry_at ?? null,
      updated_at: now,
    };
    await this._col(COLLECTIONS.links).doc(orderCode).set(next);
    return next;
  }

  async getOrderLink(orderCode) {
    try {
      const res = await this._col(COLLECTIONS.links).doc(String(orderCode)).get();
      return res.data?.[0] || null;
    } catch {
      return null;
    }
  }

  /**
   * 先按状态过滤再 limit（与 SQLite 版一致），避免已完结订单饿死待回传订单。
   */
  async listOrderLinksByStatus(statuses, { limit = 500 } = {}) {
    const list = Array.isArray(statuses) ? statuses : [statuses];
    if (list.length === 0) return [];
    const res = await this._col(COLLECTIONS.links)
      .where({ status: this.db.command.in(list) })
      .orderBy('uploaded_at', 'asc')
      .limit(Math.min(Number(limit), MAX_READ_LIMIT))
      .get();
    return res.data || [];
  }

  /**
   * 售后扫描候选：只取近 windowSeconds 内有变化的订单，按新到旧排序。
   * 与 SQLite 版同义，避免全量扫描挤占主链路配额。
   */
  async listOrdersForAfterSaleScan({ windowSeconds, limit = 50 } = {}) {
    const cutoff = Math.floor(Date.now() / 1000) - Number(windowSeconds);
    // CloudBase 不便表达 COALESCE 排序，这里按 uploaded_at 倒序取回后在内存中按窗口过滤
    const res = await this._col(COLLECTIONS.links)
      .where({ status: this.db.command.in(['uploaded', 'pending_action', 'delivered']) })
      .orderBy('uploaded_at', 'desc')
      .limit(MAX_READ_LIMIT)
      .get();
    const list = (res.data || []).filter((item) => {
      const changedAt = Number(item.delivered_at ?? item.uploaded_at ?? 0);
      return changedAt >= cutoff;
    });
    list.sort((a, b) => Number(b.delivered_at ?? b.uploaded_at ?? 0) - Number(a.delivered_at ?? a.uploaded_at ?? 0));
    return list.slice(0, Number(limit));
  }

  async listOrderLinks({ limit = 200 } = {}) {
    const res = await this._col(COLLECTIONS.links)
      .orderBy('uploaded_at', 'desc')
      .limit(Math.min(Number(limit), MAX_READ_LIMIT))
      .get();
    return res.data || [];
  }

  /**
   * 到期可重试的上传失败单。独立于商城更新时间窗口，
   * 保证旧失败单在窗口滑过后仍能被重新扫描到。
   */
  async listRetryableUploads(nowSeconds, { limit = 200 } = {}) {
    const res = await this._col(COLLECTIONS.links)
      .where({ status: 'upload_failed' })
      .orderBy('next_retry_at', 'asc')
      .limit(Math.min(Number(limit), MAX_READ_LIMIT))
      .get();
    const list = res.data || [];
    // CloudBase 查询不便表达 OR NULL，这里在内存中按到期时间二次过滤
    return list.filter(
      (item) => item.next_retry_at === null || item.next_retry_at === undefined || Number(item.next_retry_at) <= Number(nowSeconds),
    );
  }

  // ---------- 售后关联（与 SQLite 版同名同义） ----------

  async upsertAfterSaleLink(link) {
    const afterSaleSn = String(link.after_sale_sn);
    const existing = await this.getAfterSaleLink(afterSaleSn);
    const now = Math.floor(Date.now() / 1000);
    const next = {
      _id: afterSaleSn,
      after_sale_sn: afterSaleSn,
      order_code: String(link.order_code ?? existing?.order_code ?? ''),
      jst_as_id: link.jst_as_id ?? existing?.jst_as_id ?? null,
      outer_as_id: link.outer_as_id ?? existing?.outer_as_id ?? afterSaleSn,
      mall_status: link.mall_status ?? existing?.mall_status ?? null,
      jst_status: link.jst_status ?? existing?.jst_status ?? null,
      jst_shop_status: link.jst_shop_status ?? existing?.jst_shop_status ?? null,
      type: link.type ?? existing?.type ?? null,
      return_type: link.return_type ?? existing?.return_type ?? null,
      refund_price: link.refund_price ?? existing?.refund_price ?? null,
      sync_status: link.sync_status,
      last_error: link.last_error ?? null,
      next_retry_at: link.next_retry_at ?? null,
      attempt_count: Number(existing?.attempt_count || 0) + 1,
      payload_hash: link.payload_hash ?? existing?.payload_hash ?? null,
      uploaded_at: link.uploaded_at ?? existing?.uploaded_at ?? null,
      updated_at: now,
    };
    await this._col(COLLECTIONS.afterSaleLinks).doc(afterSaleSn).set(next);
    return next;
  }

  async getAfterSaleLink(afterSaleSn) {
    try {
      const res = await this._col(COLLECTIONS.afterSaleLinks).doc(String(afterSaleSn)).get();
      return res.data?.[0] || null;
    } catch {
      return null;
    }
  }

  async listAfterSaleLinksByOrder(orderCode) {
    const res = await this._col(COLLECTIONS.afterSaleLinks)
      .where({ order_code: String(orderCode) })
      .limit(MAX_READ_LIMIT)
      .get();
    return res.data || [];
  }

  async listAfterSaleLinks({ limit = 500, syncStatus } = {}) {
    let query = this._col(COLLECTIONS.afterSaleLinks);
    if (syncStatus) query = query.where({ sync_status: String(syncStatus) });
    const res = await query.orderBy('updated_at', 'desc').limit(Math.min(Number(limit), MAX_READ_LIMIT)).get();
    return res.data || [];
  }

  async listAfterSalePendingWrite({ limit = 200 } = {}) {
    const res = await this._col(COLLECTIONS.afterSaleLinks)
      .where({ sync_status: this.db.command.in(['pending_write', 'pending']) })
      .orderBy('updated_at', 'asc')
      .limit(Math.min(Number(limit), MAX_READ_LIMIT))
      .get();
    return res.data || [];
  }

  async listRetryableAfterSaleUploads(nowSeconds, { limit = 100 } = {}) {
    const res = await this._col(COLLECTIONS.afterSaleLinks)
      .where({ sync_status: 'upload_failed' })
      .orderBy('next_retry_at', 'asc')
      .limit(Math.min(Number(limit), MAX_READ_LIMIT))
      .get();
    const list = res.data || [];
    return list.filter(
      (item) => item.next_retry_at === null || item.next_retry_at === undefined || Number(item.next_retry_at) <= Number(nowSeconds),
    );
  }

  // ---------- runs ----------

  async createRun(run) {
    await this._col(COLLECTIONS.runs).doc(run.id).set({ _id: run.id, ...run });
  }

  async finishRun(run) {
    await this._col(COLLECTIONS.runs).doc(run.id).update(run);
  }

  async listRuns({ limit = 50 } = {}) {
    const res = await this._col(COLLECTIONS.runs)
      .orderBy('started_at', 'desc')
      .limit(Math.min(Number(limit), MAX_READ_LIMIT))
      .get();
    return res.data || [];
  }

  // ---------- logs ----------

  async addLog(entry) {
    await this._col(COLLECTIONS.logs).add({
      data: { ...entry, created_at: entry.created_at ?? Math.floor(Date.now() / 1000) },
    });
  }

  async listLogs({ limit = 300, runId } = {}) {
    let query = this._col(COLLECTIONS.logs);
    if (runId) query = query.where({ run_id: runId });
    const res = await query
      .orderBy('created_at', 'desc')
      .limit(Math.min(Number(limit), MAX_READ_LIMIT))
      .get();
    return res.data || [];
  }

  async countByActionStatus(action, status) {
    const res = await this._col(COLLECTIONS.logs).where({ action, status }).count();
    return res.total || 0;
  }

  // ---------- locks ----------

  /**
   * 事务锁：读-判-写 原子化。返回 true 表示获得锁。
   * 过期锁可被抢占；获取失败一律返回 false（含事务冲突）。
   */
  async acquireLock(name, owner, ttlMs) {
    const now = Date.now();
    const expires = now + ttlMs;

    try {
      const result = await this.db.runTransaction(async (transaction) => {
        const col = transaction.collection(COLLECTIONS.locks);
        const existing = await col.doc(name).get();
        const doc = existing.data?.[0];

        // 锁存在且未过期 → 获取失败
        if (doc && Number(doc.expires_at) > now) {
          return { acquired: false, owner: doc.owner };
        }

        // 锁不存在或已过期 → 写入新锁
        await col.doc(name).set({
          _id: name,
          name,
          owner,
          acquired_at: now,
          expires_at: expires,
        });
        return { acquired: true, owner };
      });
      return result?.acquired === true;
    } catch {
      // 事务冲突：并发下另一方先写入
      return false;
    }
  }

  async releaseLock(name, owner) {
    try {
      await this._col(COLLECTIONS.locks).where({ name, owner }).remove();
    } catch {
      /* 释放失败不影响业务，锁会自动过期 */
    }
  }
}

module.exports = { CloudBaseStore, COLLECTIONS, SINGLETON_ID };
