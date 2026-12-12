# 实现说明

## 结构

| 路径 | 作用 |
| --- | --- |
| `site/index.template.html` | 定稿页面模板（单文件 HTML，含数据占位符与全部前端逻辑） |
| `site/haptic-test.html` | 独立触觉自检页源文件（不联网、不引用计数服务，构建为 `dist/haptic.html`） |
| `engine/build.py` | 注入 `data/*.json` 与可选 Pages 计数快照、写入 canonical/OG、生成专业视图与 RSS/CSV，复制自托管依赖 |
| `engine/wish_snapshot.py` | 校验并原子写入计数快照，比较已发布值与 Worker GET，输出 schedule 发布决策；无 D1 凭据或写入接口 |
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

- 首屏顺序为 Pages 内置 `monitor.wishSnapshot` → 同源 `ew-wish-authority-v1` 中较大的有效权威值 → WS/HTTP/ACK。`displaySeed` 只是未实时确认的展示基线，`sessionAuthority/confirmed` 是本会话已确认的高水位；缓存只存服务端 count 与观测时间，不存未确认增量。页面不额外请求 `wish-snapshot.json`。
- 缓存写入先在标签页内排队，再使用现有 Web Locks 的独立 `ew-authority-v1` 排他锁，锁内重新读取并合并最新有效缓存；不支持锁时退化为同步读-合并-写。BroadcastChannel 与 `storage` 事件同步高水位。同值保留原 `observedAt`，不把旧数据重新标记为新观测。`ew-wish-authority-clear-v1` 是短时清除墓碑，阻止其他标签页排队中的旧值立刻恢复；它不存个人信息，也不阻止之后更高的真实值。
- `displayHold/confirmed/displaySeed`（展示/权威基线）+ `unsent`（本地未提交）+ 新发起 `inFlight` 的乐观量 → 展示值；**刷新恢复的 `inFlight` 不叠加**。普通迟到低值不能覆盖会话高水位；未确认的高 Pages/异常缓存与低值 ACK 冲突时，保持显示并通过一次 `GET /wishes`（`no-store`，60 秒退避）做显式权威纠正，不能仅凭可能过期的 ACK 永久压低。保留原 ID 重放与批次门闩，ACK 成功、明确拒绝或过期后收敛。
- ACK 先保留自己的乐观显示，不重复播放确认动画；只有 ACK/WS 中超出 ACK 前显示值的远端净增进入既有 `buffered/applySnapshot` 保护队列。最后一次点击后 800 ms、按住或彩蛋期间不应用，保护结束后合并并播放一次 NumberFlow；后续新增 `unsent` 仍即时 +1，不会被 hold 重复计算。
- NumberFlow 使用 `defer`，主内联脚本不等待它；首屏先用 `compactWish()` 文本，组件就绪后无动画接管。首个真实值不从伪造的 0 滚动，远端可见变化仍使用 450/400/280 ms 原参数。存储损坏、未知版本、未来时间或禁用时回退到 Pages 种子并静默降级；当前标签页清除后不再回写，其他标签页遵守清除墓碑但不重置其实时显示。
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
- **手势序列去重**：`gesture` 记录当前 pointer 的 `changePending/clickPending`。iOS 真实顺序是 `pointerdown → pointerup → change → click`，只有 `pointerdown` 结算计数；该序列自己的迟到 `change`/`click` 各消费一次，不会在释放时重复加数。取消后的迟到 `change` 不补数；新的 `pointerdown` 立即建立新序列，`click.detail===0` 的键盘/辅助技术激活始终独立计数，不用 1500 ms 全局窗口封锁后续操作。滑出、`pointercancel`、`touchcancel`、相关 `lostpointercapture`、窗口失焦、页面进入后台、DOM 重建都会停止两个定时器；次要指针的取消/抬起不会结束主手势，**已发生的有效计数不撤销**。
- **稳定命中边界**：原生路径直接取未缩放 input 的矩形；普通按钮用当前视觉中心与未动画的 `offsetWidth/offsetHeight` 还原布局矩形，避免 165 ms 按压缩放让静止在边缘的手指被误判滑出。窗口滚动、旋转与 ResizeObserver 继续更新覆盖层。
- **节奏不变**：初始有效点击 + 400 ms 后首次重复 + 此后每 125 ms 一次；`activePointer`、pointer id 与 `holdButton` 共同守卫一次手势只有一个连发定时器。
- **普通点击与长按分开处理**：普通点击调用 `navigator.vibrate(8)`，第 20 次满圈用 `navigator.vibrate(25)` **替代**该次的 8 ms。达到 400 ms 阈值后的首次重复及后续 125 ms 自动重复均传 `silentHaptic=true`，不再逐次震动，跨满圈也不震动；正常抬手时由 `holdReached` 识别长按并只调用一次 `navigator.vibrate(8)`。普通轻点仍只在同一次手势此前从未成功时保留一次抬手补偿；长按的固定抬手脉冲不与该补偿叠加。取消、滑出、后台、减弱动态效果时丢弃，取消/滑出绝不补震。
- **覆盖层生命周期**：统一 `teardownNativeSwitch()` 断开 ResizeObserver、清理 input 引用与 `nativeHaptic`；挂载失败不残留 native 状态。`prefers-reduced-motion` 变化时先取消手势再卸载/重挂。生产保留已由用户确认单击有效的「捕获到可见按钮」路径；不把自检页的无捕获/input 自身捕获实验直接替换上线。
- **iOS 触感不承诺、不继续实验**：2026-12-12 真机复测各组均无明显震动后，用户决定停止调整；不在生产里写脚本循环、不伪造按下/松手或满圈触感。独立 `haptic.html` 保留既有 A/B/C/C+ 事件记录，供以后排查，但它不调用 Vibration API，不能用来证明 Android 马达或 iOS 会有两次反馈。


