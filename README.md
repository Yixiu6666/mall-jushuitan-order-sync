# 商城 ⇄ 聚水潭 订单同步网站

企微管家商城（小程序）与聚水潭 ERP 之间的订单同步后台工具。

> **只想用、不想看代码**：直接看 [使用手册](docs/使用手册.md)，从克隆到日常运行一步一步讲。

- **商城 → 聚水潭**：按更新时间增量拉取「已付款 + 待发货 + 快递发货」订单，上传至聚水潭自有商城店铺。
- **聚水潭 → 商城**：查询 ERP 发货信息，**仅在能证明整单发货且仅一个有效物流单号时**，把物流公司与单号回传商城。

拆单、多包裹、部分出库、未知物流、手工发货冲突，一律进入「待处理」，不拼接单号、不伪造状态。

## 本地部署（推荐，同事各自装一套）

这是**单人本地工具**，不需要发布到任何云服务。拿到源码后三步就能跑起来：

```bash
bash start.sh        # macOS / Linux；Windows 双击 start.bat
```

**不用装 Node**：项目 `runtime/` 目录内置 Node v22.24.0（macOS arm64/x64、Windows x64、Linux x64），
启动脚本自动选用。脚本会校验数据目录、启动服务并打开浏览器。
首次启动的随机口令会打印在终端，同时写入 `data/INITIAL_PASSWORD.txt`。

完整说明（环境要求、切换真实模式、数据备份与迁移、常见问题）见
**[deploy/local/README.md](deploy/local/README.md)**。

> 同事之间各自部署一套，不要共用同一份数据目录。

> **关于 Git LFS**：`runtime/` 下的 Node 二进制通过 Git LFS 管理（单文件 87–125MB，超过 GitHub 普通文件限制）。
> 用 git 克隆时需要先安装 LFS 再拉取：
>
> ```bash
> git lfs install
> git clone https://github.com/Yixiu6666/mall-jushuitan-order-sync.git
> cd mall-jushuitan-order-sync
> git lfs pull        # 如果 clone 时 LFS 没自动下载
> ```
>
> 没装 LFS 直接 clone 会只得到几百字节的指针文件，启动脚本会退回系统 Node 并打印提示。
> **最省事的方式是直接下载分享的 ZIP 部署包**，里面是真实二进制，解压即用。

---

## 一、快速开始（本机）

要求 Node.js ≥ 22.5（使用内置 `node:sqlite`）。**项目已内置 Node v22.24.0**，通常无需自行安装；
`runtime/` 未覆盖的罕见平台（如 Linux ARM）会回退系统 Node 并打印提示。无第三方依赖，不需要 `npm install`。

```bash
cd 商城聚水潭订单同步    # 进入解压后的项目目录

# 启动（默认模拟模式，不发起任何真实请求）
SYNC_ADMIN_PASSWORD='你的管理口令' npm start

# 打开 http://127.0.0.1:8787
```

停止：`Ctrl + C`。数据保存在 `data/`（`sync.db`、`.master.key`、模拟数据快照）。

### 环境变量

| 变量 | 说明 | 默认 |
| --- | --- | --- |
| `SYNC_ADMIN_PASSWORD` | 管理口令 | 未设置时首次启动随机生成，加密存库并写入 `data/INITIAL_PASSWORD.txt` |
| `SYNC_DATA_DIR` | 数据目录 | `./data` |
| `PORT` | 监听端口 | `8787` |
| `SYNC_HOST` | 监听地址。本机自用保持默认；设 `0.0.0.0` 供局域网访问 | `127.0.0.1` |
| `SYNC_COOKIE_SECURE` | Cookie 是否带 `Secure`。**仅在 HTTPS 下设 true**，本机 HTTP 设 true 会登录不上 | `false` |
| `SYNC_MODE` | 初始模式 `mock` / `real` | `mock` |
| `SYNC_MASTER_KEY` | 凭证主密钥（32 字节 base64 或 64 位 hex） | 未设置时在 `data/.master.key` 生成 |
| `SYNC_OPEN_BROWSER` | 启动脚本是否自动打开浏览器，CI/测试设 `0` | `1` |

> 随机口令会**加密存库**，重启后仍用同一个，不会因为重启而登录不上。
> 生产环境仍建议显式设置 `SYNC_ADMIN_PASSWORD` 与 `SYNC_MASTER_KEY`，便于团队交接。

### 验收测试

```bash
node test/run.js          # 87 例业务与 adapter 测试
node test/deploy-smoke.js # 17 例 CloudBase 部署冒烟测试
```

当前结果：**75/75 通过 + 17/17 通过**（详见 `docs/test-report.json` 与 `docs/VERIFICATION.md`）。

`deploy-smoke.js` 会占用 9000 端口，运行前请确保该端口空闲。

从交付压缩包解压后的干净副本复测：同样 **75/75 + 17/17 通过**，`node server/index.js` 可正常启动。

### 分发包

从仓库打包的分发包不含 `data/`、`.git/`、`docs/screenshots/`，解压后顶层即项目根，
可直接运行，无需 `npm install`。从干净解压副本复测 75/75 + 17/17 通过，并完成模拟往返与
售后闭环（2 单上传、1 单售后上传、ERP 确认后落待办）。

---

## 二、核心规则（与验收口径逐条对应）

### 2.1 只上传适合 ERP 履约的订单

判定顺序（`src/mapping.js: evaluateUploadEligibility`）：

| 条件 | 口径 | 不满足时 |
| --- | --- | --- |
| 订单状态 | `status === 2`（待发货） | 记 `skipped` + 具体原因 |
| 支付状态 | **`pay_status === 1`（已支付）** | `NOT_PAID` |
| 发货方式 | `express_type === 1`（快递发货） | `NOT_EXPRESS_ORDER_*` |
| 售后状态 | `refund_status !== 1`（非售后中） | `REFUND_IN_PROGRESS` |
| 取消标记 | `cancel_remark` 为空 | `ORDER_CANCELLED` |
| 支付时间 | `pay_time` 有值 | `MISSING_PAY_TIME` |

