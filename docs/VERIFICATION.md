# 验证说明（测试名 ↔ 实际覆盖）

本文件逐条列出自动化测试名称与其实际验证的行为，便于复核「测试名与覆盖是否一致」。
全部测试只使用模拟数据，不发起任何真实订单写入。

运行方式：

```bash
node test/run.js          # 87 例业务与 adapter 测试
node test/deploy-smoke.js # 17 例 CloudBase 部署冒烟测试
```

> 注意：`deploy-smoke.js` 会启动 `sync-web` 监听 9000 端口，运行前请确保该端口空闲。

---

## 一、业务测试 `test/run.js`（87 例）

### 1. 签名与字段映射

| 测试名 | 实际覆盖 |
| --- | --- |
| 聚水潭签名与官方示例向量一致 | 用官方文档示例参数计算 MD5，结果与官方给出的签名逐字符一致 |
| 订单报文金额自洽，pay.amount 等于应付 | 多件 + 优惠 + 运费场景，验证 `sum(items) - coupon + freight = pay_amount` 且 `pay.amount` 相等 |
| 金额不平时拒绝上传而非静默改写 | 篡改 `pay_price` 使其与明细不符，断言抛错且不上传 |
| 订单号与 SKU 按字符串保真，不丢精度 | 19 位订单号、19 位 SKU 经映射后仍为原字符串 |

### 2. 上传资格

| 测试名 | 实际覆盖 |
| --- | --- |
| 仅已付款 + 待发货 + 快递订单可上传 | 正例通过；未付款、已关闭、已发货、虚拟发货、售后中、已取消分别返回对应原因码 |

### 3. 回传门槛

| 测试名 | 实际覆盖 |
| --- | --- |
| 模拟订单往返：上传 → 发货 → 回传商城 | 完整链路：上传成功 → ERP 标记发货 → 回传 → 商城状态转待收货 |
| 多包裹拦截，不拼接单号 | 同一 `so_id` 两个不同 `l_id`，断言 `MULTIPLE_PACKAGES` 且商城未被写发货 |
| 部分出库拦截，不提前标记发货 | 商城 2 件、ERP 只发 1 件，断言 `PARTIAL_SHIPPED` 且未发货 |
| 未知物流公司进入待处理，不猜测 | `lc_id` 不在映射表且未开透传，断言 `UNKNOWN_EXPRESS` |
| 商城已有不同物流单号时保护手工发货 | 商城已有 `SF111`、ERP 给 `SF222`，断言 `MANUAL_SHIPPING_CONFLICT` |
| 缺少物流单号或过短时不回传 | `l_id` 为空 / `0` / 过短，断言不发货 |

### 4. 调度、幂等与恢复

| 测试名 | 实际覆盖 |
| --- | --- |
| 暂停后定时触发不执行 | `running=false` 时 `runOnce` 返回 `skipped`，零写入 |
| 重启后从数据库恢复游标并续跑 | 关闭 store 后用同一数据库新建实例，游标与订单映射完整保留 |
| 重复运行不重复上传 | 连续执行 3 次，上传调用次数与订单数一致 |
| 超时/限流后先查后重试，已存在则不重复上传 | 上传抛可重试错误，引擎先查 ERP 已有该单，记 `CONFIRMED_AFTER_UNCERTAIN_RESPONSE` 并继续回传 |
| 连续失败进入失败态且可重试 | 连续 5 次失败后状态为 `upload_failed`，恢复后重试成功 |
| 单条失败不阻塞其余订单 | 3 单中 1 单金额不平，其余 2 单成功上传 |
| 游标带重叠窗口，边界订单不漏 | 订单 `update_time` 早于游标 120 秒仍被捞到 |
| 触及拉单分页上限时不推进游标，避免漏单 | 模拟 40 页仍有下一页，断言游标不动且记 `WINDOW_INCOMPLETE:PAGE_LIMIT` |
| 空页但 hasMore=true 时视为未读完，不推进游标 | 断言 `complete=false` 且游标不动 |
| 模拟与生产的游标、锁、运行状态互不串用 | mock 与 real 的锁名、游标键、运行键均不同；只启动 mock 时 real 不执行 |

### 5. 状态独立与重试

| 测试名 | 实际覆盖 |
| --- | --- |
| 上传失败单不进入回传队列（状态独立） | `upload_failed` 单据不在回传扫描结果中 |
| 上传失败重试不依赖商城更新时间窗口（旧失败单不漏） | 订单已滑出更新时间窗口，仍被独立重试扫描捞到并成功上传 |
| 曾进入待处理或发货失败的订单不会被重新上传 | `pending_action` / `failed` 状态的订单在商城再次出现时不会被重新上传 |
| 大量已完结订单不会饿死老的待回传订单 | 先按状态过滤再 limit，老 `uploaded` 单仍能被处理 |

### 6. 售后与取消拦截

| 测试名 | 实际覆盖 |
| --- | --- |
| 已传 ERP 后商城出现退款标记时阻止自动回传 | `refund_status=1` 时断言 `MALL_REFUND_IN_PROGRESS`，不调用发货接口 |
| 已传 ERP 后商城标记取消时阻止自动回传 | `cancel_remark` 有值时断言 `MALL_ORDER_CANCELLED` |

