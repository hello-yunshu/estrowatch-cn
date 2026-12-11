# 部署与维护

## 首次导入
将 ZIP 内所有文件（含 `.github`、`.gitignore`）放在仓库根目录。默认分支 main。先 push，检查 CI；首次导入不会自动发布 Pages，除非已经设置 PAGES_ENABLED=true。

1. Settings → Pages → Source: GitHub Actions。
2. Settings → Secrets and variables → Actions → Variables，设置 `PAGES_ENABLED=true`；可选 `SITE_URL` 为实际 HTTPS 网站地址。
3. Actions → Publish Pages → Run workflow（main）。之后 main 的 CI 或 Watch 成功完成可触发发布；发布重新检出 main 并验证，不使用 PR 产物。监测机器人提交不依赖普通 push 触发。
4. Watch sources 每日北京时间约 09:23 或手动运行；需允许其 contents:write。分支保护拒绝写入时报告失败，不绕过保护。CI 与 Pages 构建均只读，只有部署 job 有 Pages 和身份令牌写权限。

## 本地
```sh
python -m pip install -r requirements.txt
python -m unittest discover -s tests
python engine/build.py
python engine/check_js.py
```
需要 Python 3.12（CI）及 Node.js（JS 检查）。打开 dist/index.html；dist 不提交。设置 SITE_URL 后生成 RSS。依赖固定为本次环境版本，干净环境安装尚待验证。

## 信息监测
`python engine/watch.py` 会联网。巨潮全文检索返回的候选（包括普通标题）、ClinicalTrials.gov 中国地点查询、三个已知页面变化均只进入候选；不自动发布。国内 NMPA/CDE/CTR 直接接入尚未完成。按来源保存日期窗口并逐段回填；单日超分页上限仍需人工补查，桌面 Agent 应主动补查。失败保留旧事实。候选审核见 REVIEW.md；公开仓库候选可见，不存私人资料。

## AI
默认 GitHub Actions 不传入任何 LLM 配置，因此零调用。本地显式配置 LLM_ENABLED=true、LLM_API_KEY、LLM_BASE_URL（HTTPS API 基址）、LLM_MODEL 可启用分类。每日2次、每周8次、每批4条、候选字符6500、输出700 tokens；请求前本地保存预算，不自动重试。跨机器及异常中断预算不是硬保证，启用前应在供应商设置金额硬限额。不要提交密钥。AI 不发布事实。

## 尚未验收
真实 GitHub Actions、Pages、外部接口、浏览器视觉均待验收。全站计数后端已实现但未部署；专业视图已生成独立 URL。详见 STATUS.md、AUDIT.md。

## 可选全站计数
在 counter/ 中复制 wrangler.example.toml 为 wrangler.toml，使用已授权的 Cloudflare 账号创建 D1 数据库并填入真实 ID，核实当前免费额度和限流配置。使用 Wrangler 执行 schema.sql（先本地再远端），部署 worker.mjs。将实际 HTTPS `/wishes` 地址填入 GitHub Actions 变量 COUNTER_URL。ALLOWED_ORIGIN 为网站 origin（不含项目路径）。未配置时保持本机计数。限流不能彻底阻止机器人；未确认批次在同一标签页刷新后可恢复；关闭标签页仍可能丢失。不要提交账户密钥。AI 仅允许单机显式 LLM_ENABLED=true，Actions 禁用。
