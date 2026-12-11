# 候选审核与发布
所有自动发现只进入 data/candidates.json。核对原始证据、产品、地区、实际事件日期、出处与原文位置；第三方转录明确标注。AI 分类不是发布依据。拒绝记录保留用于去重。

确认后在 data/events.json 新增稳定唯一 eventId，保留 id、n、c、type、color、s、next、date（YYYY.MM.DD）、desc、e、ref、url。需要时同步更新 data/products.json 当前快照。历史事件独立存储，禁止随快照变化改写。纠错须记录原因与来源。候选状态人工标记为已审核或拒绝。

提交 main 可能自动部署，桌面 Agent 必须遵守 AGENTS.md 的发布授权约束。国内监管、商业供应与国际临床登记分别核验。