### 6.1 售后闭环（商城 ⇄ 聚水潭）

| 测试名 | 实际覆盖 |
| --- | --- |
| 售后报文映射：仅退款（type / good_status / outer_oi_id / amount 正确） | 断言 `type=仅退款`、`good_status=BUYER_NOT_RECEIVED`、`shop_status=WAIT_SELLER_AGREE`、SKU 映射生效、`outer_oi_id` 对 19 位长整型字符串保真、分转元正确 |
| 售后报文映射：退货退款（普通退货 + 退回物流） | 断言 `type=普通退货`、`shop_status=WAIT_SELLER_CONFIRM_GOODS`、`good_status=BUYER_RETURNED_GOODS`、`l_id`/`logistics_company` 取自商城退回物流 |
| 售后报文映射：换货同时含换货与退货两条明细 | 断言 `type=换货` 且 `items` 恰为两条（`退货` + `换货`），换货行用新 SKU，两行同 `outer_oi_id` |
| 缺 order_detail_id 时拒绝上传，防止 ERP 整单退款 | 断言抛错且信息含 `order_detail_id`，不生成任何报文 |
| after_sale_sn 幂等：重复扫描不重复上传 | 同一售后单连续 3 轮扫描，ERP 侧始终 1 条，`sync_status=uploaded` |
| 聚水潭售后增量：start_ts 推进 + 分页不漏 + 异常不推进 | 60 条变更跨 2 页全部处理且游标推进到最大 `ts`；注入查询失败后游标不动；恢复后继续推进 |
| 两端退款金额差超过 1 分 → pending 不推进 | 商城 99.00 元、ERP 88.50 元，断言 `pending_write` + `REFUND_AMOUNT_MISMATCH` |
| 商城无售后写入接口 → pending 且原因码 MALL_AFTERSALE_NO_WRITE_API | ERP `Confirmed/SUCCESS` 且商城仍待审核，断言落 `pending_write`、商城售后状态未被改写、`deliveries` 为空 |
| 商城售后已终态时不越级（Confirmed 但商城已完成 → none） | 商城已完成时 `action=none` 且原因 `MALL_STATUS_NOT_ADVANCEABLE`；待审核时 `Cancelled` 可关闭（目标 7） |
| 发货前退款：阻止自动回传且重传订单标记 refund_status（MALL_REFUND_IN_PROGRESS 不回归） | 订单已传 ERP、商城建售后、ERP 已发货，断言商城零发货 + `MALL_AFTERSALE_IN_PROGRESS` + 订单重传为 `CANCELLED` |
| 商城 refund_status=1 拦截不回归（原有 MALL_REFUND_IN_PROGRESS） | 断言原因码仍为 `MALL_REFUND_IN_PROGRESS`，未被新逻辑改写 |
| 售后上传失败退避重试，手动执行绕过退避 | 首次失败落 `upload_failed` 且 `next_retry_at` 在未来；未到期定时触发不重试；手动执行立即重试成功 |
| 未配置聚水潭店铺编号时不发出报文，记 pending 而非失败重试 | 清空 `jstShopId`，断言 ERP 侧零上传、订单落 `pending_action`（非 `upload_failed`）、游标正常推进 |
| adapter 捕获：售后查询读 data.datas（官方 docId=38 结构） | 起本地 HTTP 服务器返回官方真实结构（`data.datas`，无 `lists`），断言 `queryRefunds` 解析出记录、`is_get_total=false`、`start_ts` 正确 |
| adapter 捕获：售后上传读 data.datas（官方 docId=41 结构） | 本地服务器返回 docId=41 的 `data.datas`，断言 `issuccess` / `as_id` / `outer_as_id` 解析正确 |
| rowversion 解析：十进制 / 0x 前缀 / 纯十六进制 / 非法值 | 断言四种 `ts` 形态的解析结果，非法值返回 `null` |
| ts 不可解析时不推进售后游标（保守，不静默丢数据） | `ts="garbage"` 时断言游标保持 0，不跳过未处理记录 |
| 一行买 3 件只退 1 件：不判整单退款，仅标记该行 refund_status | 断言订单 `shop_status` 不是 `CANCELLED`、该行带 `refund_status: 'success'`、回传段保护性拦截为待处理 |
| 同一行多张售后单累计达整行数量时才判整单退款 | 两张各退 1 件、行共 2 件，断言走 `CANCELLED` |
| 500 个已跟踪订单时售后扫描调用有上界，新订单优先被覆盖 | 490 个 30 天前上传 + 10 个刚上传，断言单轮售后详情调用 ≤ 50 且最新订单的售后被扫到 |

### 6.2 本地部署（一键启动、健康检查、Cookie、首次引导）