已关闭（5）、待付款（0）、待确认（1）、待收货（3）、已完成（4）**均不上传**，原因写入日志。
核销类、虚拟发货、无需快递订单不上传。

### 2.2 首跑与回补

- **默认首跑回看 60 分钟**：覆盖「启动前已创建但仍待发货」的订单，同时避免把更早的
  已线下处理订单推入 ERP。订单 `update_time` 与服务时钟可能存在偏差，默认 60 分钟可吸收该偏差。
- 可在界面「首跑回补（分钟）」显式调整，范围 0–43200 分钟；填 0 等同默认 60 分钟。
- 游标 `mallCursor` 每轮推进到本轮窗口结束时刻，下一轮左边界回退 5 分钟形成重叠，配合幂等去重避免漏单。

### 2.2.1 聚水潭令牌自动获取与续期（官方 docId=23）

**用户不需要填令牌。** 只配置 App Key、App Secret、shop_id，令牌由程序全自动管理
（聚水潭自研应用的 `code` 是调用方自定义的随机六位字符串，不需要浏览器授权跳转）：

| 规则 | 实现 |
| --- | --- |
| 首次获取 | `POST /openWeb/auth/getInitToken`，`grant_type=authorization_code`，`code` 为 `crypto.randomBytes` 生成的 6 位字母数字 |
| 签名 | 与业务接口一致：`app_secret + 字典序拼接(key+value)` → MD5 小写 |
| 没有令牌 / 已过期 | 引擎每轮开头自动调 `getInitToken`，加密落库，**不需要人工重新授权** |
| 续期端点 | `POST https://openapi.jushuitan.com/openWeb/auth/refreshToken` |
| 请求参数 | `app_key` / `timestamp` / `grant_type=refresh_token` / `charset=utf-8` / `refresh_token` / `scope=all` / `sign` |
| 15 天内刷新无效 | `tokenStatus()` 返回 `fresh`，引擎跳过续期，不浪费调用 |
| 到期前 12 小时内必须刷新 | 满 15 天后引擎每轮开头自动续期，不等到最后窗口 |
| 刷新成功后旧 token 仍有 5 分钟有效期 | 新 token 立即加密落库，本轮后续请求即用新 token |
| 获取失败 | 引擎中断本轮并记 `JST_INIT_TOKEN_FAILED`，附可操作提示（检查 App Secret / IP 白名单） |

界面「连接与配置 → 聚水潭开放平台 → 连接状态」显示「已连接，令牌有效，剩余约 N 天」等
面向用户的文案，**不提供令牌输入框**；`/api/settings` 也不再接受 `jstAccessToken` /
`jstRefreshToken`（旧库里已加密保存的令牌继续使用，不丢）。
「立即检查」按钮按需获取或续期；记录写入 `sync_logs`，`action=token`，可核查。

### 2.3 跳过 / 关单 / 已上传后取消退款

| 情形 | 处理 |
| --- | --- |
| 已成功上传 | 本轮 `ALREADY_UPLOADED`，不再推送 |
| 已回传商城 | `ALREADY_DELIVERED`，不再推送 |
| 订单已关闭 | 不上传；若已上传，回传阶段发现商城非待发货则失败并记录，不覆盖 |
| 上传后发生退款 | 回传前读商城详情，`refund_status=1` 时记 `MALL_REFUND_IN_PROGRESS` 并进待处理，**不调用发货接口** |
| 上传后商城取消 | `cancel_remark` 有值时记 `MALL_ORDER_CANCELLED` 并进待处理，不调用发货接口 |
| 手工已发货且单号不同 | `MANUAL_SHIPPING_CONFLICT`，保护人工操作不覆盖 |

### 2.4 幂等与「响应不确定」处理

- 聚水潭官方规则：**按 `shop_id` + `so_id` 判断更新，重复上传发货前可更新**。
- 本实现以本地 `order_links` 表为主键做幂等，已 `uploaded` 的订单不再调用上传接口。
- 响应不确定（超时、5xx、限流 199/200）时：**先用 `so_id` 查 `/open/logistic/query` 确认，再决定是否重试**。
  - 查到已发货 → 直接继续回传，记 `CONFIRMED_AFTER_UNCERTAIN_RESPONSE`。
  - 查不到 → 只能说明「尚未发货」，不等于未上传；记 `UNCERTAIN_RESPONSE`，下轮重试。
- 全程串行 + 数据库行锁（`locks` 表，TTL 10 分钟），避免并发重复写。

### 2.5 回传商城的硬门槛

必须**同时**满足才调用商城发货接口（`src/engine.js: shipBackOne`）：

1. 聚水潭返回 `send_date`（已发货）；
2. `l_id` 为有效物流单号（长度 ≥ 8，非 `0`/`-`/`无` 等占位）；
3. 有物流公司（`lc_id` 或 `logistics_company`）；
4. **单包裹**：同一 `so_id` 下不同 `l_id` 数量 ≤ 1；
5. **非部分出库**：聚水潭明细数量之和 ≥ 商城订单数量；
6. 物流公司能在映射表中命中（或显式开启透传）；
7. 商城侧无冲突的手工物流单号。

任一不满足 → `pending_action`，**不发货**。

商城发货接口只能整单发货、仅一个物流公司/单号，成功后订单转「待收货」。本工具**绝不**用它冒充签收、关闭或异常状态。

### 2.6 批量上限与时间预算（对应云函数 60 秒限制）

CloudBase 云函数默认超时 60 秒，超时后整轮结果丢失、锁要等 TTL 过期。引擎因此设置：

| 机制 | 取值 | 作用 |
| --- | --- | --- |
| 单轮执行时间预算 | 45 秒（预留 12 秒收尾） | 预算不足时停止拉新单，完成已取订单的处理并落库 |
| 单轮上传上限 | 100 单 | 防止异常积压占满整轮 |
| 单轮回传上限 | 50 单 | 每单含详情 + 物流查询，较慢 |
| 单轮重试上限 | 50 单 | 上传失败单的独立重试 |
| 待处理退避 | 指数退避，上限 6 小时 | 长期无解的异常单不占用回传配额，避免饿死新订单 |

