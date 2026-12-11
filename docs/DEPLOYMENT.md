# 部署与维护

## 当前状态（已上线）

| 项 | 值 |
| --- | --- |
| 仓库 | https://github.com/hello-yunshu/estrowatch-cn （公开，默认分支 main） |
| 网站 | https://estrowatch.hey.run/ （GitHub Pages + 自定义域） |
| 专业视图 | https://estrowatch.hey.run/professional/ |
| RSS | https://estrowatch.hey.run/rss.xml |
| 计数写入 | `POST https://api.estrowatch.hey.run/wishes`（Cloudflare Worker `estrowatch-counter`） |
| 实时读取 | `GET https://api.estrowatch.hey.run/live`（WebSocket，Durable Object + Hibernation） |
| 兼容快照 | `GET https://count.estrowatch.hey.run/count.json`（15 秒边缘缓存，仅旧页面、Pages 快照任务与降级读取） |
| Pages 静态快照 | `https://estrowatch.hey.run/wish-snapshot.json`（构建生成，仅用于下一轮发布判断与部署核验） |
| 数据库 | Cloudflare D1 `estrowatch-counter`（id 见本地 `counter/wrangler.toml`，该文件不进仓库） |
| Pages 变量 | `PAGES_ENABLED=true`、`SITE_URL=https://estrowatch.hey.run/`、`COUNTER_URL=…/wishes`、`COUNT_SNAPSHOT_URL=…/count.json`、`COUNT_WS_URL=wss://api.estrowatch.hey.run/live` |
| 监测 | `Watch sources` 每日北京时间 09:23 运行，只提交 `data/` 下的候选与状态 |

站点根目录可直接下载 `status.json`、`products.csv`、`products.json`、`events.json`、`number-flow.js`（自托管、MIT）。

## 发布流程

1. push 到 main → `CI` 运行测试、构建与 JS 语法检查。
2. 若 `PAGES_ENABLED=true`，`Publish Pages` 在 CI 或 Watch 成功后自动重建并部署（只读检出 main，不使用 PR 产物）。
3. 需要立即发布：Actions → Publish Pages → Run workflow。正常 push、CI/Watch 与手动发布即使计数未变也会执行完整测试、构建和部署，并顺带刷新快照。
4. 定时任务为 UTC 每小时第 17 分（GitHub 可能延迟，不保证整点或严格一小时新鲜）。仅 schedule 先读取已发布的同源 `wish-snapshot.json` 和一次 Worker `count.json`：计数相同且 `sourceSha` 与 main 一致时成功跳过，不安装依赖、不跑全量测试、不部署；计数增加、首次有效生成或站点代码落后时才继续。旧快照无法验证时不会用空值覆盖；首次明确 404 且 Worker 也失败时，正常代码/资料发布仍可保持无计数种子，但定时任务会跳过。Worker 读取失败时保留旧快照。
5. 公开 GET 对网络故障、429 和 5xx 最多额外尝试一次，404、4xx、无效 JSON/结构不重试。若已发布旧快照仍无法验证，decide 才按需查询最近一次**成功 Publish Pages 运行**的未过期 `wish-snapshot-input` artifact（默认保留 1 天），下载并校验其中的 `wish-snapshot.json` 后作为 last-known-good 输入；不会下载整站 artifact，也不使用 Actions cache 或 git 历史。找不到有效备用时，schedule 安全跳过；正常代码/资料发布为避免覆盖未知旧快照会失败并要求人工检查，而不是静默删除计数。artifact 恢复值不冒充当前线上 `sourceSha`，因此不会误判代码落后。
6. 所有发布共用 `estrowatch-pages` concurrency group，`cancel-in-progress: false` 串行排队；`decide` 输出本次 main SHA，build 检出同一 SHA，避免决策后新提交造成快照与代码错配。定时跳过不会取消正在排队的正常发布。
7. 改动了 `counter/` 下任一 `.mjs`（入口是 `index.mjs`）：在 `counter/` 目录执行 `npx wrangler@4 deploy`（与网站发布相互独立）。

`dist/` 是生成物，不提交；页面由 `site/index.template.html` + `data/*.json` 构建，`engine/finalize_html.py` 负责 CSP 哈希与 canonical/OG。`engine/wish_snapshot.py` 只在 Actions 中显式读取公开 GET；本地 `build.py` 默认离线，只有设置 `WISH_SNAPSHOT_FILE` 才注入快照，文件缺失按首次无快照处理。

## 本地