| 测试名 | 实际覆盖 |
| --- | --- |
| SYNC_COOKIE_SECURE=true 时登录响应 Set-Cookie 含 Secure；默认不含 | 起两个真实 App 实例（随机端口），分别断言登录响应的 `Set-Cookie` 含 / 不含 `; Secure` |
| /api/health 无需鉴权，返回 mode/running/nodeVersion，且不含凭证字样 | 无 Cookie 请求返回 200；断言 `mode`、`running` 为 boolean、`nodeVersion` 形如 `v22.x`；正文不含 `password`/`token`/`secret`/`cipher`，也不含实际管理员口令 |
| 首次启动生成 data/INITIAL_PASSWORD.txt（0600），已有 data 时不覆盖 | 断言文件存在、权限 `0600`、内容含实际口令；同一 data 目录二次启动后文件内容逐字节不变，且旧口令仍可登录 |
| start.sh 版本检查：模拟低版本 Node 提示重新获取完整项目 | 注入 `v18.20.4` 断言判定不可启动，提示含实际版本、最低要求 22.5、`node:sqlite` 原因，并指向「预置运行时缺失或损坏，请重新解压/克隆完整项目」而非外部下载地址；另覆盖 `v22.4.0`/`v22.5.0`/`v23.0.0` 边界与非法字符串 |
| 预置运行时存在且可用，隔离 PATH 下仍能启动 | 检查四个平台二进制存在、`runtime/darwin-arm64/node -v` 为 `v22.24.0`、`node:sqlite` 可 require；`PATH=/usr/bin:/bin` 下仍能定位 |
| 隔离 PATH（无 node）时 start.sh 用预置运行时启动并 health 200 | `PATH=/usr/bin:/bin` 实际执行 `start.sh`，断言服务监听、`/api/health` 返回 200，日志含「使用预置运行时」而非报错 |
| SYNC_HOST 未设时默认 127.0.0.1；显式设置可改变监听地址 | 清空环境变量后构造 App，断言 `host === '127.0.0.1'`、`cookieSecure === false`（本机默认行为不变） |
| 存库的管理员口令（密文）不出现在任何 API 响应里 | 登录后遍历 `/api/state`、`/api/settings`、`/api/me`、`/api/health`，断言响应不含 `adminPassword` 字段名、口令密文与明文 |

### 7. 回传证据链（逐商品校验）

| 测试名 | 实际覆盖 |
| --- | --- |
| 商城详情不可用时进入待处理，不回传 | 详情接口抛错，断言不写发货 |
| 任一侧商品明细缺失时进入待处理，不回传 | 商城或 ERP 任一侧 `items` 为空，断言 `*_ITEMS_MISSING` |
| 聚水潭商品行身份对不上时进入待处理，不回传 | `outer_oi_id` 与 `sku_id` 均对不上，断言 `ITEM_EVIDENCE_MISMATCH` |
| 物流行属于其他订单时拦截，不串单 | 返回行的 `so_id` 与请求不符，断言 `LOGISTICS_ROW_ORDER_MISMATCH` |
| 物流分页未拉全时进入待处理，不回传 | `hasNext=true` 但翻页失败，断言 `LOGISTICS_PAGINATION_INCOMPLETE` |
| 商城状态不是待发货时不写发货接口 | 商城已发货/已完成/已关闭时断言不调用 `deliverOrder` |
| 商城发货网络不确定时进入待处理，下轮先读详情确认 | `deliverOrder` 抛可重试错误，断言状态为 `pending_action` 而非 `failed` |

### 8. 真实端 adapter（本地 HTTP 服务器捕获出站请求）

| 测试名 | 实际覆盖 |
| --- | --- |
| adapter 捕获：订单列表用 GET + JSON body + Content-Length | 本地服务器断言方法为 GET、`access_token` 在 query、body 为 JSON、`Content-Length` 为字节数 |
| adapter 捕获：token 错误码 10001 触发刷新重试 | 首次返回 10001，断言重新取 token 并重试一次，共 2 次 token 调用、2 次列表调用 |
| adapter 捕获：发货接口不自动重试（写操作） | 服务器直接断开连接，断言只调用 1 次且抛出 `retryable=true` |
| Node 18 兼容：无 context.source 时长整型仍在解析阶段保真 | 模拟无 reviver context 的环境，19 位整数仍为字符串；字符串内数字、小数、指数不被改动 |

### 9. 聚水潭令牌自动获取与续期

