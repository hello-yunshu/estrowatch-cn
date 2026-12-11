# 实现说明

## 结构

| 路径 | 作用 |
| --- | --- |
| `site/index.template.html` | 定稿页面模板（单文件 HTML，含数据占位符与全部前端逻辑） |
| `site/haptic-test.html` | 独立触觉自检页源文件（不联网、不引用计数服务，构建为 `dist/haptic.html`） |
| `engine/build.py` | 注入 `data/*.json`、写入 canonical/OG、生成专业视图与 RSS/CSV，复制自托管依赖 |
| `engine/finalize_html.py` | 发布门禁：拒绝预览态、按实际内联脚本计算 CSP sha256、注入 canonical/OG；另为自检页生成离线 CSP 并拒绝任何网络调用痕迹 |
| `engine/watch.py` | 公开来源发现，只写候选与状态，不发布事实 |
| `counter/index.mjs` | Worker 入口：导出默认 `fetch` 处理器与 Durable Object 类（拆开是为了让核心逻辑能在 Node 下单测） |
| `counter/worker.mjs` | 计数 Worker（`POST /wishes`、`GET /live` WebSocket、兼容 `GET /count.json`、cron 补偿与清理） |
| `counter/broadcast-core.mjs` | 广播核心状态机（不依赖 `cloudflare:workers`）：原子合并、补播、节流、尾批 Alarm、首帧 |
| `counter/broadcaster.mjs` | 生产入口类 `WishBroadcaster extends DurableObject`：只做 RPC 与 WebSocket 事件接线 |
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
- 时钟基准统一为 `Date.now()`：批次的 `batchSince` 与可重试期限都用墙钟；`performance.now()`
  只用于动画、节流与交互保护这类单调计时（此前两者混用，导致运行期「30 分钟超时」永远为假）。
- 可重试期限由服务端小时桶决定：批次 ID 是 `v2.<UTC小时>.<UUIDv4>`，服务端接受 `hour ∈ [nowHour-3, nowHour+1]`，
  所以可重试到 `(hour+4)` 那个小时结束；刷新恢复时窗口外的在途批次直接丢弃，**绝不换新 ID 重提**（可能已经成功，会双增）。
- ACK 丢失（超时/断网/429）用**原 ID** 重放，靠服务端幂等确认「到底写了没写」；400/403/409/410/413/422 属终止错误，
  立即丢弃该批次并复位重试计数。`Retry-After` 支持秒与 HTTP 日期两种写法。
- 读取调度与写入解耦：单一可取消定时器，触发时再校验截止时间；6.2 秒最短间隔，失败指数退避（上限 5 分钟），10 分钟无操作即停。

## 触觉与长按手势