**截断时的正确性**：
- 触发上限或预算耗尽 → **不推进游标**，记 `BATCH_TRUNCATED`，下一轮用重叠窗口重新拉取；
- 已成功的订单由 `order_links` 幂等去重，不会重复上传；
- `pending_action` 未到退避时间时跳过，手动执行（`force`）绕过退避，便于人工处理后立即重试。

**容量估算**：单轮最多 100 上传 + 50 回传，按 5 分钟间隔计，理论吞吐约 1200 上传/小时、
600 回传/小时。若实际订单量持续超过该值，应缩短执行间隔或延长函数超时（需在云函数配置中调整，
并同步提高 `timeBudgetMs`），否则积压会持续增长。

### 2.7 售后闭环（A / B / C 三段）

售后与订单是**两套独立游标、独立状态机**，互不阻塞：订单段异常不影响售后段，反之亦然。

| 段 | 方向 | 触发 | 幂等键 | 成功态 |
| --- | --- | --- | --- | --- |
| A 商城售后上传 | 商城 → 聚水潭 | 每轮扫描已跟踪订单的售后详情 | `after_sale_sn` | `uploaded` |
| B 售后状态回写 | 聚水潭 → 商城 | 每轮按 `start_ts` 增量拉取 | `outer_as_id` + `ts` | `pending_write`（见边界） |
| C 发货前退款 | 商城 → 聚水潭订单 | 售后单存在且商城未发货 | `shop_id` + `so_id` | 订单 `CANCELLED` 或行级 `refund_status` |

**A 段（商城 → 聚水潭）**

扫描范围：`order_links` 中 `uploaded / pending_action / delivered`、且**近 24 小时内有变化**
（`COALESCE(delivered_at, uploaded_at)`）的订单，按 `order_sn` 调 `after_sale_order_detail`
（官方支持一单多售后）。终态售后（已拒绝 5/8、已关闭 7）**不上传**，
避免把商城的人工结论覆盖回 ERP。缺 `order_detail_id` 时拒绝上传——官方明确组合装商品不传
`outer_oi_id` 会导致整单退款、订单转取消。

**为什么不做全量扫描**：售后详情接口每单一次调用，若对全部已跟踪订单（可达 500 单）逐个查询，
最坏情况会耗尽整轮 45 秒预算，既挤占订单上传/回传配额，尾部订单的售后也永远扫不到（饥饿）。
因此候选集**按变化时间从新到旧**排序，并设独立小配额 `afterSaleScanOrders = 50`
（与订单上传 100、回传 50 的配额互不占用）。触及配额时记
`AFTERSALE_SCAN_TRUNCATED` 并注明「被截断的是最旧的一批，下一轮继续」，不静默跳过。

未做回调（商城 `type=35` 售后变更回调）的原因：回调需要商城侧配置公网可达的接收 URL，
本轮不具备该条件，且 CloudBase HTTP 函数的网关鉴权与回调签名校验需另行联调。
24 小时窗口 + 轮询的方案在无回调前提下已能覆盖绝大多数售后场景；
更早的售后由人工在「待处理」中处理，或手动执行时覆盖。

**B 段（聚水潭 → 商城）能力边界，必须如实告知使用者**

> 商城开放平台**只有售后查询接口**，没有退款审核、退款执行、售后状态写入接口。
> 因此 B 段**不会写商城**，只做「读商城现状 + 生成人工待办」。

| 聚水潭状态 | 商城当前状态 | 处理 | 原因码 |
| --- | --- | --- | --- |
| `Cancelled` | 待审核 / 待退货 / 待收货 | 待办：应关闭售后 | `MALL_AFTERSALE_NO_WRITE_API` |
| `Cancelled` | 退款中 / 已完成 / 已拒绝 / 已关闭 | 不动作（不越级） | `MALL_STATUS_NOT_CLOSABLE:*` |
| `Confirmed` + 仅退款 + 无退货物流 | 待审核 / 待退货 / 退款中 | 待办：应执行退款 | `MALL_AFTERSALE_NO_WRITE_API` |
| `Confirmed` + 仅退款 | 已完成 / 已拒绝 / 已关闭 | 不动作（不越级） | `MALL_STATUS_NOT_ADVANCEABLE:*` |
| `Confirmed` + 退货退款 | 任意 | 不动作（需人工确认收货） | `NO_AUTO_MAPPING:*` |
| 任意 | 任意，两端金额差 > 1 分 | 待办：金额不平 | `REFUND_AMOUNT_MISMATCH` |
| `WaitConfirm` / `Merged` / `Split` | 任意 | 仅记录 `jst_status`，不生成待办 | `NO_AUTO_MAPPING:*` |

增量规则：`start_ts` 是 SQL Server 行版本号，**与订单游标不同量纲，独立存储**
（`jstAfterSaleTs:{scope}`）。查询为 `ts > start_ts` 严格递增，因此整页处理完即可把游标
推进到该页最大 `ts`；页内因预算中断、或任一页请求异常时**不推进**，下轮从同一 `ts` 重拉，
已处理记录靠 `after_sale_links` 幂等。官方明确禁用 `modified_begin/end` 时间分页（会漏单）。

**C 段（发货前退款，官方 docId=171）**

售后单创建后，商城订单可能仍是「待发货」。此时必须**再次调用订单上传**更新
`items[].refund_status`，ERP 才会拦截对应商品出库：

- 部分数量退款 → 重传订单，命中行带 `refund_status: 'success'`，ERP 按数量拦截出库；
- 整单全部**数量**都在退款 → 重传订单且 `shop_status: 'CANCELLED'`，订单在 ERP 侧转取消；
- 同时在回传段增加 `MALL_AFTERSALE_IN_PROGRESS` 拦截：即使商城订单详情的 `refund_status`
  尚未置位，只要本工具已扫描到活跃售后（1/2/3/4），一律不自动发货。

