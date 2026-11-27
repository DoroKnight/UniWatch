# 安全策略（Security Policy）

## 漏洞报告

如果您发现了影响 **UniWatch** 安全性、隐私隔离或 SSRF/XSS 防护的问题：

1. **请勿在公开 Issue 或 Pull Request 中直接披露可利用细节、受影响目标地址或任何测试凭据**。
2. 请通过 GitHub 仓库的 **Private Vulnerability Reporting（Security Advisories）** 或直接联系仓库维护者私下提交复现路径与影响范围。
3. 报告时建议附上触发条件、涉及模块（`@uni-watch/core` / `@uni-watch/cli` / `@uni-watch/dela-adapter`）及建议的修复方向。

## 支持范围

当前公开发布阶段仅维护最新 `main` 分支及最新 `0.1.x` 预览版本。

## 已实现的安全边界

UniWatch 将网络安全、认证会话与动态渲染隔离作为核心框架职责，具体实现说明见 [架构设计](docs/ARCHITECTURE.md) 与 [隐私说明](docs/PRIVACY.md)：

- **SSRF 防护与站内边界**：默认仅允许 `http:` / `https:` 协议；逐跳解析 DNS 并固定连接 IP，默认拦截回环与私网/元数据网段；手动处理最多 5 跳重定向与单页 2 MiB 流式响应上限；列表直指外域时最多执行 1 跳只读核实，绝不从外域继续扩爬。
- **校园认证会话隔离**：通过 `AuthSessionResolver` 域名白名单按跳校验；公开站点以及重定向至非授权域名的请求绝不会触及校园认证会话；HTTP 缓存与事实卡缓存严格按 `authenticated` / `public` 分区隔离。
- **外部云端模型外发门禁**：当摘要窗口包含需要登录才能获取的受限正文，且选用外部云端模型时，框架在调用模型前默认通过 `consent_required` 阻断（`0` 次模型请求），仅在宿主获取用户明确知情同意或切换为本机回环模型后放行。
- **沙箱化页面渲染隔离**：[`@uni-watch/dela-adapter`](packages/dela-adapter) 中的 Electron 页面渲染器每次渲染均创建全新的非持久临时分区（`uniwatch-render-<uuid>`），绝不复用校园持久化会话分区，强制启用 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`，并在完成、超时或取消后强制销毁窗口与临时存储。
- **受约束的扩展契约**：`SiteParserPlugin` 为本地无状态纯函数，仅消费核心已抓取页面内容并经过注册表校验，不自行发起网络请求或读取凭据。