```sh
python -m pip install -r requirements.txt
python -m unittest discover -s tests
node --test counter/test_worker.mjs
SITE_URL=https://estrowatch.hey.run/ \
COUNTER_URL=https://api.estrowatch.hey.run/wishes \
COUNT_SNAPSHOT_URL=https://count.estrowatch.hey.run/count.json \
COUNT_WS_URL=wss://api.estrowatch.hey.run/live \
python engine/build.py
python engine/check_js.py

# 可选：用已核验的快照文件构建（不会在 build.py 内隐式联网）
WISH_SNAPSHOT_FILE=/path/to/wish-snapshot.json WISH_SOURCE_SHA=<commit> python engine/build.py
```

打开 `dist/index.html` 预览。CI 用 Python 3.12，本地 3.13 亦通过；JS 检查需要 Node.js。
构建会强制校验 `const PREVIEW = false;` 且不含预览缩放控件，预览态 HTML 不会被发布。

同时会产出 `dist/haptic.html`（源文件 `site/haptic-test.html`）：**实体手机触觉自检页**，随前端一起发布到
`https://estrowatch.hey.run/haptic.html`。它不联网、不引用计数服务、`noindex`，CSP 为
`default-src 'none'; connect-src 'none'; img-src 'none'`，构建时若发现 `fetch`/`WebSocket`/`XHR`/`sendBeacon`
或任何外链脚本会直接失败。用法：在实体 iPhone 的 Safari 里打开，按页面提示做轻点、连点、长按、滑出；
右下角「复制日志」可把环境读数与事件日志贴回工单。`?haptic=native` / `?haptic=button` 可强制切换两条路径做对照。

## 信息监测

`python engine/watch.py` 会联网，写入 `data/candidates.json`、`data/state.json`、`data/status.json`。候选一律不自动发布。

| 来源 | 状态 | 说明 |
| --- | --- | --- |
| 巨潮资讯全文检索 | 可用（本机与 Actions 均验证） | 企业公告，含受理/获批/合作；已按公告日期剔除窗口外结果 |
| ClinicalTrials.gov | 可用 | 中国地点、雌二醇干预的国际登记 |
| 上海阳光医药采购网通知公告 | 仅国内网络 | Actions（海外 IP）返回 403；本机运行可扫描挂网/采购资格公告 |
| 国家药监局公告通告 | 受验证页拦截（412） | `blocked` + `needs_manual`，需浏览器人工核验，脚本不绕过 |
| 药审中心受理品种目录 | 受验证页拦截（202） | 同上 |
| 药物临床试验登记与信息公示平台 | 受验证页拦截（202） | 国内 CTR 直连暂不可用，先用第三方镜像页 |

过滤规则（可审计）：

- 窗口外公告不静默丢弃，写入 `candidates.json` 的 `state: rejected` 并带 `reason`（如「公告日期不在检索窗口」）。
- 泛词（如「伊尔」）必须与药品语境词共现才算命中，否则记 `reason`「仅命中泛词，缺少药品语境」。
- 拒绝记录上限 400 条，保留最近的一批用于去重与回溯。
- 官方站点被验证页拦截时只记录 `blocked` 并提示人工核验，不尝试绕过。

日期窗口按来源保存游标逐段回填，部分成功会缩小窗口；单日超出分页上限仍需人工补查。失败保留旧事实。

## 人工补查（每月一次即可）

1. 浏览器打开国家药监局“公告通告”、药审中心“受理品种目录”、药物临床试验登记与信息公示平台，检索 `雌二醇`、`雌激素`、`Evorel`、`Lenzetto`。
2. 有新事实时只改 `data/products.json`（当前快照），并在 `data/events.json` 追加独立事件（`eventId` 唯一，旧事件不改写）。
3. 区分证据强度：批准/受理、行业报道、可预约/上架、实际医院供货是不同事实，不要合成一句话。
4. 在国内网络下跑一次 `python engine/watch.py`，可补上上海挂网公告。

## 全站计数（Cloudflare Workers + D1，免费额度内）

