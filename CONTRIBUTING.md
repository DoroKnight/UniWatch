# 贡献指南

产品行为以[产品目标设计](docs/PRODUCT_DESIGN.md)为准，功能边界见[功能边界与非目标](docs/WHAT_WE_NOT_DO.md)。

开发环境、模块入口和测试命令见[开发文档](docs/DEVELOPMENT.md)。

## 两条独立扩展轴

向 UniWatch 贡献代码时，请注意区分以下两类互不耦合的扩展：

1. **宿主应用适配器（Host Adapter）**：将 `@uni-watch/core` 接入新的桌面端、Bot 或阅读器（例如 [`packages/dela-adapter`](packages/dela-adapter)），负责注入模型路由、授权会话、可选页面渲染器与界面通知映射。
2. **站点专用解析器（`SiteParserPlugin`）**：针对结构稳定的特定学校或栏目（例如 [`sjtuJwcParser`](packages/core/src/parse/examples/sjtu-jwc.ts)），按路径段注册无状态纯函数解析器，只消费框架传入的已抓取页面，不自行发起网络请求。

## 开发流程与规范

1. 实现前查找可复用的 GitHub 开源项目，核对许可证、运行时和打包开销、维护与已知问题、数据契约。工程决策记录链接、版本和选择理由。
2. 先为预期行为写可复现的失败用例，再实现。解析和采集变更优先加入离线样本，用真实录制和人工真值度量结果。
3. 提交 PR 时附实际运行的命令与结果。外部访问或依赖受阻时写明具体失败和未覆盖的检查。

本地工作报告、交接记录和模型评审文档统一存放在 `work-notes/`，该目录由 Git 忽略。面向贡献者维护的工程文档放在 `docs/`。

源码以 Apache-2.0 干净室重实现为准。第三方依赖需使用项目允许的宽松许可，按锁文件核对传递依赖。样本标明原始来源和可分发依据，真实与合成样本分别标记。

公开 PR 和 Issue 请使用可公开分发的合成样本及脱敏日志。真实网页的响应正文留在本地 `fixtures/dev-replay/sites/<site-id>/bodies/`，盲测工件留在 `work-notes/`。