| 测试名 | 实际覆盖 |
| --- | --- |
| 聚水潭令牌状态：未配置 / 15 天内不可刷新 / 到期窗口 / 已过期 | 五种时间点分别断言 `missing` / `fresh` / `ok` / `expiring` / `expired` |
| adapter 捕获：getInitToken 端点、POST、grant_type、6 位 code 与签名（官方 docId=23） | 本地服务器断言 URL 为 `/openWeb/auth/getInitToken`、方法 POST、`grant_type=authorization_code`、`code` 为 6 位字母数字、`sign` 与官方 MD5 规则一致 |
| getInitToken 失败（签名不匹配）抛出带 code 的明确错误 | 平台返回 `code=100`，断言抛错且错误消息含平台 code，不返回伪令牌 |
| adapter 捕获：refreshToken 端点、参数与签名（官方 docId=23） | 断言 URL、POST、`grant_type=refresh_token`、`scope=all`、签名与官方规则一致 |
| 续期失败（平台拒绝）不回写本地令牌 | 平台返回 `code=100`，断言抛错且内存中的旧 token 未被污染 |
| 引擎在到期窗口自动续期并加密持久化新令牌 | 满 15 天后每轮自动续期，断言回调被调用、日志记 `AUTO_REFRESHED`、本轮继续同步 |
| 令牌过期后自动重新获取，不落 JST_TOKEN_EXPIRED 待处理 | 超过 30 天，断言引擎调 `getInitToken` 拿到新令牌、落库、本轮继续上传；待处理列表无 `JST_TOKEN_EXPIRED` |
| initToken 失败时给出可操作错误并中断本轮，不静默 | 平台拒绝，断言本轮 `failed`、未调用上传、待处理含 `JST_INIT_TOKEN_FAILED` 且 hint 提到 App Secret / IP 白名单 |
| 真实模式只填 App Key + App Secret 即可创建聚水潭客户端（无需手工填令牌） | `rebuildClients` 在无 token 时仍创建客户端，引擎首轮自动补齐令牌 |
| /api/settings 忽略传入的 token 字段，不覆盖程序已获取的令牌 | POST 带 `jstAccessToken` / `jstRefreshToken`，断言落库值不变、响应不回显 |
| 页面不再出现 Access Token / Refresh Token 字样 | 读取 `public/index.html` 与 `public/app.js`，断言不含这两个字样 |

### 10. 批量上限与时间预算

| 测试名 | 实际覆盖 |
| --- | --- |
| 单轮上传配额用尽时不推进游标，下轮继续处理余量 | 配额 3、共 8 单，断言首轮只传 3 单、游标为 0、记 `BATCH_TRUNCATED`；次轮补齐且不重复 |
| 待处理订单退避，不占用回传配额饿死新上传单 | 回传配额 1，多包裹老单进入退避后，新发货单得到回传机会 |
| 时间预算耗尽时主动停止拉单，不触发云函数硬超时 | 每单 20 秒、预算 45 秒，断言只处理部分订单、游标不动、本轮正常收尾 |

### 11. 凭证安全

| 测试名 | 实际覆盖 |
| --- | --- |
| 凭证加密存储且不回显明文 | 密文不含明文；解密还原一致 |
| 密钥不匹配时解密失败而非返回明文 | 用另一把密钥解密抛错，不返回任何明文 |

---

## 二、部署冒烟测试 `test/deploy-smoke.js`（17 例）

用内存版 CloudBase stub（含 `runTransaction` 串行锁）验证部署形态，不连接真实云环境。

| 测试名 | 实际覆盖 |
| --- | --- |
| 函数目录自包含：timer 与 web 均可 require，无越界依赖 | 两个函数目录各自 `require` 成功，不依赖 `../_shared` |
| 缺 SYNC_MASTER_KEY 时 cipherForCloud 抛明确错误 | 断言错误信息指明缺少环境变量 |
| 缺 SDK 凭证时 web 初始化抛明确错误（HTTP 云函数不自动注入） | 断言错误信息指明需配 `CLOUDBASE_APIKEY` |
| isDue：nextRunAt=0/null 视为到期；未到期跳过；到期执行 | 三种边界分别断言 |
| timer.main：默认暂停时跳过（真实同步默认关闭） | `running=false` 时返回 `skipped` |
| timer.main：启动后首轮执行并持久化 nextRunAt 到云数据库 | 断言首轮执行且 `nextRunAt` 被写入 |
| timer.main：未到期时跳过且不产生新运行记录 | 断言 `reason=not-due` 且运行记录数不变 |
| timer.main：售后链路写入 sync_after_sale_links（云端复用同一引擎） | 用云端 `CloudBaseStore` + 同一 `SyncEngine` 跑售后段，断言以 `after_sale_sn` 为文档 id 落库、`sync_status=uploaded`、有 `payload_hash`；重复运行不重复上传 |
| timer.main：云端售后扫描候选按窗口过滤且调用有上界 | 云端版 `listOrdersForAfterSaleScan` 断言窗口外老订单被排除、窗口内新订单在候选集、`limit` 生效 |
| timer.main：暂停后一律跳过（reason=paused） | 断言返回 `paused` |
| web：/api/health 无需登录，且不泄露业务数据 | 200 且响应体不含凭证、订单、配置 |
| 统一登录三条路径：匿名 / 未授权 / 授权 | 无头 → `NO_UID`；非白名单 uid → `UID_NOT_ALLOWED`；白名单 uid → 200 |
| web：配置白名单后，白名单内 uid 可访问 /api/state 与 /api/me | 断言两个端点均 200 |
| web：保存凭证后 /api/state 只回掩码，绝不回显明文 | 断言响应中只有 `***configured***`，不含明文 |
| web：未知接口 404；静态首页 200 | 断言 `/api/not-exist` 404、`/` 200 |
| web：sync-web 目录含 scf_bootstrap（可执行）与 package.json | 断言文件存在且 `scf_bootstrap` 有执行位 |
| timer：config.json 的定时触发器为每分钟 7 段 cron | 断言 `0 * * * * * *` |