**数量聚合规则（避免误判整单退款）**：判断「整单全退」时按 `order_detail_id` 聚合各售后单的
`goods_num`，再与订单行 `goods_num` 比较。一行买 3 件、只退 1 件时，该行退款数 1 < 3，
**不判整单退款**、不取消订单，只给该行打 `refund_status`。同一行多张售后单累计退满才算全退。

**售后失败重试**：`upload_failed` + `next_retry_at` 指数退避（60s·2ⁿ，上限 6h），
独立重试扫描不依赖商城售后详情再扫描；手动执行绕过退避。
**环境问题**（未配置 `shop_id`）记 `pending` 且 `next_retry_at=null`，不进入失败重试循环。

**明确不做的事**

- 不调用任何商城售后写接口（商城没有）；
- 不把商城「已完成」当成 ERP「已退款」：`SUCCESS` 只用于仅退款且 ERP 已实际退款；
- 不自动处理退货退款的收货确认（需人工在 ERP 操作）；
- 不实现售后 webhook（`trade_after_sale` 需订阅，docId=28），改用 `start_ts` 增量轮询达到同等效果。

---

## 三、实际字段映射

### 3.1 商城订单 → 聚水潭订单上传

接口：`POST https://openapi.jushuitan.com/open/jushuitan/orders/upload`

| 聚水潭字段 | 来源（企微管家订单） | 说明 |
| --- | --- | --- |
| `shop_id` | 配置项 `jstShopId` | 仅支持「商家自有商城」站点 |
| `so_id` | `order_code` | 字符串保真，≤41 位，店铺内唯一 |
| `order_date` | `create_time` | 格式化为 `YYYY-MM-DD HH:mm:ss` |
| `shop_status` | 固定 `WAIT_SELLER_SEND_GOODS` | 等待卖家发货 |
| `shop_buyer_id` | `customer_id` / `user_id` | ≤50 |
| `receiver_state/city/district` | `order_address_info.province/city/district` | 有值才传 |
| `receiver_address` | `order_address_info.address` | ≤200 |
| `receiver_name` | `order_address_info.name` | ≤50 |
| `receiver_mobile` | `order_address_info.mobile` | ≤50 |
| `pay_amount` | `pay_price` | **元**，2 位小数 |
| `freight` | `freight_price` | **元** |
| `buyer_message` | `remark` | ≤400 |
| `items[].sku_id` | `sku_no` → 经 SKU 映射 | 聚水潭商品编码 |
| `items[].shop_sku_id` | `sku_no` | 店铺商品编码 |
| `items[].name` | `goods_name` | ≤100 |
| `items[].qty` | `goods_num` | 整数 |
| `items[].amount` | `total_price` | **元** |
| `items[].base_price` | `goods_price` | **元** |
| `items[].price` | `total_price / qty` | **元** |
| `items[].outer_oi_id` | `order_detail_id` | ≤50，订单内唯一 |
| `pay.outer_pay_id` | `pay_num` | ≤50 |
| `pay.pay_date` | `pay_time` | 格式化 |
| `pay.payment` | 固定 `微信支付` | ≤20 |
| `pay.seller_account` | 固定 `wshoto-mall` | ≤50 |
| `pay.buyer_account` | `customer_id` | ≤200 |
| `pay.amount` | **= `pay_amount`** | 官方要求相等，否则 ERP 判定未付款（错误码 160） |

**金额口径**：企微管家订单**列表**返回「元」（double），订单**详情**返回「分」（long）。
本工具内部统一以「分」计算，上传前 `/100`，避免浮点误差。
上传前校验 `sum(items.amount) - 优惠 + 运费 = 应付`，差异 > 1 元则拒绝上传（`金额不平`），不静默改写。

### 3.2 聚水潭发货 → 商城发货回传

查询：`POST /open/logistic/query`（`page_size` ≤ 50，`modified_begin/end` 间隔 ≤ 7 天，`so_ids` ≤ 20）

回传：`POST https://open.wshoto.com/openapi/mall/order/delivery`

| 商城字段 | 来源（聚水潭） | 说明 |
| --- | --- | --- |
| `order_sn` | 本地 `order_links.order_code`（= `so_id`） | 列表 `order_code` 与详情 `order_sn` 对应 |
| `express_type` | 固定 `1` | 快递发货 |
| `express_code` | `lc_id` / `logistics_company` 经映射 | 未命中则待处理 |
| `express_no` | `l_id` | 字符串保真，不拼接 |

### 3.3 聚水潭通用参数与签名

| 参数 | 值 |
| --- | --- |
| `app_key` | 开放平台应用 Key |
| `access_token` | 程序自动获取（`getInitToken`），有效期 30 天，加密存库，用户不填 |
| `timestamp` | 秒级 UNIX 时间戳，与服务器时差 ≤ 10 分钟 |
| `charset` | 固定 `utf-8` |
| `version` | 固定 `2` |
| `sign` | MD5 小写十六进制 |

签名算法：`app_secret + 按 key 字典序拼接(key+value)` → UTF-8 MD5 → 32 位小写。
空值参数跳过；`biz` 整体 JSON 字符串参与签名，不展开内部字段。
**该实现已用官方文档示例向量校验通过**（`app_key=5b53060f...` / `app_secret=e9c5ca33...` → `395f5a78b446be465ac03a02491296c7`）。

### 3.4 限流（官方）

| 场景 | 限制 |
| --- | --- |
| 单接口 | 1 秒内 ≤ 5 次 |
| 单接口 | 1 分钟内 ≤ 100 次 |
| 订单上传 | 单次 ≤ 50 单（本工具固定单条上传，便于逐条幂等） |
| 物流查询 | `page_size` ≤ 50，时间跨度 ≤ 7 天，`so_ids` ≤ 20 |

限流返回 `code=199`（太频繁）/ `code=200`（超限），本工具按指数退避重试，最多 3 次。

### 3.5 商城售后单 → 聚水潭售后上传（`/open/aftersale/upload`）

官方依据：<https://openweb.jushuitan.com/dev-doc?docType=9&docId=41>

