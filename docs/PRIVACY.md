# 隐私说明（Privacy）

UniWatch 是一个**本地优先（Local-First）**的信息追踪与摘要框架，本身不提供任何中心化托管服务，也不包含任何遥测或后台数据上报逻辑。

## 1. 数据存放位置

- **本地持久化**：订阅配置、增量抓取状态、页面缓存与生成后的摘要均保存在调用方指定的本地 SQLite 数据库（WAL 模式）中（CLI 默认路径为 `.local/uniwatch.sqlite`）。
- **模型配置**：CLI 仅在本地读取环境变量或根目录 `.env`（已被 `.gitignore` 忽略）；作为 SDK 嵌入宿主应用时，模型调用与凭据管理完全由宿主自行控制，UniWatch 不持久化任何模型 API Key。
- **校园会话**：UniWatch 核心本身不保存或提取用户校园账号密码；受限来源会话通过宿主注入的 `AuthSessionResolver` 按请求按需提供。

## 2. 联网去向

在正常运行过程中，UniWatch 仅会向以下两类目标发起网络请求：

1. **用户主动订阅的高校官方网站**：在站内边界、并发限速与授权域名白名单约束下抓取公开或经用户本地会话授权的页面；当列表条目直指外域详情页时，仅执行最多 1 跳只读核实。
2. **用户自己配置的模型服务端点**：用于生成简报与结构化摘要。仅发送当轮核实所需的正文/结构化材料与用户偏好文本。

除此之外，框架不向任何第三方统计、分析或开发者服务器发送数据。

## 3. 受限内容与外部云模型保护

- **缓存分区隔离**：HTTP 页面缓存键与超长正文分段事实卡缓存（`fact_card_cache`）均按 `public` 与 `authenticated` 分区存储，防止受限页面内容混入公开缓存。
- **本地模型与云端模型区分**：框架自动识别 `localhost`、`127.0.0.1`、`::1` 等本机回环端点；使用本机模型时可直接生成摘要。
- **外发前知情同意门禁**：当待摘要内容包含 `authenticated` 受限正文且目标模型为外部云端服务时，框架默认以 `consent_required` 阻断发送（发起 `0` 次模型请求），直至宿主应用通过 `grantExternalLlmConsent` 明确记录用户授权。
- **动态渲染隔离**：宿主接入渲染器时，公开动态页面的浏览器渲染强制使用一次性非持久分区，与用户校园登录会话完全物理隔离。

## 4. 微信公众号授权与防泄露边界

- **极窄路径与方法白名单**：`createWeChatAuthSessionResolver`（及 `@uni-watch/core/electron` 中的 `createElectronWeChatAuthBridge`）仅对已订阅官网直指的 `https://mp.weixin.qq.com/s/...` 或 `https://mp.weixin.qq.com/s?__biz=...&mid=...&sn=...` 发起 `GET` 只读请求，显式阻断 `/cgi-bin/`、`/mp/profile_ext`、`wx.qq.com`、`pay.weixin.qq.com` 等个人消息、账号与支付域。
- **凭据零落盘与双端脱敏**：微信授权会话严格停留在宿主隔离分区（`persist:uniwatch-wx-*` / `uniwatch-wx-*`）中；核心引擎剥离请求端 `Cookie`/`Authorization`、响应端 `Set-Cookie`，并剔除 URL 中的 `pass_ticket`、`uin`、`key`、`chksm`、`poc_token`、`scene` 等会话与追踪参数；解析阶段线性剥离 `<script>`/`<style>` 与二维码、评论、点赞容器，仅提取标题、正文文本与发布时间。
- **单并发限流与 D4 外发门禁**：授权微信请求强制单并发、最小请求间隔及窗口配额限制；遇到风控验证页（`/mp/wappoc_appmsgcaptcha` 或内联“环境异常”页）立即中止并返回 `verification_required`；经授权会话获取的正文标记为 `authenticated`，发往外部云端模型前受 `consent_required` 门禁保护。