---

## 三、手动验收（HTTP + Chromium）

| 步骤 | 命令/操作 | 期望 |
| --- | --- | --- |
| 启动 | `SYNC_ADMIN_PASSWORD=xxx PORT=9000 node server/index.js` | 监听 9000 |
| 健康检查 | `curl -s http://127.0.0.1:9000/api/health` | `{"ok":true,"mode":"mock","running":false}` |
| 未登录访问 | `curl -s http://127.0.0.1:9000/api/state` | 401 `{"error":"未登录","reason":"NEED_PASSWORD"}` |
| 错误口令 | `POST /api/auth/login {"password":"wrong"}` | 401 `{"error":"口令错误"}` |
| 正确登录 | `POST /api/auth/login {"password":"xxx"}` | 200，下发 httpOnly Cookie |
| 注入模拟单 | `POST /api/mock/seed {"count":3}` | 返回 3 个订单号 |
| 启动 + 执行 | `POST /api/control {"action":"start"}` 后 `{"action":"run"}` | `uploaded:3` |
| 模拟 ERP 发货 | `POST /api/mock/ship {"soId":"...","lId":"SF..."}` | `{"ok":true}` |
| 再次执行 | `POST /api/control {"action":"run"}` | `delivered:1`，订单转「已回传」 |
| UI 截图 | Chromium headless 后台操作 | 见 `docs/screenshots/` |

本轮实际结果：3 单上传成功、1 单回传成功（`MOCK...000` → `delivered`），
其余 2 单保持 `uploaded`（未模拟 ERP 发货）。截图清单：

| 文件 | 内容 |
| --- | --- |
| `00-login.png` | 登录页（蓝底白字 Logo） |
| `01-overview.png` | 总览（统计卡、链路状态、调度） |
| `02-connectivity.png` | 点「测连接」后的两端鉴权结果 |
| `03-settings.png` | 连接与配置（凭证、令牌状态、物流映射） |
| `04-orders.png` | 订单关联（已回传 / 已上传） |
| `05-runs.png` | 执行记录与逐条日志 |
| `06-pending.png` | 待人工处理 |
| `06-mobile.png` | 移动端总览（390×844） |

### 售后闭环手动验收（Kimi WebBridge 后台标签页）

按用户要求改用 Kimi WebBridge 在**独立后台标签组**操作，不切换、不占用前台窗口。
每一步都是真实点击/输入，不是直接改数据库。

| 步骤 | 操作 | 实际结果 |
 | --- | --- | --- |
 | 1 | 打开 `http://127.0.0.1:8791/`，填管理口令，点「进入控制台」 | 登录成功，进入总览 |
 | 2 | 「连接与配置」把 `jstShopId` 填 `100`，点「保存配置」 | toast「配置已保存」 |
 | 3 | 总览点「启动同步」，注入 2 张模拟订单，点「立即执行一次」 | 2 单 `uploaded` |
 | 4 | 在订单 1 上创建仅退款售后（39.00 元），再点「立即执行一次」 | `after_sale_links` 落 `uploaded`，`jst_as_id=50000001` |
 | 5 | 模拟 ERP 确认退款（`Confirmed`/`SUCCESS`），再执行一轮 | 落 `pending_write` + `MALL_AFTERSALE_NO_WRITE_API` |
 | 6 | 「订单关联 → 售后」子页 | 表格正确显示售后单号、订单号、仅退款、39.00、待审核、Confirmed/SUCCESS、需人工处理 |
 | 7 | 「待处理 → 售后」筛选 | 只显示该售后单，提示「聚水潭已确认退款，需人工在商城后台执行退款；本工具不会自动写商城」 |

| 文件 | 内容 |
| --- | --- |
| `ui-aftersale-tab.png` | 订单关联 → 售后子页（能力边界提示 + 售后表格） |
| `ui-pending-aftersale.png` | 待处理 → 售后筛选 |

步骤 2 不是可选项：首次验收时 `jstShopId` 默认为空，售后上传直接报
`缺少聚水潭店铺编号 shop_id`。顺此查出订单侧在同一情况下会把 `shop_id: null`
发出去（聚水潭必以 130 拒绝）。已修为两侧统一在引擎入口拦截，
并补回归用例「未配置聚水潭店铺编号时不发出报文，记 pending 而非失败重试」。

### 售后复审修复记录（两处阻断缺陷 + 一处确认项）

主管直接读源码发现、原测试未覆盖的问题。三处均已修复并各补测试，
其中缺陷 1 做了**反向验证**：把实现改回 `data.lists` 后，新增的 adapter 测试立即失败
（68/69），恢复后回到全绿，证明测试确实覆盖该缺陷而非自证。