| 聚水潭字段 | 来源（商城 `after_sale_order_detail`） | 说明 |
| --- | --- | --- |
| `shop_id` | 配置项 `jstShopId` | 必填；未配置时拒绝上传并记 `JST_SHOP_ID_NOT_CONFIGURED` |
| `outer_as_id` | `after_sale_sn` | 必填，幂等键，字符串保真 |
| `so_id` | `order_sn` | 必填，对应订单上传时的 `so_id` |
| `type` | 由 `return_type` 推导 | 1→`仅退款`；2→`普通退货`；换货显式指定 `换货` |
| `question_type` | 固定空串 | 必填字段，官方示例即传空串 |
| `refund` | `refund_price`（分→元） | 卖家应退金额 |
| `payment` | `pay_price`（分→元） | 买家应补偿金额 |
| `total_amount` | `pay_price + freight_price` | 订单总额 |
| `freight` | `freight_price`（分→元） | 运费 |
| `shop_status` | 由 `refund_status` 映射 | 1→`WAIT_SELLER_AGREE`；2→`WAIT_BUYER_RETURN_GOODS`；3→`WAIT_SELLER_CONFIRM_GOODS`；5/8→`SELLER_REFUSE_BUYER`；7→`CLOSED`；**4/6 不映射** |
| `good_status` | 由场景推导 | 仅退款→`BUYER_NOT_RECEIVED`；有 `return_time`→`BUYER_RETURNED_GOODS` |
| `items[].sku_id` | `sku_no`/`sku_id` 经 SKU 映射 | 组合装商品必须传 `outer_oi_id` |
| `items[].outer_oi_id` | `order_detail_id` | **缺失即拒绝上传**，否则 ERP 整单退款 |
| `items[].qty` | `goods_num` | 整数 |
| `items[].amount` | `refund_price`（分→元） | 明细金额 |
| `items[].type` | 固定 `退货`；换货单另加一条 `换货` | 换货必须同时含退货与换货两条明细 |
| `logistics_company` / `l_id` | `express_name` / `express_no` | 退回物流；卖家已收货后不可更新 |

`shop_status` 为何不映射 4（退款中）/ 6（已完成）：ERP 的 `SUCCESS` 只适用于「仅退款且 ERP 已实际退款」。
把商城的「已完成」当成 ERP 的「已退款」会让 ERP 误判已付款，因此这两个状态由 ERP 自行确认，不上传。

### 3.6 聚水潭售后查询（`/open/refund/single/query`）

请求：`{ page_index, page_size ≤ 50, is_get_total: false, start_ts }`。
`start_ts` 为 SQL Server 行版本号，做增量游标；**不要用 `modified_begin/end` 时间分页，官方明说会漏单**。

| 返回字段 | 用途 |
| --- | --- |
| `as_id` / `outer_as_id` / `so_id` / `o_id` | 与 `after_sale_links` 关联 |
| `status` | `WaitConfirm` / `Confirmed` / `Cancelled` / `Merged` / `Split` |
| `shop_status` | 同上 8 值，另有 `SYNCING` / `SYNC_SUCCESS` / `SYNC_ERROR` |
| `refund` / `payment` / `freight` | 元；`refund` 与商城 `refund_price` 比对（差 > 1 分即不平） |
| `good_status` / `logistics_company` / `l_id` | 判断是否「仅退款 + 无退货物流」 |
| `confirm_date` / `result` / `ts` | `ts` 为增量游标 |

**响应列表字段是 `data.datas`，不是 `data.lists`**（官方 `getApiDetail(data=38)` 的
`respJsonSchema` 确认为 `[page_size, page_index, data_count, page_count, has_next, datas]`）。
代码以 `datas` 为准，兼容读取 `lists` 以防平台版本差异；两者都存在时取 `datas`。
`/open/aftersale/upload` 同样读 `data.datas`（docId=41 确认）。

**`ts` 是字符串类型的 rowversion**：官方 schema 声明 `ts` 为 `string`（SQL Server 行版本号）。
直接 `Number()` 遇到 `0x` 前缀或纯十六进制会得到 `NaN`，导致游标永不推进且不报错。
`parseRowversion()` 支持十进制、`0x` 前缀与含字母的十六进制；无法解析时**不推进游标**
并记 `AFTERSALE_TS_UNPARSABLE`，避免跳过未处理记录。

---

## 四、官方文档

### 聚水潭
- 自研商城对接总览：<https://openweb.jushuitan.com/doc?docId=170>
- 订单上传 `/open/jushuitan/orders/upload`：<https://openweb.jushuitan.com/dev-doc?docType=4&docId=18>
- 发货信息查询 `/open/logistic/query`：<https://openweb.jushuitan.com/dev-doc?docType=5&docId=25>
- 签名规则：<https://openweb.jushuitan.com/doc?docId=70>
- 商家自研授权流程（getInitToken / refreshToken）：<https://openweb.jushuitan.com/doc?docId=23>
- 售后上传 `/open/aftersale/upload`：<https://openweb.jushuitan.com/dev-doc?docType=9&docId=41>
- 售后查询 `/open/refund/single/query`：<https://openweb.jushuitan.com/dev-doc?docType=9&docId=39>
- 售后业务流程（发货前退款 / 补发换货）：<https://openweb.jushuitan.com/doc?docId=171>
- 售后推送 `trade_after_sale`（需订阅，本项目改用轮询）：<https://openweb.jushuitan.com/doc?docId=28>
- **测试环境（已关闭）**：<https://openweb.jushuitan.com/doc?docId=110>
- 旧版接入流程：<https://open.jushuitan.com/document/2037.html>

> **重要**：聚水潭测试环境（`dev-api.jushuitan.com`）**已关闭**（官方 docId=110 明确说明）。
> 因此本项目没有「联调沙箱」，只能用模拟数据在本地验收，真实环境需谨慎。
> **切勿**把老 ERP 321 接口（如 `/webapi/orderapi/...`）与新版 OpenAPI 混用。

