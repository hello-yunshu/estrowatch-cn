// Worker 入口：只做两件事——导出默认 fetch 处理器，并导出 Durable Object 类。
// 拆成独立文件的原因：broadcaster.mjs 依赖 cloudflare:workers，Node 无法解析该协议；
// 若把它 re-export 进 worker.mjs，连纯逻辑单测都会被一起拖垮。生产配置的 main 指向本文件。
export { default } from './worker.mjs';
export { WishBroadcaster } from './broadcaster.mjs';