| 编号 | 缺陷 | 成因 | 修复前 | 修复后 |
| --- | --- | --- | --- | --- |
| 1 | 售后查询读错响应字段 | `src/jushuitan.js` 读 `data.lists`，官方为 `data.datas`；`src/mock.js` 也写成 `lists`，mock 与实现一起错，形成自证 | 真实环境 `refunds` 恒为空数组、游标永不推进、售后回写静默失效且不报错 | 以 `datas` 为准，兼容读 `lists`；mock 改为官方结构；新增 adapter 级测试（本地 HTTP 服务器返回官方 schema） |
| 1b | `ts` 类型误判（复核时一并发现） | 官方 schema 声明 `ts` 为 **string**（rowversion），代码用 `Number()` 转换 | 遇 `0x` 前缀或纯十六进制得 `NaN`，游标同样永不推进 | 新增 `parseRowversion()` 支持三种形态；不可解析时不推进游标并记 `AFTERSALE_TS_UNPARSABLE` |
| 2 | 售后扫描无上界导致饥饿 | 对最多 500 个已跟踪订单逐个调商城售后详情，占用主链路预算，尾部订单永远扫不到 | 单轮最坏 500 次商城 API 调用；45 秒预算下大部分超时中断 | 候选集收窄到「近 24 小时有变化」+ 按新到旧排序 + 独立配额 `afterSaleScanOrders=50`；截断时记 `AFTERSALE_SCAN_TRUNCATED` |
| 3 | 整单退款判定不看数量 | `allRefunding` 只判断「每行是否出现在 marks 中」，忽略 `goods_num` | 一行买 3 件只退 1 件会被判整单退款，订单被错误取消 | 按 `order_detail_id` 聚合各售后单 `goods_num`，与行数量比较；部分数量只标记该行 `refund_status`，不取消订单 |

**缺陷 1 的复核证据**：直接调用聚水潭官方文档接口
`POST https://api.jushuitan.com/openWeb/doc/api/getApiDetail`，
`body {"data":38}` → `respJsonSchema.data.properties = [page_size, page_index, data_count, page_count, has_next, datas]`；
`body {"data":41}`（`/open/aftersale/upload`）→ `data.properties = [datas]`。
即 `uploadAfterSale` 原本读 `datas` **是正确的**，只有 `queryRefunds` 错。
同一响应里 `ts` 的 schema 为 `{"type":"string","description":"数据库行版本号"}`，
据此补出 1b。

**缺陷 2 未采用回调方案的理由**：商城 `type=35` 售后变更回调需要在商城侧配置公网可达的
接收 URL，本轮不具备该条件；CloudBase HTTP 函数的网关鉴权与回调签名校验也需另行联调。
在无回调前提下，「24 小时窗口 + 新到旧 + 独立小配额」已消除饥饿：新上传订单始终排在候选集
头部，最坏情况被截断的是最旧的一批，下一轮继续。

### 本地部署验收（干净解压 + 实际执行 start.sh）

按「同事拿到包能否一次跑起来」的标准验收，全程不占用前台窗口（`SYNC_OPEN_BROWSER=0` 禁用自动打开浏览器）。

| 步骤 | 操作 | 实际结果 |
| --- | --- | --- |
| 1 | 打包，排除 `data/`、`.git/`、`docs/screenshots/` | `unzip -l` 确认三者条目数均为 0 |
| 2 | 解压到 `/tmp/local-run`，检查顶层结构 | 顶层直接是项目根（`start.sh`、`server/`、`src/`），无嵌套目录 |
| 3 | `SYNC_OPEN_BROWSER=0 PORT=8795 bash start.sh` | 自检通过 → 服务启动 → 打印随机口令与文件路径 |
| 4 | `curl -i /api/health`（无 Cookie） | `200`，返回 `mode/running/nodeVersion/dataDirWritable/uptimeSeconds`，无敏感字样 |
| 5 | `curl /api/state`（无 Cookie） | `401` |
| 6 | `stat INITIAL_PASSWORD.txt` | `-rw-------`（即 0600） |
| 7 | 用文件里的口令 `POST /api/auth/login` | `200`，`Set-Cookie` 含 `HttpOnly; SameSite=Strict`，**不含 Secure**（本机默认） |
| 8 | 带 Cookie 访问 `/api/state`、`/` | 分别 `200`、`200` |
| 9 | Ctrl+C 停止后二次启动 | **不再打印「首次启动」**，口令文件内容逐字节不变，旧口令仍可登录（`200`） |
| 10 | `SYNC_COOKIE_SECURE=true` 启动 | 日志出现「Cookie 已带 Secure，只能通过 HTTPS 下发；本机 HTTP 访问会登录不上」；登录响应 `Set-Cookie` 末尾为 `; Secure` |

第 9 步是本轮修出的真实缺陷：原实现随机口令只存在内存，**重启即换新口令**，
用户记下口令后重启服务就登录不上。现改为首次生成后用 `data/.master.key`
加密存库（`settings.adminPassword`），重启复用；解密失败则回退到重新生成。
同时补测试「存库的管理员口令（密文）不出现在任何 API 响应里」锁死泄露边界。

**未覆盖**：Windows `start.bat` 未在真实 Windows 环境执行（本机为 macOS），
其逻辑与 `start.sh` 对等但缺少实机验证；macOS 双击 `start.sh` 的「右键 → 打开」
路径也未实测（本次用终端执行）。