## 验证方式

- `python -m unittest discover -s tests`：53 项（窗口过滤、泛词拒绝、日期解析、构建门禁、自检页 CSP，以及快照校验、
  发布决策、旧值保留、回退拒绝、首次 404、代码落后与普通/专业视图注入）。
- `node --test counter/test_worker.mjs tests/frontend_state.test.mjs`：Worker 34 项 + 前端状态机 41 项。
  前端用例直接执行模板中的真实内联脚本，覆盖 Pages 首屏种子、缓存优先/损坏/存储异常、恢复与新发起批次、
  ACK/暂存值竞态、终止失败、缓存清理、长按节奏、稳定边界、多指/取消、AT 去重、长按仅按下/抬手两次与普通点击 8/25 ms、
  WS 有限预算、HTTP 独立世代、隐藏/休眠预算、POST/HTTP 权威值广播、锁旧回调与挂载失败回退；不访问网络。
- 真实 Chromium 使用隔离 mock 验证首屏、WS 校准、刷新恢复、离线/重载/后退、HTTP 降级、本地缓存清理与
  390/1024 明暗布局。延迟 NumberFlow 3 秒并阻断 WS 的同条件本地对照中，旧版 5 次在 1.8 秒内均无可见计数，
  新版 5 次约 16–19 ms 显示种子；该数字只是本机自动化结果，不是生产性能承诺。真实后退未命中 BFCache，
  另以模拟 `pageshow.persisted` 验证恢复处理，不宣称已覆盖 Safari 实体 BFCache。
- 真实运行时（`wrangler dev --local`，workerd + D1 + Durable Object）：入口类导出、`stub.publish()` RPC、
  101 首帧、多客户端同一次广播、尾批 Alarm、断线重连、客户端上行关闭，共 7 项；另有实时链路 13 项、
  限额 3 项、预算 2 项、只读写入 3 项。
- 真实 Chromium 交互验证：实时生命周期 11 项、许愿状态机 10 项、版式不变量 12 项（320/390/768/1024/1440 × 明暗）、
  触觉与手势 19 项（Android Vibration API mock 6 项、iOS 原生覆盖层 8 项、覆盖层版式 5 项）、自检页 7 项。

## 实时读取

- 一次握手分为三段：**连接建立**（`onopen`）、**首帧同步**（第一条有效计数）、**稳定连接**（存活 ≥30 秒）。
  只有稳定后才清零重连预算并退出降级——否则「101 后立刻断开」的短连会反复重置退避，永远进不了降级。
- 首帧超时 8 秒：握手成功但没有计数同样按失败处理并重连，绝不把空连接当健康连接。
- 连续 WS 失败最多 6 次后退避进入 5 分钟冷却，不在持续故障时无限握手；冷却结束只清除阻塞标记，
  下一次真实活动、恢复在线或离开 10 分钟休眠后的首次交互才开启新阶段。稳定存活 ≥30 秒会重置预算。
- `COUNT_WS_URL` 未配置时仍可选主，并由 leader 进入 180 秒 × 每活跃故障阶段最多 5 次的降级读取；
  隐藏/显示和普通重连不重置该额度，只有稳定恢复、恢复在线或真正的新活动阶段才重置。HTTP 使用独立
  `degradeGeneration`，WS 世代变化不会中止进行中的快照；停止/休眠/离线会 abort，过期响应与旧
  `finally` 不得落地或重新调度。
- 多标签页共享的是「最近一次收到的权威值」而不是可能滞后的 `confirmed`；新标签页用 `hello` 询问，
  只有持锁的 leader 回应。WS、有效 HTTP 快照和任一标签页的 POST ACK 都通过同一机制同步；接收方不回声，
  也不触发触觉。Web Locks 异常时回退本标签页读取，旧请求的 `finally` 不会清掉新一代 leader 状态。
  休眠或隐藏的标签页不因共享消息改数，也不在这里挂定时器。
- 页面隐藏/休眠时 `applySnapshot()` 直接合并权威值、不碰 DOM、不挂 `setTimeout`，回到前台再一次性重绘。