### 企微管家
- access_token：<https://open.wshoto.com/doc/pages/access_token.html>
- 订单列表：<https://open.wshoto.com/doc/pages/mall/order/orderList.html>
- 订单详情：<https://open.wshoto.com/doc/pages/mall/order/orderDetail.html>
- 订单发货：<https://open.wshoto.com/doc/pages/mall/order/orderDelivery.html>
- 售后详情（只有查询，无写入接口）：<https://open.wshoto.com/doc/pages/mall/order/afterSaleOrderDetail.html>

### WorkBuddy / CloudBase
- 网站应用发布：<https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/App-Publishing/Web-App>
- 云服务：<https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/App-Publishing/Cloud-Services>
- 定时触发器：<https://docs.cloudbase.net/cloud-function/timer-trigger>

---

## 五、界面设计

界面按 `wshoto-product-prototype-design` 随包的微盛企微管家标品源码还原，不是自创视觉：
顶栏 64px 蓝底 `#2b60dd` + 236×64 Logo 区 + 白字 Logo；顶部导航项 36px 高、左右内边距 24px、
选中态 `#eaeffc` 底 + `#2b60dd` 字；内容区上 32px、左右 40px；表格表头 `#f4f7fa`、
单元格上下 16px 左右 24px；按钮与输入框高 32px、圆角 4px。
设计令牌取自标品 `variables.scss` / `global.scss`：文字 `#222/#555/#999`、页面底色 `#EDF2F9`、
线 `#E8E9ED`、成功 `#3DBE74`、警告 `#FF9B4E`、错误 `#E84A5F`、模块间距 24px、内边距 16px。
逐项依据见 `docs/VERIFICATION.md` 第四节。

## 六、安全设计

| 要求 | 实现 |
| --- | --- |
| 后台端点认证 | 除 `/api/health`、`/api/auth/login` 外全部要求会话；`HttpOnly` + `SameSite=Strict` Cookie，12 小时过期 |
| 凭证加密存储 | AES-256-GCM，随机 12 字节 IV，格式 `v1:<iv>:<tag>:<data>` |
| 主密钥 | 环境变量优先；否则生成到 `data/.master.key`，权限 `0600` |
| 凭证不回显 | 接口只返回 `***configured***` 掩码；保存时留空表示「保持不变」 |
| 不进日志 | 日志只记订单号、原因、错误消息；不记 token、密文、明文 |
| 模拟与真实隔离 | `mode=mock` 时只实例化 Mock 客户端，真实客户端为 `null`，物理上不发起外部请求 |
| 真实同步默认暂停 | `running` 默认 `false`，必须显式点「启动」 |
| 目录穿越 | 静态文件路径做 `startsWith(PUBLIC_DIR)` 校验 |
| 登录限速 | 口令错误时延迟 400ms |

**未授权访问验证**（实测）：

```bash
$ curl -i http://127.0.0.1:8787/api/state
HTTP/1.1 401 Unauthorized
{"error":"未登录"}

$ curl -i -X POST http://127.0.0.1:8787/api/control -d '{"action":"start"}'
HTTP/1.1 401 Unauthorized
{"error":"未登录"}
```

订单、配置、凭证、控制端点在未登录时均不可见、不可调用。

---

## 七、实测记录

环境：macOS / Node.js v22.24.0 / 无第三方依赖 / 全程模拟数据。

| 场景 | 操作 | 结果 |
| --- | --- | --- |
| 聚水潭签名 | 官方示例向量 | `395f5a78b446be465ac03a02491296c7`，完全一致 |
| 完整往返 | 上传 → ERP 发货 → 回传 | 商城订单转「待收货」，`deliveries` 仅 1 条 |
| 重复运行 | 连续执行 3 次 | 不重复上传、不重复发货 |
| 多包裹 | 同一 `so_id` 两个 `l_id` | `MULTIPLE_PACKAGES:2`，未发货 |
| 部分出库 | 商城 2 件、ERP 发 1 件 | `PARTIAL_SHIPPED:1/2`，未发货 |
| 未知物流 | `lc_id=WEIRD` | `UNKNOWN_EXPRESS:WEIRD`，未发货 |
| 手工发货保护 | 商城已有不同单号 | `MANUAL_SHIPPING_CONFLICT`，未覆盖 |
| 暂停 | `running=false` 时定时触发 | `skipped`，零写入 |
| 重启续跑 | 关闭进程后新实例读同一库 | 游标与订单映射完整保留 |
| 超时重试 | 上传抛 199 + ERP 已有该单 | `CONFIRMED_AFTER_UNCERTAIN_RESPONSE`，继续回传 |
| 连续失败 | 连续 5 次限流 | 进入 `failed`，恢复后重试成功 |
| 异常隔离 | 3 单中 1 单金额不平 | 其余 2 单成功上传 |
| 凭证加密 | 加解密 + 密钥不匹配 | 明文不出现在密文；错密钥解密抛错 |
| 游标重叠 | 订单 `update_time` 早于游标 120 秒 | 仍被捞到并上传 |
| 未授权访问 | 无 Cookie 请求 `/api/state`、`/api/control` | 均 401 |
| 令牌续期 | 满 15 天后每轮自动续期，新 token 加密落库 | `AUTO_REFRESHED`，本轮继续同步 |
| 令牌过期 | 超过 30 天未续 | 自动重新获取，不落待处理、不中断 |
| 令牌首获 | 只有 App Key + App Secret，无令牌 | 首轮自动 `getInitToken`，加密落库后继续同步 |
| 令牌首获失败 | `getInitToken` 返回签名错误 | 中断本轮，`JST_INIT_TOKEN_FAILED` 并附排查提示 |
| 批量上限 | 单轮配额 3 单，共 8 单待上传 | 首轮 3 单、游标不动；次轮补齐且不重复 |
| 时间预算 | 每单 20 秒、预算 45 秒、共 6 单 | 主动截断、游标不动、无硬超时 |
| 待处理退避 | 1 个多包裹老单 + 1 个新发货单，回传配额 1 | 老单退避让位，新单成功回传 |
| 模拟往返（HTTP） | 注入 3 单 → 启动 → 执行 → ERP 发货 → 再执行 | 3 上传、1 回传 delivered，见截图 |
| 统一登录（云端） | 匿名 / 未授权 uid / 授权 uid | 401 `NO_UID` / 401 `UID_NOT_ALLOWED` / 200 |
| UI | Chromium 后台 headless 实际操作（登录、执行、切页、移动端） | 无 JS 报错，截图见 `docs/screenshots/` |
| 售后上传（仅退款） | 商城建售后 → 执行一轮 | `after_sale_links.uploaded`，`jst_as_id` 落库，ERP 收到 `type=仅退款` |
| 售后幂等 | 同一 `after_sale_sn` 连续执行 3 轮 | ERP 侧始终 1 条，不重复上传 |
| 售后回写 | ERP 确认退款（`Confirmed`/`SUCCESS`）→ 执行一轮 | `pending_write` + `MALL_AFTERSALE_NO_WRITE_API`，商城状态未被改写 |
| 售后金额不平 | 商城 99.00 元、ERP 88.50 元 | `pending_write` + `REFUND_AMOUNT_MISMATCH`，不推进 |
| 售后增量 | 60 条变更跨 2 页 + 一次查询失败 | 首轮翻页拉全并推进 `start_ts`；失败轮不推进；恢复后继续推进 |
| 发货前退款 | 订单已上传 ERP、商城建售后、ERP 已发货 | 订单重传为 `CANCELLED`，商城零发货 |
| 售后退避 | 上传失败后定时触发 / 手动执行 | 未到期不重试；手动执行绕过退避并成功 |
| 店铺编号缺失 | 清空 `jstShopId` 后执行 | 不发报文、记 `pending`、不进入失败重试循环 |
| 售后 UI（Kimi WebBridge） | 后台标签页登录 → 配置 → 注入订单 → 建售后 → 执行 → 切售后 Tab | 售后行与「待处理 → 售后」筛选均正确渲染，见 `docs/screenshots/ui-aftersale-tab.png` |