### 预置运行时 + 令牌自动获取验收（2026-12-15）

本轮解决两个「同事拿到包跑不起来 / 跑起来还要填令牌」的实际阻塞。

**一、预置 Node 运行时（不再依赖系统 PATH）**

根因：一休双击 `.command` 时系统命中的是 `/usr/local/bin/node`（v20.13.1，低于 22.5），
而 `/opt/homebrew/bin/node` 是 v22.24.0，PATH 顺序导致同一台机器两种结果。

| 步骤 | 操作 | 实际结果 |
| --- | --- | --- |
| 1 | 从 nodejs.org 下载 v22.24.0 四平台包，解出二进制放入 `runtime/{darwin-arm64,darwin-x64,linux-x64,win-x64}/` | 四个二进制 87–125MB，`darwin-arm64/node -v` = `v22.24.0`，`node:sqlite` 可用 |
| 2 | `git lfs install --local && git lfs track "runtime/**"`，提交 `.gitattributes` | `git lfs ls-files` 列出 4 个文件，`git show :runtime/darwin-arm64/node` 为 LFS 指针（`version https://git-lfs.github.com/spec/v1`）而非二进制 |
| 3 | 改造 `start.sh` / `start.bat`（`.command` 只转发到 `start.sh`） | `uname` 判断平台 → 优先 `runtime/<platform>/node`；缺失才回退系统 Node 并打印「未找到预置运行时，使用系统 Node vX.Y.Z」 |
| 4 | 隔离 PATH 实测：`PATH=/usr/bin:/bin SYNC_OPEN_BROWSER=0 bash start.sh` | 自检通过 → 服务启动 → `/api/health` 200，日志确认使用预置运行时 |
| 5 | preflight 报错文案 | 改为「预置的 Node 运行时缺失或损坏，请重新解压部署包或重新克隆完整项目」，保留 `node:sqlite` 技术说明作为兜底 |

**二、聚水潭令牌全自动（用户只填 App Key / App Secret / shop_id）**

官方 docId=23 明确：`getInitToken` 的 `code` 是调用方**随机创建的六位字符串（自定义值）**，
不需要用户去聚水潭后台取，也不需要浏览器授权跳转。

| 步骤 | 操作 | 实际结果 |
| --- | --- | --- |
| 1 | `src/jushuitan.js` 新增 `initToken()` | POST `/openWeb/auth/getInitToken`，`grant_type=authorization_code`，`code` 由 `crypto.randomBytes` 生成 6 位字母数字，签名复用 `signParams` |
| 2 | `src/engine.js` 每轮开头 `ensureFreshToken` | 无令牌或已过期 → 自动 `initToken` 并加密落库；满 15 天 → `refreshToken`；不再产生 `JST_TOKEN_EXPIRED` 待处理 |
| 3 | `server/index.js` `rebuildClients` | 只要 `appKey + appSecret` 即可创建客户端，token 可为空 |
| 4 | `/api/settings` | 不再接受 `jstAccessToken` / `jstRefreshToken`；旧库已加密保存的令牌继续使用 |
| 5 | 前端 | 删除两个 token 输入框；状态框改为「连接状态」，文案「已连接，令牌有效，剩余约 N 天」「正在自动获取令牌…」 |
| 6 | 获取失败 | 落 `JST_INIT_TOKEN_FAILED` 待处理，hint 指向 App Secret 与 IP 白名单，不静默 |

**三、模拟面板确认（无需改代码）**

8787 端口此前跑的是旧进程，页面没有 `mockPanel`。主管重启服务后，用 Kimi WebBridge
后台标签页实测：`mockPanel` 的 `hidden=false`、`display=block`、`visible=true`，
文案「模拟操作 / 仅在模拟模式显示，不发起任何真实请求」。
截图：`docs/screenshots/mock-panel-visible.png`。

**四、干净解压 + 隔离 PATH 实测（部署包 `20261215-v2`）**

| 步骤 | 操作 | 实际结果 |
| --- | --- | --- |
| 1 | 打包，排除 `data/`、`.git/`、`docs/screenshots/` | ZIP 146MB，`unzip -l` 确认三者条目数均为 0 |
| 2 | 解压到 `/tmp/pkg-v2-test`，检查顶层结构 | 顶层直接是项目根（`start.sh`、`server/`、`src/`、`runtime/`），无嵌套目录 |
| 3 | 检查 ZIP 内二进制是真实文件而非 LFS 指针 | `file runtime/darwin-arm64/node` = Mach-O 64-bit executable arm64；头部字节 `cffa edfe`（Mach-O 魔数），非 `version https://git-lfs` |
| 4 | 干净副本跑 `node test/run.js` + `node test/deploy-smoke.js` | 87/87、17/17 |
| 5 | `PATH=/usr/bin:/bin SYNC_OPEN_BROWSER=0 PORT=8797 bash start.sh`（PATH 中确认无 node） | 日志「使用预置 Node 运行时：runtime/darwin-arm64/node」「自检通过：Node v22.24.0」→ 服务启动 |
| 6 | `curl /api/health`（无 Cookie） | `200`，`mode=mock`、`running=false`、`nodeVersion=v22.24.0`、`dataDirWritable=true`，无凭证字段 |
| 7 | 用 `data/INITIAL_PASSWORD.txt` 里的口令 `POST /api/auth/login` | `200`，`Set-Cookie` 含 `HttpOnly; SameSite=Strict`，不含 `Secure`（本机默认） |
| 8 | 带 Cookie 访问 `/api/state`、`/` | 分别 `200`、`200` |
| 9 | 无 Cookie 访问 `/api/state` | `401` |

