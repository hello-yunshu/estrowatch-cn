# 部署与维护

## 当前状态（已上线）

| 项 | 值 |
| --- | --- |
| 仓库 | https://github.com/hello-yunshu/estrowatch-cn （公开，默认分支 main） |
| 网站 | https://hello-yunshu.github.io/estrowatch-cn/ |
| 专业视图 | https://hello-yunshu.github.io/estrowatch-cn/professional/ |
| RSS | https://hello-yunshu.github.io/estrowatch-cn/rss.xml |
| Pages | Source: GitHub Actions；已设置变量 `PAGES_ENABLED=true`、`SITE_URL` |
| 监测 | `Watch sources` 每日北京时间 09:23 运行，自动提交候选与状态 |
| 计数 | 已部署 Worker + D1，变量 `COUNTER_URL` 已指向 `https://estrowatch-counter.louisowen.workers.dev/wishes` |

站点根目录可直接下载 `status.json`、`products.csv`、`products.json`、`events.json`。

## 发布流程

1. push 到 main → `CI` 运行测试与构建。
2. 若 `PAGES_ENABLED=true`，`Publish Pages` 在 CI 或 Watch 成功后自动重新构建并部署（只读检出 main，不使用 PR 产物）。
3. 需要立即发布：Actions → Publish Pages → Run workflow。

`dist/` 是生成物，不提交；页面由 `site/index.template.html` + `data/*.json` 构建。

## 本地

```sh
python -m pip install -r requirements.txt
python -m unittest discover -s tests
SITE_URL=https://hello-yunshu.github.io/estrowatch-cn/ python engine/build.py
python engine/check_js.py
```

打开 `dist/index.html` 预览。CI 用 Python 3.12，本地 3.13 亦通过；JS 检查需要 Node.js。

## 信息监测

`python engine/watch.py` 会联网，写入 `data/candidates.json`、`data/state.json`、`data/status.json`。候选一律不自动发布。

| 来源 | 状态 | 说明 |
| --- | --- | --- |
| 巨潮资讯全文检索 | 可用（本机与 Actions 均验证） | 企业公告，含受理/获批/合作；可能返回窗口外历史公告，按原始 URL 去重 |
| ClinicalTrials.gov | 可用 | 中国地点、雌二醇干预的国际登记 |
| 上海阳光医药采购网通知公告 | 仅国内网络 | Actions（海外 IP）返回 403；本机运行可扫描挂网/采购资格公告 |
| 国家药监局公告通告 | 受验证页拦截（412） | 需浏览器人工查看，脚本不绕过 |
| 药审中心受理品种目录 | 受验证页拦截（202） | 同上 |
| 药物临床试验登记与信息公示平台 | 受验证页拦截（202） | 国内 CTR 直连暂不可用，先用第三方镜像页 |

拦截来自站点反爬策略，脚本只记录 `blocked` 并写入 `status.json`，不尝试绕过。日期窗口按来源保存游标逐段回填，部分成功会缩小窗口；单日超出分页上限仍需人工补查。失败保留旧事实。

## 人工补查（每月一次即可）

1. 浏览器打开国家药监局“公告通告”、药审中心“受理品种目录”、药物临床试验登记与信息公示平台，检索 `雌二醇`、`雌激素`、`Evorel`、`Lenzetto`。
2. 有新事实时只改 `data/products.json`（当前快照），并在 `data/events.json` 追加独立事件（`eventId` 唯一，旧事件不改写）。
3. 在国内网络下跑一次 `python engine/watch.py`，可补上上海挂网公告。

## 全站计数（已部署，Cloudflare Workers + D1，免费额度内）

- Worker：`estrowatch-counter` → `https://estrowatch-counter.louisowen.workers.dev/wishes`
- D1：`estrowatch-counter`（id 见本地 `counter/wrangler.toml`，该文件不进仓库）
- 允许来源：`https://hello-yunshu.github.io`（只到 origin，不含项目路径）

日常操作（在 `counter/` 目录，wrangler 用 `npx wrangler@4`）：

```sh
npx wrangler@4 d1 execute estrowatch-counter --remote --command "SELECT count FROM total"      # 查总数
npx wrangler@4 d1 execute estrowatch-counter --remote --command "DELETE FROM wishes; UPDATE total SET count=0"  # 清零
npx wrangler@4 deploy                                                                          # 改完 worker.mjs 后重新部署
```

换了自定义域名或站点地址后，需同时改 `wrangler.toml` 的 `ALLOWED_ORIGIN` 与仓库变量 `COUNTER_URL`，再重跑 Publish Pages。

限流无法彻底阻止机器人；未确认的点击在关闭标签页后可能丢失。`wrangler.toml` 已在 .gitignore，不要提交账户密钥。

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