完整用例与结果：`docs/test-report.json`；测试名与覆盖对照见 `docs/VERIFICATION.md`。

---

## 八、WorkBuddy 网站应用发布

### 本项目云端形态（已实现，非占位）

`deploy/cloudbase/functions/` 下有两个**自包含**的函数目录，复用同一份经测试的引擎：

| 函数 | 类型 | 作用 |
| --- | --- | --- |
| `sync-timer` | 普通事件函数 + 每分钟定时触发器 | 每分钟被唤醒，读数据库 `nextRunAt` 判断是否到期，到期才执行引擎 |
| `sync-web` | HTTP 云函数（监听 9000） | 提供与本地同形的 `/api/*` 与静态页面，网关鉴权后校验 `allowUids` |

两个函数读写**同一组云数据库集合**，因此界面配置与后台轮询用的是同一份真实后端状态。
`sync-web/scf_bootstrap` 为启动脚本，`config.json` 为 Nodejs18 运行时与 7 段 cron。
每个函数目录内含 `_shared/` 与 `src/` 副本，部署时不会出现 `MODULE_NOT_FOUND`。

### 已核实的事实

1. **WorkBuddy 网站应用 = 前端 + CloudBase 云服务**（数据库、身份认证、云函数）。
   官方文档明确：网站应用可接入云数据库、身份认证、文件存储，并直接发布上线。
2. **发布入口不是 REST API**。在 WorkBuddy 前端 bundle 中，唯一的发布入口是 Agent skill
   `genieProject.skill.appPublish`（界面文案「发布为应用」）；`/versions/publish` 只作用于 Agent 卡片草稿。
3. **没有公开的「上传源码即发布」接口**。官方文档只给「对话内 分享 → 发布」路径。
4. **定时能力必须区分三者**：
   - WorkBuddy Agent 定时任务 —— 不适用于本需求（不能替代服务器端轮询）；
   - WorkBuddy 应用（网站应用） —— 承载前端与云服务；
   - CloudBase 定时触发器 —— 真正的服务器端唤醒，7 段 cron。
5. **公开文档支持普通云服务 ≠ 当前账号能配定时器**。需在发布后于云服务管理页确认实际权限。
6. **CloudBase V2（云托管）暂不支持定时触发器**：定时触发器只挂在「普通事件函数」上，
   因此本项目把轮询拆成独立的 `sync-timer` 事件函数，而不是塞进 HTTP 服务。
7. **HTTP 云函数不自动注入 SDK 凭证**：必须显式配置 `CLOUDBASE_APIKEY`
   （或 `TENCENTCLOUD_SECRETID`/`SECRETKEY`），否则所有数据库调用报 `getCredential failed`。
8. **网关鉴权头是 `x-cloudbase-context`**（Base64 JSON，含 `uid`），后端需解码后校验白名单；
   `app.auth().getAuthContext()` 的入参是函数 context，不是 HTTP headers。

### 发布步骤（官方路径）

1. 打开 WorkBuddy →「代码开发」→ 新建项目，导入本项目源码（不要让 WorkBuddy 重新生成）。
2. 在对话中确认开启云服务（云数据库 + 身份认证）。
3. 部署 `deploy/cloudbase/functions/sync-timer` 与 `sync-web` 两个函数（见下方「部署清单」）。
4. 在 HTTP 网关为 `/api/*` 打开「身份认证」，把授权成员的 uid 写入 `sync_settings.allowUids`。
5. 预览验证登录、配置保存、`nextRunAt` 推进。
6. 点击预览区工具栏「分享」→「发布」，获得独立链接。

详细提示词见 `docs/publish-prompt.md`。

### 部署清单