- 写入：`POST /wishes`，body `{"id":"v2.<UTC小时>.<UUIDv4>","amount":1..100}`；同一 id 重复提交返回同一结果（幂等），同 id 不同 amount 返回 409，过期 id 返回 410。
- 读取（正式页面）：`GET /live` 升级为 WebSocket，连接后立即收到 `{"type":"count","count":…,"updatedAt":…}`，之后每次 D1 提交成功都会广播同一结构（最多每秒一次，尾批由 DO Alarm 补发）。WS 只读，不接受任何上行消息。
- 读取（兼容/降级）：`GET /count.json` 返回 `{"count":…,"updatedAt":…}`，15 秒边缘缓存，命中缓存只省 D1 读取——**Worker 请求与读取限流额度已经付出**，所以所有公开读取路径都先过 `RL_GET`；`GET /wishes` 仅作维护查询，`no-store`。
- Pages 展示快照：`wish-snapshot.json` 为 `{"version":1,"count":…,"observedAt":"…Z","sourceSha":"…"}`。`observedAt` 是 Actions 本次成功读取的时间，不是最后许愿时间；`sourceSha` 用于判断已发布页面是否落后 main。构建同时把同一值注入普通页、专业页和 `status.json`，浏览器不额外请求这个 JSON。定时检查默认每天约 24 次 Worker GET（正常发布另计），即使命中边缘缓存也计入 Worker 请求；读取已发布 Pages JSON 不消耗该 Worker 额度。
- 原子性：D1 单语句 `INSERT … SELECT … WHERE 未存在 AND 当日预算足够 ON CONFLICT DO NOTHING`，触发器累加总数与当日账本，重复请求不重复累计。
- 防滥用：每 IP 每分钟 10 次写入（`RL_POST`）、30 次读取（`RL_GET`）、20 次建连（`RL_CONNECT`）；每日上限 `DAILY_WISHES=100000`、`DAILY_BATCHES=5000`，超额返回 429 与 `Retry-After`。限流按 IP 分桶、区域性近似，不能当作全站原子硬预算。
- 实时软上限：`MAX_LIVE=1000`，超出后新连接返回 503 + `Retry-After`，前端自动降级；`LIVE_ENABLED=false` 可单独关闭实时读取，不影响 D1 写入。
- 每日 00:10 UTC 清理 7 天前的批次与旧版 `wishes` 明细（`cron`）：单轮最多 5×1000 行分批删除，能跟上每天最多 5000 批的新增；只删过期明细，不减少 `total`，也不破坏仍在窗口内的幂等记录。
- `LIVE_ENABLED=false` 时写入路径完全跳过 DO RPC 与 Alarm（省额度），`/live` 直接 503 + `Retry-After: 60`；每 5 分钟的 `cron` 仍会走一次 DO，让它关闭残留连接、清掉待发 Alarm，并把缓存标记为需要重新对齐。重新开启后第一个连接强制回源 D1。
- 允许来源：`https://estrowatch.hey.run`、`https://hello-yunshu.github.io`（只到 origin）。

日常操作（在 `counter/` 目录）：

```sh
npx wrangler@4 d1 execute estrowatch-counter --remote --command "SELECT count FROM total"
npx wrangler@4 d1 execute estrowatch-counter --remote --command "SELECT day,wishes,batches FROM daily_budget ORDER BY day DESC LIMIT 5"
npx wrangler@4 deploy                 # 改完 counter/*.mjs / 变量后重新部署（入口是 index.mjs；首次会创建 WishBroadcaster 的 SQLite 类）
npx wrangler@4 tail                   # 临时看日志（默认不采集日志，见下）
```

清零（不可逆，先确认真实总数已备份）：

```sh
npx wrangler@4 d1 execute estrowatch-counter --remote --command "DELETE FROM batches; DELETE FROM wishes; UPDATE total SET count=0; DELETE FROM daily_budget"
```

迁移开关：`LEGACY_IDS=true` 期间同时接受旧版裸 UUID 批次 id（按服务端当前小时记录），用于旧缓存页面过渡。新页面已全部发送 `v2.<小时>.<UUID>`；建议 2026-12-14 之后改为 `false` 再部署，避免旧缓存页面写入被拒。

已存在的 Cloudflare 侧注入：域名经 Cloudflare 代理，区域开启了 Web Analytics，Cloudflare 会在 HTML 里注入 `cloudflareinsights.com/beacon.min.js`。当前 CSP 只允许本站脚本与内联哈希，因此注入片段被拦截、第三方请求不会发生（控制台会有两条 CSP 提示）。如需彻底消除提示，在 Cloudflare 控制台 Web Analytics 中移除该站点或关闭自动注入；不建议为此放宽 `script-src`。

回滚：`npx wrangler@4 deployments`（Cloudflare 控制台「Deployments」可一键回滚上一版本）；网站回滚在 GitHub 上 revert 后重跑 Publish Pages。

限流无法彻底阻止机器人；未确认的点击在关闭标签页后可能丢失。`wrangler.toml` 已在 .gitignore，不要提交账户密钥。

## 实时广播（Durable Object）

