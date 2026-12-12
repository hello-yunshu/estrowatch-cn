<div align="center">
  <img src="assets/logo.svg" width="76" alt="EstroWatch CN">
  <h1>EstroWatch CN</h1>
  <p><strong>中国雌激素动态追踪</strong></p>
  <p>关注新产品，记录每一步进展。</p>
  <p><a href="https://estrowatch.hey.run/">访问网站</a> · <a href="https://estrowatch.hey.run/professional/">专业视图</a> · <a href="https://estrowatch.hey.run/rss.xml">RSS</a> · <a href="docs/DEPLOYMENT.md">部署指南</a></p>
</div>

---

EstroWatch CN 是一个独立的公开信息追踪项目，关注雌激素产品在中国的研发、引进、审批与实际供应进展。

### 关注什么

- 雌二醇贴片、透皮喷雾剂及相关新剂型
- 新产品的临床试验、注册与商业化进展
- 已有产品的重要供应变化

### 如何运作

公开来源 → 定时发现 → 去重与证据核验 → 更新网站

以 GitHub Actions 每日检查公开资料，保留原始来源与历史记录。国家药监局、药审中心、临床试验登记平台有访问验证，这部分由人工核验后写入。AI 为可选的候选分类工具，默认关闭，不决定审批状态或上市时间。网站支持明暗主题自动切换、关注列表与 RSS。

### 技术与隐私

- 静态站由 GitHub Pages 构建发布（自定义域 `estrowatch.hey.run`），页面全部预渲染，无前端框架运行时。
- 全站许愿计数用 Cloudflare Worker + D1：单语句原子写入、批次幂等、每 IP 限流与每日预算。
- 实时更新用一条 WebSocket（Durable Object + Hibernation）：D1 提交成功后广播最新汇总值，最多每秒一次；连接空闲时休眠，10 分钟无操作自动断开。
- 首屏直接使用 Pages 内置的最近真实计数与同源本地权威缓存，不等待实时连接或动画脚本；实时值到达后再校准。Pages 每小时检查一次公开计数，仅在计数增加或站点代码落后时发布新快照，正常代码与资料更新不受影响。
- 数字滚动使用自托管 [NumberFlow](https://github.com/barvian/number-flow) 固定版本（MIT，见 `assets/vendor/number-flow.LICENSE.md`），不引用任何第三方 CDN。
- 页面无 Cookie、无统计脚本、无外部请求；`fetch` 一律 `credentials: omit` + `no-referrer`，Worker 不采集日志、不落盘 IP。实时连接只下发 `{type,count,updatedAt}`，不含任何访客标识（浏览器不允许给 WebSocket 加 `credentials`，所以这里只能说「握手不带 Cookie 以外的凭据」，本项目本身也不签发 Cookie）；CSP 只精确放行既有的 `api.` 与 `count.` 端点。
- 10 分钟无操作后停止自动读取与动画；重新交互或回到前台即恢复。
- 许愿按钮不画浏览器默认的蓝色焦点环，键盘 Tab 仍保留玫瑰色焦点提示；触点反馈是渐进增强：iPhone 上用一枚透明的原生开关覆盖层取系统触感，其他支持振动的设备上普通点击轻震 8 ms、第 20 次满圈 25 ms；长按连发不再逐次震动，只在达到长按阈值并正常松手时再轻震一次，取消或滑出不补震；`prefers-reduced-motion` 下完全不震。
- iOS 的触摸触感由系统控制，网页无法保证长按的按下/松手两次反馈，因此不做承诺、也不写脚本循环。想自己验证可以打开 [`/haptic.html`](https://estrowatch.hey.run/haptic.html)：这一页不联网、不读写计数服务、不参与索引，只把触摸事件与触觉路径如实列出来。

### 一起完善

欢迎通过 [Issues](https://github.com/hello-yunshu/estrowatch-cn/issues) 提交新线索或纠错，尽量附上原始链接与发布日期。

- [部署与配置](docs/DEPLOYMENT.md)
- [数据审核规则](docs/REVIEW.md)
- [当前覆盖与限制](docs/STATUS.md) · [Agent 维护契约](AGENTS.md)

> 本项目不提供用药建议，不销售药品。签约、临床登记、获批与实际上市是不同的事实，请以原始监管及企业披露为准。

<sub>由 [云云朮](https://x.com/yunyunyshu) 维护 · 独立、开放、持续记录</sub>