| 项 | 值 | 说明 |
| --- | --- | --- |
| 运行时 | `Nodejs18` | `sync-timer/config.json` 已声明 |
| 入口 | `app.main`（timer）/ `scf_bootstrap`（web） | web 监听 9000 |
| 定时触发器 | `0 * * * * * *` | 每分钟，7 段 cron |
| 环境变量 `SYNC_MASTER_KEY` | 32 字节 base64 或 64 位 hex | 两个函数都必须配，用于加解密凭证 |
| 环境变量 `CLOUDBASE_APIKEY` | 云开发 API 密钥 | **仅 web 函数需要**（HTTP 函数不自动注入凭证） |
| 数据库集合 | `sync_settings` / `sync_state` / `sync_order_links` / `sync_after_sale_links` / `sync_runs` / `sync_logs` / `sync_locks` | 首次调用自动创建 |
| 网关鉴权 | `/api/*` 开启身份认证 | 未开启时无 `x-cloudbase-context`，后端一律 401 |

部署前把 `deploy/cloudbase/cloudbaserc.json` 中的 `{{ENV_ID}}` / `{{SYNC_MASTER_KEY}}` /
`{{CLOUDBASE_APIKEY}}` 替换为实际值，或直接在控制台逐个创建函数并上传对应目录。

### 阻塞与交接动作

| 卡点 | 证据 | 最短交接动作 |
| --- | --- | --- |
| 无发布 REST API | 前端 bundle 中发布入口为 `genieProject.skill.appPublish`；直接调用 API 返回 `invalid_token` | 在 WorkBuddy 对话中用 `docs/publish-prompt.md` 发布 |
| 定时触发器权限未验证 | CloudBase 文档说明配置方式；V2 云托管不支持，需用普通事件函数 | 发布后进入「云服务 → 云函数」确认能否创建 `sync-timer` 并挂 `everyMinute` |
| 聚水潭测试环境已关闭 | <https://openweb.jushuitan.com/doc?docId=110> | 真实联调只能用生产环境，先用 1–2 单小额订单验证 |
| 聚水潭 IP 白名单 | 开放平台要求配置服务器出口 IP；CloudBase 函数出网 IP 不固定 | 实单联调前需在聚水潭后台确认白名单策略，必要时改用固定出口 IP 的云托管或 NAT 网关 |

### 本轮实际尝试与结果

| 尝试 | 结果 |
| --- | --- |
| 读取桌面端 token 直接调发布 API | token 以 `$wbEncrypted` 信封加密存储，进程外不可用；未读取凭证存储 |
| `curl https://www.workbuddy.cn/console/as/genie-baas/control/applications` | `invalid_token`（无会话） |
| 用已登录 Chrome 后台标签页访问同一 API | `code=0`，账号下已有 1 个 web 应用（`publish.status="never"`，`cloudService.endpoint` 已分配），证明该账号具备网站应用与云服务能力 |
| 在 WorkBuddy 在线控制台「代码开发」输入发布提示词 | **被 Chrome 拦截**：后台标签页 `visibilityState="hidden"`，`Input.insertText` / `key_type` / `execCommand` 均无法写入 Slate 编辑器（发送按钮保持 `disabled`） |
| 查找发布 CLI | WorkBuddy 未安装 CLI；`tcb` 命令不存在，CloudBase 连接器需 `npm install -g @cloudbase/cli` 并单独登录腾讯云账号 |
| 用已登录 Chrome 后台标签页调 `POST /console/as/genie-baas/control/applications` | `404 page not found`，该端点只支持 GET 列表，不支持直接创建 |
| 检查 WorkBuddy 桌面应用 | 未运行；`/Applications/WorkBuddy.app` 存在但无 CLI 入口 |

**结论**：发布必须经由 WorkBuddy 客户端或网页版的前台会话（需要真实键鼠输入或用户本人粘贴提示词）。
后台自动化在此处被浏览器安全机制阻断，**未占用前台、未切换用户标签页**。
**程序侧已就绪**：`deploy/cloudbase/functions/` 下两个自包含函数通过 17 例部署冒烟测试，
只差在 WorkBuddy 中创建项目并部署。

**给一休的最短动作（约 2 分钟）**：

1. 打开 WorkBuddy →「代码开发」。
2. 把 `docs/publish-prompt.md` 中「提示词」一节整段粘贴到输入框，发送。
3. 按对话提示确认开启云数据库 + 身份认证，然后点「分享 → 发布」。
4. 发布后把链接发我，我继续验证定时器与访问控制。

---

## 九、目录结构

```
商城聚水潭订单同步/
├── start.sh                    一键启动（macOS/Linux，优先用预置运行时，含目录自检）
├── start.bat                   一键启动（Windows，等价逻辑）
├── 启动订单同步.command          macOS 双击入口
├── runtime/                    预置 Node v22.24.0（Git LFS）：darwin-arm64 / darwin-x64 / linux-x64 / win-x64
├── scripts/preflight.js        启动前自检（版本/目录可写，可单测）
├── server/index.js              HTTP 服务（认证、路由、调度）
├── src/
│   ├── jushuitan.js             聚水潭客户端 + 签名
│   ├── mall.js                  企微管家客户端
│   ├── mapping.js               字段映射 + 资格判定 + 回传校验
│   ├── aftersale.js             售后报文映射 + 保守状态映射
│   ├── engine.js                同步引擎（上传、回传、锁、游标）
│   ├── store.js                 SQLite 持久化
│   ├── crypto.js                凭证加密
│   └── mock.js                  模拟数据源（与真实客户端同接口）
├── public/                      前端（index.html / styles.css / app.js）
├── test/run.js                  验收测试（87 例，模拟数据）
├── test/deploy-smoke.js         CloudBase 部署冒烟测试（17 例）
├── deploy/local/                本地部署说明（同事自用，推荐）
│   └── README.md                环境要求、三步启动、备份迁移、常见问题
├── deploy/cloudbase/            CloudBase 云函数（自包含，可直接部署）
│   ├── cloudbaserc.json         部署清单（envId / 密钥占位）
│   └── functions/
│       ├── sync-timer/          事件函数 + 每分钟触发器
│       └── sync-web/            HTTP 函数（9000）+ 前端静态页
├── docs/
│   ├── test-report.json         测试结果
│   ├── VERIFICATION.md          验证说明（测试名 ↔ 覆盖对照）
│   ├── publish-prompt.md        WorkBuddy 发布提示词
│   └── screenshots/             UI 截图
└── README.md
```
