# 部署与维护

## 当前状态（已上线）

| 项 | 值 |
| --- | --- |
| 仓库 | https://github.com/hello-yunshu/estrowatch-cn （公开，默认分支 main） |
| 网站 | https://estrowatch.hey.run/ （GitHub Pages + 自定义域） |
| 专业视图 | https://estrowatch.hey.run/professional/ |
| RSS | https://estrowatch.hey.run/rss.xml |
| 计数写入 | `POST https://api.estrowatch.hey.run/wishes`（Cloudflare Worker `estrowatch-counter`） |
| 计数快照 | `GET https://count.estrowatch.hey.run/count.json`（15 秒边缘缓存） |
| 数据库 | Cloudflare D1 `estrowatch-counter`（id 见本地 `counter/wrangler.toml`，该文件不进仓库） |
| Pages 变量 | `PAGES_ENABLED=true`、`SITE_URL=https://estrowatch.hey.run/`、`COUNTER_URL=…/wishes`、`COUNT_SNAPSHOT_URL=…/count.json` |
| 监测 | `Watch sources` 每日北京时间 09:23 运行，只提交 `data/` 下的候选与状态 |

站点根目录可直接下载 `status.json`、`products.csv`、`products.json`、`events.json`、`number-flow.js`（自托管、MIT）。

## 发布流程

1. push 到 main → `CI` 运行测试、构建与 JS 语法检查。
2. 若 `PAGES_ENABLED=true`，`Publish Pages` 在 CI 或 Watch 成功后自动重建并部署（只读检出 main，不使用 PR 产物）。
3. 需要立即发布：Actions → Publish Pages → Run workflow。
4. 改动了 `counter/worker.mjs`：在 `counter/` 目录执行 `npx wrangler@4 deploy`（与网站发布相互独立）。

`dist/` 是生成物，不提交；页面由 `site/index.template.html` + `data/*.json` 构建，`engine/finalize_html.py` 负责 CSP 哈希与 canonical/OG。

## 本地

```sh
python -m pip install -r requirements.txt
python -m unittest discover -s tests
node --test counter/test_worker.mjs
SITE_URL=https://estrowatch.hey.run/ \
COUNTER_URL=https://api.estrowatch.hey.run/wishes \
COUNT_SNAPSHOT_URL=https://count.estrowatch.hey.run/count.json \
python engine/build.py
python engine/check_js.py
```

打开 `dist/index.html` 预览。CI 用 Python 3.12，本地 3.13 亦通过；JS 检查需要 Node.js。
构建会强制校验 `const PREVIEW = false;` 且不含预览缩放控件，预览态 HTML 不会被发布。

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
- 读取：`GET /count.json` 返回 `{"count":…,"updatedAt":…}`，15 秒缓存；`GET /wishes` 仅作维护查询，`no-store`。
- 原子性：D1 单语句 `INSERT … SELECT … WHERE 未存在 AND 当日预算足够 ON CONFLICT DO NOTHING`，触发器累加总数与当日账本，重复请求不重复累计。
- 防滥用：每 IP 每分钟 10 次写入、30 次读取（Rate Limiting 绑定）；每日上限 `DAILY_WISHES=100000`、`DAILY_BATCHES=5000`，超额返回 429 与 `Retry-After`。
- 每日 00:10 UTC 清理 7 天前的批次记录（`cron`），总数不受影响。
- 允许来源：`https://estrowatch.hey.run`、`https://hello-yunshu.github.io`（只到 origin）。

日常操作（在 `counter/` 目录）：

```sh
npx wrangler@4 d1 execute estrowatch-counter --remote --command "SELECT count FROM total"
npx wrangler@4 d1 execute estrowatch-counter --remote --command "SELECT day,wishes,batches FROM daily_budget ORDER BY day DESC LIMIT 5"
npx wrangler@4 deploy                 # 改完 worker.mjs / 变量后重新部署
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

## R2 快照（未开通）

`count.json` 目前由 Worker 直接读 D1 并缓存 15 秒，功能完整。若要把读取压力进一步移出 D1，可开通 R2 后启用 `SNAPSHOT` 绑定：

1. Cloudflare 控制台 → R2 → 开通（免费额度：10 GB 存储、每月 100 万次 A 类操作；不产生费用，但可能需要账户已有支付方式）。
2. 建桶 `estrowatch-count`，在 `wrangler.toml` 增加 `[[r2_buckets]] binding="SNAPSHOT" bucket_name="estrowatch-count"`。
3. 重新部署，Worker 会以 R2 优先、D1 兜底的方式发布快照（保留单调不回退与 15 秒合并）。

当前 API 直接调用会返回 `{"code":10042,"message":"Please enable R2 through the Cloudflare Dashboard."}`，属账号级开关，需要站点所有者在控制台点确认。

## 隐私

- Worker 不写 Cookie、不做指纹、不落盘 IP：IP 仅作为 60 秒限流键存在于 Cloudflare 内存中。
- `[observability] enabled = false`，关闭 Workers Logs/请求日志采集。
- 前端所有请求 `credentials: 'omit'`、`referrerPolicy: 'no-referrer'`，页面 `<meta name="referrer" content="no-referrer">`。
- 本地只写 `ew-*` 前缀键（主题、关注、未确认队列），页脚提供「清除本地记录」。
- 计数快照只含累计数与更新时间，不含任何用户标识。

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