- 只有一个全局实例 `WishBroadcaster`（`idFromName('global')`），SQLite-backed，用 `new_sqlite_classes` 迁移创建，tag `v1`。
- 它不存计数真值，只缓存最近一次已知值、广播节流状态和待播标记；冷启动、休眠恢复或重新部署后，第一个连接会强制回读一次 D1。
- 入口类必须 `extends DurableObject`（来自 `cloudflare:workers`）并调用 `super(ctx, env)`：Worker 侧用 `stub.publish()` / `stub.snapshot()` 直接做 RPC，不继承基类时这类调用在真实运行时不可靠（本地 mock 测不出来）。核心逻辑放在 `broadcast-core.mjs`，Node 单测直接测它；入口类与 RPC 用真实 workerd 验证。
- 一处 `UPDATE` 完成「单调合并 + 待播重算」：`count=MAX(已知, 新值)`、`emitted` 记录「最后已广播值」。`align()` 等 D1 返回后必须重新读状态再用单语句合并，绝不会拿旧快照写回；若发现已知值 ≠ 已广播值，立即补播——否则后续 `publish()` 会以「同值」跳过，客户端永远停在旧值。
- WebSocket 用 Hibernation API（`ctx.acceptWebSocket` / `getWebSockets` / `webSocketMessage` / `webSocketClose` / `webSocketError`），空闲连接不占常驻内存，也没有常驻定时器；补发用一次性 Alarm。
- `/live` 只放在 Worker 里做 Origin / 方法 / Upgrade / 限流校验，再带 `x-ew-live` 内部门闩转发给 DO；DO 没有公网路由，普通客户端无法直接调用广播。
- `/count.json` 保留为旧页面兼容与降级接口，已移除 R2 依赖（不再需要开通 R2，也没有 `SNAPSHOT` 绑定）。

### 部署顺序

1. 先部署 Worker（`counter/` 下 `npx wrangler@4 deploy`），确认 `GET /count.json`、`GET /wishes` 与 `wss://api.estrowatch.hey.run/live` 可用——后台始终先向后兼容，旧页面不会察觉。
2. 再推送前端（含 `COUNT_WS_URL` 变量）触发 Pages 发布，新页面才开始走 WebSocket。
3. 确认线上正常后，旧 `/count.json` 逻辑已不在关键路径，无需额外清理。

回滚：Worker 用 Cloudflare 控制台「Deployments」回滚上一版本（DO 类会保留，但旧 Worker 不再调用它，不影响计数）；前端 revert 后重跑 Publish Pages。

## 隐私

- Worker 不写 Cookie、不做指纹、不落盘 IP：IP 仅作为 60 秒限流键存在于 Cloudflare 内存中。
- `[observability] enabled = false`，关闭 Workers Logs/请求日志采集。
- 前端所有请求 `credentials: 'omit'`、`referrerPolicy: 'no-referrer'`，页面 `<meta name="referrer" content="no-referrer">`。
- 本地只写 `ew-*` 前缀键（主题、关注、未确认队列、`ew-wish-authority-v1` 最近已知公开计数、`ew-wish-authority-clear-v1` 五分钟清除同步标记），页脚提供「清除本地记录」。清除后当前页面在重新打开前不再写回权威缓存，其他标签页不会用排队中的旧值立即恢复；Pages 内置公开快照仍可作为最近已知值显示，它不是个人记录。
- 实时广播只发公开汇总值 `{type,count,updatedAt}`，不含批次 ID、IP、访客标识；DO 不记录消息正文，客户端也不发送任何上行消息。
- WebSocket 与 HTTP 一样不做身份识别：Origin 校验只防跨站页面，不是身份认证；限流按 IP 近似，不能宣称彻底阻断恶意访问。

## AI（默认关闭）

Actions 不传任何 LLM 配置，因此零调用。本机需要时：

```sh
export LLM_ENABLED=true LLM_API_KEY=... LLM_BASE_URL=https://api.deepseek.com/v1 LLM_MODEL=deepseek-chat
```

预算为每日 2 次、每周 8 次、每批 4 条、输出 700 tokens，请求前先记账，失败不自动重试。建议在供应商侧设置金额硬限额。AI 只做候选分类，不发布事实。

## 让 Agent 更新项目

对 WorkBuddy / Codex 说：

> 更新 EstroWatch：先 fetch 并检查工作树，按 AGENTS.md 的默认维护协议核验最新公开资料，只改 data/，跑测试与构建，报告新增事实与证据链接，不要部署。

确认无误后再让它“推送并发布”——push 到 main 即会触发 Pages。
