# 实现说明

## 结构

| 路径 | 作用 |
| --- | --- |
| `site/index.template.html` | 定稿页面模板（单文件 HTML，含数据占位符与全部前端逻辑） |
| `engine/build.py` | 注入 `data/*.json`、写入 canonical/OG、生成专业视图与 RSS/CSV，复制自托管依赖 |
| `engine/finalize_html.py` | 发布门禁：拒绝预览态、按实际内联脚本计算 CSP sha256、注入 canonical/OG |
| `engine/watch.py` | 公开来源发现，只写候选与状态，不发布事实 |
| `counter/worker.mjs` | 计数 Worker（`POST /wishes`、`GET /live` WebSocket、兼容 `GET /count.json`、cron 补偿与清理） |
| `counter/broadcaster.mjs` | 全局 `WishBroadcaster` Durable Object：只缓存汇总值与节流状态，负责实时广播与尾批 Alarm |
| `counter/migrations/0002_v2_batches.sql` | 增量迁移：批次表、日预算表、原子累加触发器 |
| `counter/test_worker.mjs` | 基于 `node:sqlite` 的真实 SQL 测试，不触网、不碰生产库 |
| `assets/vendor/number-flow.js` | 自托管 NumberFlow 0.5.12（MIT），esbuild 打包为 IIFE |

## 计数协议

1. 前端把点击累加进 `unsent`，6.2 秒静默或满 100 次合并成一个批次 `{id, amount}` 提交；`id = v2.<UTC整点小时>.<UUIDv4>`，同一批次重试时复用同一 id。
2. Worker 校验体积（≤1 KiB）、UTF-8 严格性、id 形态与时钟窗口（≤+1 小时、≤3 小时迟到），随后用一条 `INSERT … SELECT … WHERE NOT EXISTS(同 id) AND 当日预算足够 … ON CONFLICT(id) DO NOTHING` 完成判定，`batch()` 取 `meta.changes` 判断是否真正插入。
3. 触发器在同一事务内累加 `total` 与 `daily_budget`，因此重放不会重复累计；同 id 不同数量返回 409，窗口外返回 410，预算耗尽返回 429。
4. 响应返回最新累计数；前端用它结算 `confirmed`，把待确认部分归零。实时推送与兼容快照都只做追赶，不推进圆环、不触发彩蛋；推送先于 ACK 时暂存，等 ACK 结算后再应用，避免同一批次被重复相加。

## 前端状态机

- `confirmed`（服务端确认值）+ `unsent`（本地未提交）+ `inFlight`（在途批次）→ 展示值；`pendingCount()` 驱动虚线胶囊与无障碍提示。
- 手动优先：自动滚动进行中点击先用 `settleNumber()` 结算到最新值，再 +1；连续点击/长按、最后一次点击后 800 ms、满圈彩蛋期间只缓存快照，保护结束后一次合并渲染。
- 数字用 NumberFlow 渲染（`value` + `numberSuffix` 表达「万/亿/万亿」），外部 190 ms 胶囊动画与 165 ms 按钮回弹在独立 transform 容器上，互不干扰；NumberFlow 不可用时退回模板内的自包含数字列滚动。
- 读取调度与写入解耦：单一可取消定时器，触发时再校验截止时间；15 秒最短间隔，失败指数退避（上限 5 分钟），10 分钟无操作即停。

## 验证方式

- `python -m unittest discover -s tests`：25 项（窗口过滤、泛词拒绝、拒绝理由上限、日期解析、构建门禁等）。
- `node --test counter/test_worker.mjs`：14 项（迁移保留总数、首次写入、幂等重放、409/410/429/503、CORS/预检、方法/路径/体积/JSON 校验、快照单调、并发同 id）。
- jsdom DOM 验证：真实模板 + 真实 NumberFlow，覆盖点击、合并提交、ACK、满圈彩蛋、快照自动更新与隐私参数。
- 真实 Chromium 布局验证：10 档视口 × 明暗，检查溢出、裁切、插画与按钮间距、五档数字宽度。
