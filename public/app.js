/* 订单同步控制台 —— 前端逻辑 */
(function () {
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  const state = {
    settings: null,
    meta: null,
    currentTab: 'overview',
    orderSeg: 'orders',
    pendingSeg: 'all',
    afterSales: [],
    pollTimer: null,
  };

  // ---------- 工具 ----------
  async function api(path, options = {}) {
    const res = await fetch(path, {
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      ...options,
    });
    if (res.status === 401) {
      // 401 的 payload.reason 区分「需要密码登录」与「网关拒绝」
      const payload = await res.json().catch(() => ({}));
      if (payload.reason && payload.reason !== 'NEED_PASSWORD') {
        // 云端网关鉴权拒绝（匿名或不在白名单），密码框无法解决
        showAccessDenied(payload.reason);
        throw new Error(accessDeniedMessage(payload.reason));
      }
      showLogin();
      throw new Error('未登录');
    }
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(payload.error || `请求失败 ${res.status}`);
    return payload;
  }

  function toast(message, isError = false) {
    const el = $('#toast');
    el.textContent = message;
    el.className = `toast${isError ? ' err' : ''}`;
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  function fmtTime(seconds) {
    if (!seconds) return '—';
    const d = new Date(Number(seconds) * 1000);
    if (Number.isNaN(d.getTime())) return '—';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function showLogin() {
    $('#app').classList.add('hidden');
    $('#login').classList.remove('hidden');
    if (state.pollTimer) clearInterval(state.pollTimer);
  }

  function accessDeniedMessage(reason) {
    const map = {
      NO_UID: '当前访问未经过身份验证，请通过 WorkBuddy 应用入口打开本页面。',
      NO_ALLOWLIST: '本应用尚未配置授权成员，请管理员在设置中添加允许访问的账号。',
      UID_NOT_ALLOWED: '当前账号不在本应用的授权成员名单内，请联系管理员授权。',
    };
    return map[reason] || '当前账号无权访问本应用。';
  }

  function showAccessDenied(reason) {
    $('#app').classList.add('hidden');
    $('#login').classList.add('hidden');
    const denied = $('#accessDenied');
    if (!denied) return;
    denied.classList.remove('hidden');
    const detail = denied.querySelector('[data-denied-reason]');
    if (detail) detail.textContent = accessDeniedMessage(reason);
    if (state.pollTimer) clearInterval(state.pollTimer);
  }

  function showApp() {
    $('#login').classList.add('hidden');
    $('#app').classList.remove('hidden');
  }

  // ---------- 登录 ----------
  $('#loginForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const password = $('#pwd').value;
    try {
      await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ password }) });
      $('#loginErr').classList.add('hidden');
      showApp();
      await refreshAll();
      startPolling();
    } catch (error) {
      const el = $('#loginErr');
      el.textContent = error.message;
      el.classList.remove('hidden');
    }
  });

  $('#logoutBtn').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    showLogin();
  });

  // 启动时先探测会话：本地 cookie 已登录或云端网关已鉴权则直接进入，
  // 否则根据 401 原因显示密码登录或无权访问提示。
  async function bootstrapSession() {
    try {
      const me = await api('/api/me');
      if (me && me.ok) {
        showApp();
        await refreshAll();
        startPolling();
        return;
      }
    } catch {
      // api() 已根据 reason 切换到登录页或无权访问页
    }
  }

  // ---------- 标签页 ----------
  $('#tabs').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-tab]');
    if (!btn) return;
    switchTab(btn.dataset.tab);
  });

  document.addEventListener('click', (event) => {
    const jump = event.target.closest('[data-jump]');
    if (jump) {
      event.preventDefault();
      switchTab(jump.dataset.jump);
    }
  });

  function switchTab(name) {
    state.currentTab = name;
    $$('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`));
  }

  // 订单关联的「订单 / 售后」子页
  $('#orderSeg').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-oseg]');
    if (!btn) return;
    state.orderSeg = btn.dataset.oseg;
    $$('#orderSeg button').forEach((b) => b.classList.toggle('active', b === btn));
    $('#orderSub-orders').classList.toggle('hidden', state.orderSeg !== 'orders');
    $('#orderSub-aftersales').classList.toggle('hidden', state.orderSeg !== 'aftersales');
  });

  // 待处理的「全部 / 订单 / 售后」筛选
  $('#pendingSeg').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-pseg]');
    if (!btn) return;
    state.pendingSeg = btn.dataset.pseg;
    $$('#pendingSeg button').forEach((b) => b.classList.toggle('active', b === btn));
    renderPending();
  });

  /** 聚水潭令牌状态展示：到期时间、可否续期、不可续期的明确原因。 */
  function renderTokenStatus(token) {
    const box = $('#tokenStatus');
    const btn = $('#refreshTokenBtn');
    if (!box || !btn) return;
    const info = token || {};
    const label = {
      missing: '未配置',
      unknown: '获取时间未知',
      fresh: '有效',
      ok: '有效',
      expiring: '即将到期',
      expired: '已过期',
    }[info.level] || '未知';
    const expiresIn = Number(info.expiresIn || 0);
    const remain =
      info.level === 'expired' || info.level === 'missing' || info.level === 'unknown' || !expiresIn
        ? ''
        : `，剩余约 ${Math.floor(expiresIn / 86400)} 天 ${Math.floor((expiresIn % 86400) / 3600)} 小时`;
    box.className = `token-status ${['expired', 'expiring'].includes(info.level) ? 'bad' : info.level === 'ok' || info.level === 'fresh' ? 'ok' : ''}`;
    box.textContent = info.message ? `${label}：${info.message}${info.level === 'expiring' || info.level === 'ok' ? remain : ''}` : label;
    btn.disabled = !info.canRefresh || state.settings?.mode !== 'real';
  }

  /** 聚水潭 IP 白名单引导：展示本机局域网 IP 与公网出口 IP。 */
  function renderIpWhitelist(network) {
    const box = $('#ipWhitelist');
    const btn = $('#probeIpBtn');
    if (!box || !btn) return;
    const info = network || {};
    const isReal = state.settings?.mode === 'real';
    btn.disabled = !isReal;
    const lines = [];
    if (info.localIpv4 && info.localIpv4.length) {
      lines.push(`局域网 IP：${info.localIpv4.join('、')}`);
    }
    if (info.publicIp) {
      lines.push(`公网出口 IP：${info.publicIp}   ← 填进聚水潭白名单`);
      box.className = 'token-status ok';
    } else {
      lines.push(isReal ? '公网出口 IP：尚未探测到，点「重新探测」' : '模拟模式不探测公网 IP，切到真实模式后可用');
      box.className = 'token-status';
    }
    box.textContent = lines.join('\n');
    box.style.whiteSpace = 'pre-line';
  }

  $('#probeIpBtn').addEventListener('click', async () => {
    const btn = $('#probeIpBtn');
    btn.disabled = true;
    $('#ipWhitelist').textContent = '探测中…';
    try {
      const data = await api('/api/network/probe', { method: 'POST', body: '{}' });
      renderIpWhitelist(data.network);
      if (!data.network.publicIp) toast('公网 IP 探测失败，请手动执行 curl -s https://api.ipify.org', true);
    } catch (error) {
      if (error.message !== '未登录') toast(error.message, true);
      renderIpWhitelist(null);
    } finally {
      btn.disabled = state.settings?.mode !== 'real';
    }
  });

  async function loadNetworkInfo() {
    try {
      const res = await fetch('/api/health', { credentials: 'same-origin' });
      const data = await res.json();
      renderIpWhitelist(data.network);
    } catch {
      renderIpWhitelist(null);
    }
  }

  // ---------- 数据加载 ----------
  async function refreshAll() {
    try {
      const data = await api('/api/state');
      state.settings = data.settings;
      state.meta = data;
      renderOverview(data);
      renderSettings(data.settings);
      await loadOrders();
      await loadAfterSales();
      await loadRuns();
      await loadPending();
      await loadNetworkInfo();
    } catch (error) {
      if (error.message !== '未登录') toast(error.message, true);
    }
  }

  function renderOverview(data) {
    const s = data.settings;
    const st = data.state;
    $('#stUploaded').textContent = data.counts.uploaded;
    $('#stDelivered').textContent = data.counts.delivered;
    $('#stPending').textContent = data.counts.pending;
    $('#stFailed').textContent = data.counts.failed;

    $('#lastRun').textContent = st.lastRunAt ? fmtTime(st.lastRunAt) : '—';
    $('#nextRun').textContent = st.nextRunAt ? fmtTime(st.nextRunAt) : (s.running ? '等待调度' : '已暂停');
    $('#kvInterval').textContent = `${s.intervalMinutes} 分钟`;
    $('#kvRunning').textContent = s.running ? '运行中' : '已暂停';
    $('#kvMode').textContent = s.mode === 'mock' ? '模拟数据' : '真实接口';
    $('#kvCursor').textContent = st.mallCursor ? fmtTime(st.mallCursor) : '—';

    const modeBadge = $('#modeBadge');
    modeBadge.textContent = s.mode === 'mock' ? '模拟' : '真实';
    modeBadge.className = `badge ${s.mode === 'mock' ? 'badge-mock' : 'badge-real'}`;

    const runBadge = $('#runBadge');
    runBadge.textContent = s.running ? '运行中' : '已暂停';
    runBadge.className = `badge ${s.running ? 'badge-running' : 'badge-paused'}`;

    $('#startBtn').disabled = s.running;
    $('#pauseBtn').disabled = !s.running;

    $('#mockPanel').classList.toggle('hidden', s.mode !== 'mock');
    renderMockOrderSelect();

    const hasMall = s.credentials.mallAppId && s.credentials.mallAppSecret;
    const hasJst = s.credentials.jstAppKey && s.credentials.jstAppSecret && s.credentials.jstAccessToken;
    $('#mallMeta').textContent = s.mode === 'mock' ? '模拟数据源' : hasMall ? '已配置' : '未配置';
    $('#jstMeta').textContent =
      s.mode === 'mock'
        ? '模拟数据源'
        : hasJst
          ? `已配置${s.jstShopId ? ` · 店铺 ${s.jstShopId}` : ' · 缺店铺编号'}`
          : '未配置';
  }

  function renderSettings(s) {
    $$('#modeSeg button').forEach((b) => b.classList.toggle('active', b.dataset.mode === s.mode));
    $('#modeNote').textContent =
      s.mode === 'mock'
        ? '模拟模式不发起任何外部请求，可独立验收全部流程。'
        : '真实模式将对企微管家与聚水潭发起实际请求，启动前请确认凭证与店铺编号。';

    $('#mallAppId').value = s.credentials.mallAppId === '***configured***' ? '已配置' : '';
    $('#mallAppId').placeholder = s.credentials.mallAppId ? '已配置（留空保持不变）' : '企微管家颁发的应用ID';
    $('#mallAppSecret').value = '';
    $('#mallAppSecret').placeholder = s.credentials.mallAppSecret ? '已配置（留空保持不变）' : '尚未配置';

    $('#jstAppKey').value = s.credentials.jstAppKey === '***configured***' ? '已配置' : '';
    $('#jstAppKey').placeholder = s.credentials.jstAppKey ? '已配置（留空保持不变）' : '开放平台应用 Key';
    $('#jstAppSecret').value = '';
    $('#jstAppSecret').placeholder = s.credentials.jstAppSecret ? '已配置（留空保持不变）' : '尚未配置';
    $('#jstAccessToken').value = '';
    $('#jstAccessToken').placeholder = s.credentials.jstAccessToken ? '已配置（留空保持不变）' : '授权后获得';
    $('#jstRefreshToken').value = '';
    $('#jstRefreshToken').placeholder = s.credentials.jstRefreshToken ? '已配置（留空保持不变）' : '用于到期前续期';
    renderTokenStatus(s.jstToken);

    $('#jstShopId').value = s.jstShopId || '';
    $('#intervalMinutes').value = s.intervalMinutes;
    $('#backfillMinutes').value = s.backfillMinutes;
    $('#expressMapping').value = JSON.stringify(s.expressMapping || {}, null, 2);
    $('#skuMapping').value = JSON.stringify(s.skuMapping || {}, null, 2);
    $('#allowPassThrough').checked = s.allowPassThroughExpress === true;
  }

  async function loadOrders() {
    const data = await api('/api/orders');
    state.orders = data.orders || [];
    const tbody = $('#orderRows');
    if (!data.orders.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="empty">暂无订单</td></tr>';
      return;
    }
    tbody.innerHTML = data.orders
      .map(
        (o) => `<tr>
        <td class="mono">${escapeHtml(o.order_code)}</td>
        <td class="mono">${escapeHtml(o.jst_o_id || '—')}</td>
        <td><span class="tag tag-${escapeHtml(o.status)}">${statusLabel(o.status)}</span></td>
        <td class="mono">${fmtTime(o.uploaded_at)}</td>
        <td class="mono">${fmtTime(o.delivered_at)}</td>
        <td>${escapeHtml(o.last_error || '—')}</td>
      </tr>`,
      )
      .join('');
    renderMockOrderSelect();
  }

  async function loadRuns() {
    const data = await api('/api/runs');
    const tbody = $('#runRows');
    const recent = $('#recentRuns');

    if (!data.runs.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="empty">暂无记录</td></tr>';
      recent.innerHTML = '<tr><td colspan="7" class="empty">暂无执行记录</td></tr>';
    } else {
      tbody.innerHTML = data.runs
        .map(
          (r) => `<tr>
        <td class="mono">${fmtTime(r.started_at)}</td>
        <td>${r.trigger === 'timer' ? '定时' : r.trigger === 'manual' ? '手动' : '启动'}</td>
        <td class="mono">${r.uploaded}</td>
        <td class="mono">${r.delivered}</td>
        <td class="mono">${r.skipped}</td>
        <td class="mono">${r.pending}</td>
        <td class="mono">${r.failed}</td>
        <td><span class="tag tag-${r.status === 'success' ? 'uploaded' : r.status === 'partial' ? 'pending_action' : r.status === 'failed' ? 'failed' : 'skipped'}">${statusLabel(r.status)}</span></td>
      </tr>`,
        )
        .join('');

      recent.innerHTML = data.runs
        .slice(0, 6)
        .map(
          (r) => `<tr>
        <td class="mono">${fmtTime(r.started_at)}</td>
        <td>${r.trigger === 'timer' ? '定时' : r.trigger === 'manual' ? '手动' : '启动'}</td>
        <td class="mono">${r.uploaded}</td>
        <td class="mono">${r.delivered}</td>
        <td class="mono">${r.pending}</td>
        <td class="mono">${r.failed}</td>
        <td>${escapeHtml(r.message || '')}</td>
      </tr>`,
        )
        .join('');
    }

    const logs = await api('/api/logs?limit=200');
    const logBody = $('#logRows');
    if (!logs.logs.length) {
      logBody.innerHTML = '<tr><td colspan="6" class="empty">暂无日志</td></tr>';
    } else {
      logBody.innerHTML = logs.logs
        .map(
          (l) => `<tr>
        <td>${fmtTime(l.created_at)}</td>
        <td>${l.direction === 'mall->jst' ? '→ ERP' : '→ 商城'}</td>
        <td>${escapeHtml(l.order_code || '—')}</td>
        <td>${l.action === 'upload' ? '上传' : '回传'}</td>
        <td><span class="tag tag-${l.status === 'success' ? 'uploaded' : l.status === 'pending' ? 'pending_action' : l.status === 'failed' ? 'failed' : 'skipped'}">${statusLabel(l.status)}</span></td>
        <td>${escapeHtml(l.reason || '—')}</td>
      </tr>`,
        )
        .join('');
    }
  }

  async function loadAfterSales() {
    const data = await api('/api/aftersales');
    state.afterSales = data.afterSales || [];
    renderAfterSales();
  }

  // ---------- 模拟操作（仅模拟模式） ----------

  function renderMockOrderSelect() {
    const select = $('#mockOrderSelect');
    if (!select) return;
    const current = select.value;
    const orders = (state.orders || []).filter((o) => o.status === 'uploaded' || o.status === 'delivered');
    select.innerHTML =
      '<option value="">先执行一轮同步，再选择</option>' +
      orders
        .map(
          (o) =>
            `<option value="${escapeHtml(o.order_code)}">${escapeHtml(o.order_code)}（${statusLabel(o.status)}）</option>`,
        )
        .join('');
    if (current && orders.some((o) => o.order_code === current)) select.value = current;
  }

  function mockOrderCode() {
    const code = $('#mockOrderSelect').value;
    if (!code) toast('请先在下拉框选择一笔订单', true);
    return code;
  }

  async function mockAction(label, path, body) {
    const box = $('#mockResult');
    box.textContent = `${label}中…`;
    box.className = 'check-result';
    try {
      const data = await api(path, { method: 'POST', body: JSON.stringify(body) });
      box.className = 'check-result ok';
      box.textContent = `${label}成功${data.afterSaleSn ? `，售后单号 ${data.afterSaleSn}` : ''}。点「立即执行一次」让同步跑一轮。`;
      await refreshAll();
    } catch (error) {
      if (error.message !== '未登录') {
        box.className = 'check-result bad';
        box.textContent = `${label}失败：${error.message}`;
      }
    }
  }

  $('#mockSeedBtn').addEventListener('click', () =>
    mockAction('生成模拟订单', '/api/mock/seed', { count: 3 }),
  );

  $('#mockShipBtn').addEventListener('click', () => {
    const orderCode = mockOrderCode();
    if (!orderCode) return;
    // 聚水潭 so_id 即商城订单号（见 src/mapping.js buildUploadPayload）
    mockAction('模拟 ERP 发货', '/api/mock/ship', { soId: orderCode });
  });

  $('#mockAfterSaleBtn').addEventListener('click', () => {
    const orderCode = mockOrderCode();
    if (!orderCode) return;
    mockAction('模拟买家申请售后', '/api/mock/aftersale', { orderCode, returnType: 1, refundStatus: 1 });
  });

  $('#mockRefundBtn').addEventListener('click', () => {
    const orderCode = mockOrderCode();
    if (!orderCode) return;
    const as = (state.afterSales || []).find((a) => a.order_code === orderCode);
    if (!as) {
      toast('这笔订单还没有售后单，先点「模拟买家申请售后」并执行一轮', true);
      return;
    }
    mockAction('模拟 ERP 确认退款', '/api/mock/aftersale-status', {
      afterSaleSn: as.after_sale_sn,
      status: 'Confirmed',
      shopStatus: 'SUCCESS',
    });
  });

  const MALL_AS_LABEL = {
    1: '待审核',
    2: '待退货',
    3: '待收货',
    4: '退款中',
    5: '已拒绝/退款拒绝',
    6: '已完成',
    7: '已关闭',
    8: '已拒绝/退货拒绝',
  };
  const AS_SYNC_LABEL = {
    uploaded: '已上传 ERP',
    upload_failed: '上传失败',
    pending_write: '需人工处理',
    pending: '待处理',
    skipped: '已跳过',
  };
  const AS_TYPE_LABEL = { 1: '仅退款', 2: '退货退款', 换货: '换货' };

  function afterSaleHint(row) {
    if (row.last_error === 'MALL_AFTERSALE_NO_WRITE_API') {
      const target = Number(row.jst_status === 'Cancelled' ? 7 : 4);
      return target === 7
        ? '聚水潭已作废该售后，需人工在商城后台关闭售后单'
        : '聚水潭已确认退款，需人工在商城后台执行退款；本工具不会自动写商城';
    }
    if (row.last_error === 'REFUND_AMOUNT_MISMATCH') return '两端退款金额差超过 1 分，请人工核对后再处理';
    if (row.sync_status === 'upload_failed') return '上传 ERP 失败，到期自动退避重试；也可手动执行立即重试';
    return '';
  }

  function renderAfterSales() {
    const tbody = $('#afterSaleRows');
    const list = state.afterSales;
    if (!list.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="empty">暂无售后单</td></tr>';
      return;
    }
    tbody.innerHTML = list
      .map((as) => {
        const sync = as.sync_status || '—';
        const tagClass =
          sync === 'uploaded' ? 'uploaded' : sync === 'upload_failed' ? 'failed' : sync === 'skipped' ? 'skipped' : 'pending_action';
        const jstState = [as.jst_status, as.jst_shop_status].filter(Boolean).join(' / ') || '—';
        return `<tr>
        <td class="mono">${escapeHtml(as.after_sale_sn)}</td>
        <td class="mono">${escapeHtml(as.order_code)}</td>
        <td>${escapeHtml(AS_TYPE_LABEL[as.return_type] || as.type || '—')}</td>
        <td class="mono">${as.refund_price != null ? (Number(as.refund_price) / 100).toFixed(2) : '—'}</td>
        <td><span class="tag tag-${Number(as.mall_status) === 7 || Number(as.mall_status) === 6 ? 'delivered' : Number(as.mall_status) === 5 || Number(as.mall_status) === 8 ? 'failed' : 'uploaded'}">${escapeHtml(MALL_AS_LABEL[as.mall_status] || '—')}</span></td>
        <td>${escapeHtml(jstState)}</td>
        <td><span class="tag tag-${tagClass}">${escapeHtml(AS_SYNC_LABEL[sync] || sync)}</span></td>
        <td>${escapeHtml(afterSaleHint(as) || as.last_error || '—')}</td>
      </tr>`;
      })
      .join('');
  }

  function renderPending() {
    const orders = (state.orders || []).filter((o) => o.status === 'pending_action');
    const afterSales = (state.afterSales || []).filter(
      (as) => as.sync_status === 'pending_write' || as.sync_status === 'pending' || as.sync_status === 'upload_failed',
    );
    const wrap = $('#pendingList');
    const seg = state.pendingSeg;
    if (seg === 'order' && !orders.length) {
      wrap.innerHTML = '<div class="empty">暂无待处理项</div>';
      return;
    }
    if (seg === 'aftersale' && !afterSales.length) {
      wrap.innerHTML = '<div class="empty">暂无售后类待处理项</div>';
      return;
    }
    if (seg === 'all' && !orders.length && !afterSales.length) {
      wrap.innerHTML = '<div class="empty">暂无待处理项</div>';
      return;
    }
    const orderHtml = (seg === 'all' || seg === 'order')
      ? orders
          .map(
            (o) => `<div class="pending-item">
        <div class="pi-kind">订单</div>
        <div class="pi-order">${escapeHtml(o.order_code)}</div>
        <div class="pi-reason">${escapeHtml(o.last_error || '需复核')}</div>
        <div class="pi-hint">${pendingHint(o.last_error)}</div>
      </div>`,
          )
          .join('')
      : '';
    const afterSaleHtml = (seg === 'all' || seg === 'aftersale')
      ? afterSales
          .map(
            (as) => `<div class="pending-item">
        <div class="pi-kind">售后</div>
        <div class="pi-order">${escapeHtml(as.after_sale_sn)} · ${escapeHtml(as.order_code)}</div>
        <div class="pi-reason">${escapeHtml(as.last_error || '需复核')}</div>
        <div class="pi-hint">${afterSaleHint(as) || '请人工核对后再决定是否重试'}</div>
      </div>`,
          )
          .join('')
      : '';
    wrap.innerHTML = orderHtml + afterSaleHtml;
  }

  function pendingHint(reason) {
    if (!reason) return '';
    if (reason.startsWith('MULTIPLE_PACKAGES')) return '多包裹：商城仅支持单包裹，需人工在商城按主包裹发货';
    if (reason.startsWith('PARTIAL_SHIPPED')) return '部分出库：等待剩余商品出库后复核，不提前标记发货';
    if (reason.startsWith('UNKNOWN_EXPRESS')) return '在「连接与配置 → 物流公司映射」补充该编码后重试';
    if (reason.startsWith('MANUAL_SHIPPING_CONFLICT')) return '商城已有物流单号，为保护手工发货未覆盖，请人工核对';
    if (reason.startsWith('MALL_REFUND_IN_PROGRESS')) return '商城售后进行中：已阻止自动发货，待售后完结后人工复核';
    if (reason.startsWith('MALL_AFTERSALE_IN_PROGRESS')) return '存在活跃售后单：已阻止自动发货，待售后完结后人工复核';
    if (reason.startsWith('MALL_ORDER_CANCELLED')) return '商城订单已取消：不再自动发货';
    if (reason === 'JST_SHOP_ID_NOT_CONFIGURED') return '未配置聚水潭店铺编号：在「连接与配置」填写 shop_id 后重试';
    return '请人工核对后再决定是否重试';
  }

  async function loadPending() {
    await loadAfterSales();
    renderPending();
  }

  function statusLabel(status) {
    const map = {
      uploaded: '已上传',
      delivered: '已回传',
      pending_action: '待处理',
      failed: '失败',
      skipped: '已跳过',
      success: '成功',
      partial: '部分失败',
      running: '执行中',
      busy: '占用中',
    };
    return map[status] || status || '—';
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => {
      const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
      return map[c];
    });
  }

  // ---------- 操作 ----------
  $('#startBtn').addEventListener('click', async () => {
    try {
      await api('/api/control', { method: 'POST', body: JSON.stringify({ action: 'start' }) });
      toast('同步已启动');
      await refreshAll();
    } catch (error) {
      toast(error.message, true);
    }
  });

  $('#pauseBtn').addEventListener('click', async () => {
    try {
      await api('/api/control', { method: 'POST', body: JSON.stringify({ action: 'pause' }) });
      toast('同步已暂停');
      await refreshAll();
    } catch (error) {
      toast(error.message, true);
    }
  });

  $('#runNowBtn').addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    btn.disabled = true;
    btn.textContent = '执行中…';
    try {
      const data = await api('/api/control', { method: 'POST', body: JSON.stringify({ action: 'run' }) });
      toast(data.result?.message || '执行完成');
      await refreshAll();
    } catch (error) {
      toast(error.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = '立即执行一次';
    }
  });

  $('#checkBtn').addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    const box = $('#checkResult');
    btn.disabled = true;
    btn.textContent = '检测中…';
    box.className = 'check-result';
    box.textContent = '正在验证两端鉴权…';
    try {
      const data = await api('/api/check', { method: 'POST', body: JSON.stringify({ target: 'all' }) });
      const lines = [];
      for (const [key, value] of Object.entries(data.targets)) {
        lines.push(`${key === 'mall' ? '企微管家' : '聚水潭'}  ${value.ok ? '✓' : '✗'}  ${value.message}`);
      }
      const allOk = Object.values(data.targets).every((t) => t.ok);
      box.className = `check-result ${allOk ? 'ok' : 'bad'}`;
      box.textContent = lines.join('\n');
    } catch (error) {
      box.className = 'check-result bad';
      box.textContent = error.message;
    } finally {
      btn.disabled = false;
      btn.textContent = '测连接';
    }
  });

  $('#modeSeg').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-mode]');
    if (!btn) return;
    $$('#modeSeg button').forEach((b) => b.classList.toggle('active', b === btn));
    $('#modeNote').textContent =
      btn.dataset.mode === 'mock'
        ? '模拟模式不发起任何外部请求，可独立验收全部流程。'
        : '真实模式将对企微管家与聚水潭发起实际请求，启动前请确认凭证与店铺编号。';
  });

  $('#saveBtn').addEventListener('click', async () => {
    const btn = $('#saveBtn');
    btn.disabled = true;
    try {
      let expressMapping;
      let skuMapping;
      try {
        expressMapping = JSON.parse($('#expressMapping').value || '{}');
        skuMapping = JSON.parse($('#skuMapping').value || '{}');
      } catch (error) {
        throw new Error('物流映射 / SKU 映射不是合法 JSON');
      }

      const credentials = {};
      const mallAppId = $('#mallAppId').value.trim();
      if (mallAppId && mallAppId !== '已配置') credentials.mallAppId = mallAppId;
      if ($('#mallAppSecret').value) credentials.mallAppSecret = $('#mallAppSecret').value;

      const jstAppKey = $('#jstAppKey').value.trim();
      if (jstAppKey && jstAppKey !== '已配置') credentials.jstAppKey = jstAppKey;
      if ($('#jstAppSecret').value) credentials.jstAppSecret = $('#jstAppSecret').value;
      if ($('#jstAccessToken').value) credentials.jstAccessToken = $('#jstAccessToken').value;
      if ($('#jstRefreshToken').value) credentials.jstRefreshToken = $('#jstRefreshToken').value;

      await api('/api/settings', {
        method: 'POST',
        body: JSON.stringify({
          mode: $('#modeSeg button.active')?.dataset.mode,
          intervalMinutes: Number($('#intervalMinutes').value),
          backfillMinutes: Number($('#backfillMinutes').value),
          jstShopId: $('#jstShopId').value.trim(),
          expressMapping,
          skuMapping,
          allowPassThroughExpress: $('#allowPassThrough').checked,
          credentials,
        }),
      });
      toast('配置已保存');
      await refreshAll();
    } catch (error) {
      toast(error.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  $('#refreshOrders').addEventListener('click', loadOrders);
  $('#refreshRuns').addEventListener('click', loadRuns);

  $('#refreshTokenBtn').addEventListener('click', async () => {
    const btn = $('#refreshTokenBtn');
    btn.disabled = true;
    btn.textContent = '续期中…';
    try {
      await api('/api/token/refresh', { method: 'POST', body: JSON.stringify({}) });
      toast('聚水潭令牌已续期，新令牌已加密保存');
      await refreshAll();
    } catch (error) {
      toast(error.message, true);
      await refreshAll();
    } finally {
      btn.textContent = '立即续期';
      btn.disabled = false;
    }
  });

  // ---------- 轮询 ----------
  function startPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = setInterval(async () => {
      try {
        const data = await api('/api/state');
        renderOverview(data);
      } catch {
        /* 静默，避免轮询期间打断 */
      }
    }, 15_000);
  }

  // ---------- 启动 ----------
  bootstrapSession();
})();