- **两条触感路径，都属渐进增强**：iOS 走透明的原生 `<input type="checkbox" switch>` 覆盖层，由系统在真实触摸时给出触感（不经过 JS，也不调 `navigator.vibrate`）；其他平台用 `navigator.vibrate`。两者互斥，原生路径生效时绝不再调标准振动接口，避免双重反馈；`prefers-reduced-motion` 下两条路径都静音。
- **覆盖层的硬约束**（任一条被破坏，系统触感与命中会一起消失）：与可见按钮是**兄弟节点**、不嵌套任何交互控件；`position:absolute`，尺寸与位置取自按钮的**布局盒**（`offsetLeft/offsetTop/offsetWidth/offsetHeight`，不用动画后的 `getBoundingClientRect()`），`z-index:2`，只用 `opacity:0` 隐藏；禁止 `appearance:none`、`display:none`、`visibility:hidden`、`pointer-events:none`，禁止在 JS 里复位 `checked` 或销毁重建 input，禁止 `label.click()` 伪造点击。覆盖层接管指针后可见按钮拿不到 `:active`，用 `.is-pressed` 类镜像按下态。
- **能力检测而非 UA 版本号**：临时挂载一个 `input[switch]` 量 `offsetWidth/offsetHeight`，≥30×18 才认定会渲染成开关（普通 checkbox 约 13 px，原生 switch 约 51×31）；再结合平台与触点数（iPadOS 13+ 的桌面 UA 走 `Macintosh + touch` 分支）。`?haptic=native|button` 只供自测与自动化强制，任何情况下都能回退到普通按钮。
- **单一手势状态机**：`gesture={id,at,closedAt,counted,cancelled}` + `GESTURE_DOCK_MS=1500`。iOS 真实顺序是 `pointerdown → pointerup → change → click`，只有 `pointerdown` 结算计数；`change`/`click` 在最近一次手势沉降窗口内一律吞掉，所以「释放时再多加一次」和「取消后迟到的 `change`」都不会发生。滑出、`pointercancel`、`touchcancel`、`lostpointercapture`、窗口失焦、页面进入后台、DOM 重建都会 `stopWishHold()`；**已发生的有效计数不撤销**。
- **节奏不变**：初始有效点击 + 400 ms 后首次重复 + 此后每 125 ms 一次；`activePointer` 与 `holdButton` 双重守卫保证一次手势只有一个连发定时器。
- **Android 触觉按「每次有效命中」调用**：普通点击 `navigator.vibrate(8)`，第 20 次满圈用 `navigator.vibrate(25)` **替代**该次的 8 ms；长按自动重复的每次有效命中同样各调一次（125 ms 节奏），跨满圈时那一次必须是 25 ms。此前按 `pointerId` 对整个手势去重，导致长按只震一次，现已移除。仅当**同一次手势**内首次调用被系统拒绝（返回 false 或抛错）时，于正常抬手补一次（`flushHaptic`）；取消时直接丢弃（`discardHaptic`），取消/滑出绝不补震。
- **iOS 长按连发是否逐次震动未经实机确认**：不在生产里写脚本循环、不伪造更重的满圈触感，只保留独立的 `haptic.html` 自检页做观测。


## 验证方式

- `python -m unittest discover -s tests`：30 项（窗口过滤、泛词拒绝、拒绝理由上限、日期解析、构建门禁，
  以及自检页的离线 CSP、外链拒绝、网络调用拒绝 5 项）。
- `node --test counter/test_worker.mjs`：34 项（Worker 写入/幂等/窗口/预算/限流/CORS/体积，加上广播核心的
  首帧回源、旧值不覆盖新值、align 并发不回退、align 发现新值补播、节流与尾批 Alarm、关闭实时、休眠唤醒、
  旧 `meta` 表补列）。
- 真实运行时（`wrangler dev --local`，workerd + D1 + Durable Object）：入口类导出、`stub.publish()` RPC、
  101 首帧、多客户端同一次广播、尾批 Alarm、断线重连、客户端上行关闭，共 7 项；另有实时链路 13 项、
  限额 3 项、预算 2 项、只读写入 3 项。
- 真实 Chromium 交互验证：实时生命周期 11 项、许愿状态机 10 项、版式不变量 12 项（320/390/768/1024/1440 × 明暗）、
  触觉与手势 19 项（Android Vibration API mock 6 项、iOS 原生覆盖层 8 项、覆盖层版式 5 项）、自检页 7 项。

## 实时读取

- 一次握手分为三段：**连接建立**（`onopen`）、**首帧同步**（第一条有效计数）、**稳定连接**（存活 ≥30 秒）。
  只有稳定后才清零重连预算并退出降级——否则「101 后立刻断开」的短连会反复重置退避，永远进不了降级。
- 首帧超时 8 秒：握手成功但没有计数同样按失败处理并重连，绝不把空连接当健康连接。
- `COUNT_WS_URL` 未配置时仍可用 `COUNT_SNAPSHOT_URL` 进入 180 秒 × 5 次的降级读取；降级 fetch 带
  `AbortController` 与世代校验，关闭/休眠后迟到的快照不会落到页面。
- 多标签页共享的是「最近一次收到的权威值」而不是可能滞后的 `confirmed`；新标签页用 `hello` 询问，
  只有持锁的 leader 回应。休眠或隐藏的标签页不因共享消息改数，也不在这里挂定时器。
- 页面隐藏/休眠时 `applySnapshot()` 直接合并权威值、不碰 DOM、不挂 `setTimeout`，回到前台再一次性重绘。