**未覆盖**

- Windows `start.bat` + `runtime/win-x64/node.exe` 未在真实 Windows 实机执行（本机为 macOS），
  只验证了二进制存在、`start.bat` 逻辑与 `start.sh` 对等。
- GitHub LFS 推送后的克隆拉取见下方「LFS 推送验证」（推送完成后补记）。
  若同事 clone 后 `runtime/` 是几百字节的指针文件，执行 `git lfs pull` 即可。

## 四、UI 设计来源

界面按 `wshoto-product-prototype-design` 随包的微盛企微管家标品源码还原，不是自创视觉：

| 元素 | 标品依据 | 实际取值 |
| --- | --- | --- |
| 顶栏 | `AHeader.vue` | 高 64px、底色 `#2b60dd`、Logo 区 236×64、Logo 图 162×20 |
| 顶部导航 | `AHeader.vue` 的 `.el-menu-item` | 高 36px、左右内边距 24px、字号 16px；选中 `#eaeffc` 底 + `#2b60dd` 字 |
| 内容区 | `global.scss` 的 `.wp-main` | 上 32px、左右 40px |
| 页头标题 | `WsPageGuide` | 24px / 38px / 600 |
| 表格 | `WsTable` | 表头 `#f4f7fa`、`#555`、上下 10px 左右 24px；单元格上下 16px 左右 24px、`#222` |
| 按钮 | `WsButton` | 高 32px、圆角 4px、主按钮 `#2b60dd` |
| 表单 | `WsFilterItem` | 高 32px、圆角 4px、边框 `#e8e9ed` |
| 状态标签 | `ElTag` 形态 | 高 24px、圆角 4px、字号 12px |
| 设计令牌 | `variables.scss` / `global.scss` | 主色 `#2b60dd`、文字 `#222/#555/#999`、底色 `#EDF2F9`、线 `#E8E9ED`、成功 `#3DBE74`、警告 `#FF9B4E`、错误 `#E84A5F`、模块间距 24px、内边距 16px |

品牌 Logo 直接使用随包的 `assets/brand/wshoto-white.png`（已复制到 `public/`）。
全局盒模型重置 `*{box-sizing:border-box;padding:0;margin:0}` 取自标品 `reset.scss`。

---

## 五、尚未验证项（需真实环境）

| 项 | 原因 | 验证方式 |
| --- | --- | --- |
| WorkBuddy 应用实际发布链接 | 发布入口需前台键鼠输入或用户粘贴提示词 | 按 `docs/publish-prompt.md` 操作后回传链接 |
| CloudBase 定时触发器在本账号的可用性 | 文档说明配置方式，但账号配额未实测 | 发布后进入「云服务 → 云函数」确认 |
| 聚水潭 IP 白名单与云端出网 | CloudBase 函数出网 IP 不固定 | 实单联调前在聚水潭后台确认白名单策略 |
| 聚水潭生产接口实单写入 | 本轮严格只用模拟数据，不碰真实订单 | 用 1–2 单小额订单在生产环境验证 |
| 企微管家生产接口实单写入 | 同上 | 同上 |
| 聚水潭售后接口实单写入（`/open/aftersale/upload`） | 本轮严格只用模拟数据 | 用 1 单小额售后在生产环境验证，先确认 `outer_oi_id` 与组合装规则 |
| `start_ts` 真实游标行为与 `ts` 实际格式 | 官方 schema 声明 `ts` 为 string（rowversion），本地用十进制自增整数模拟 | 实单环境记录 `ts` 原始值（十进制 / `0x` 前缀 / 纯十六进制），确认 `parseRowversion` 覆盖该形态；观察翻页是否按 `ts` 排序 |
| 售后扫描 24 小时窗口是否够用 | 窗口是保守取舍，未用真实售后产生时间分布校准 | 实单运行一周后统计「售后单创建时间 − 订单上传时间」的分布，若超过 24 小时占比明显则调大窗口 |
| 商城后台人工售后处理 | 商城无售后写入接口，只能人工 | 按「待处理 → 售后」提示在商城后台操作后，观察状态是否对齐 |
| 换货 / 补发订单的物流查询 | 官方明确补发换货发货后无物流推送，需走订单查询接口 | 实单验证换货单发货后能否通过订单查询拿到物流 |
| `trade_after_sale` webhook | 需在聚水潭后台订阅，本轮改用轮询 | 如需秒级时效，订阅后另行接入 |
