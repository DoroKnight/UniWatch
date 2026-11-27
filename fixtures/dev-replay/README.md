# 网页录制与离线回放

本目录存放回放资料。录制、回放和验收命令的实现位于 [`scripts/replay/`](../../scripts/replay)。

## 回放合成站

```sh
pnpm replay fixtures/dev-replay/synthetic/manifest.json --port 4100
pnpm replay fixtures/dev-replay/synthetic/manifest.json --port 4100 --variant updated
```

服务监听 `127.0.0.1`，按路径与查询串重放快照。找不到路由时返回 404。合成站包括 60 毫秒慢响应、HTTP 504，以及让客户端按自己的预算超时的挂起响应。第二条命令会在相同原文路径返回更新后的截止日。

从 `/cs/` 开始测试时，[合成真值](synthetic/truth.json) 包含两条窗口内公告。奖学金公告同时出现在学院通知和合作公告，应按原文 URL 只计一次。暑期学校公告需要翻页后从详情补查发布日期。超期置顶和只给活动、截止日期的讲座应排除。首页链接到同一主机下的 `/engineering/`，该学院在本订阅范围之外。

## 录制真实站点

为每站人工选定入口、栏目、分页与详情 URL。先检查站点自动访问规则、匿名可达性和样本分发条件，并核实模板家族。入口和其他待录制页面应使用同一 origin 的规范 HTTPS 链接。附件留原链。

录制计划包含以下字段。

| 字段 | 内容 |
| --- | --- |
| `siteId` | 站点 ID，使用小写英文、数字和连字符 |
| `school` | 高校名称 |
| `timezone` | 站点 IANA 时区，如 `Asia/Shanghai` |
| `templateFamily` | 人工确认的 CMS 或页面模板家族 |
| `robotsReviewed` | 人工检查站点规则的日期，格式为 YYYY-MM-DD |
| `entryUrl` | 入口 HTTPS URL |
| `pages` | 其余明确列出的 HTTPS 页面 URL |

```sh
pnpm record <capture-plan.json>
pnpm replay fixtures/dev-replay/sites/<site-id>/manifest.json
```

录制器向手工核准的 URL 串行发匿名 GET，间隔至少 500 毫秒。每页 15 秒、2 MiB 上限，保留正文及回放所需响应头。遇到重定向时由维护者核实规范 URL。录制结果写入新的站点目录，清单保留官方 URL，回放只使用本机路由。

录制后以清单的采集锚点与站点时区填写 `truth.json`。按当日和前两日记录每条消息的标题、原始 URL、发布日期证据、原始附件入口、纳入或排除原因。保留日期不明和超期的反例，已知缺失栏目另行记录。

## 验收本地开发集

每个站点目录包含 `manifest.json`、本地 `bodies/` 和人工填写的 `truth.json`。真值格式可参考[合成站真值](synthetic/truth.json)。`kind: "public"` 表示录制来源为公开页面。`siteId`、`anchorUtc`、`siteTimezone` 对应清单中的站点 ID、录制 UTC 时刻和站点时区。窗口包含录制当日及前两日。纳入窗口的条目需填写 `publishedAt`（YYYY-MM-DD）和 `publishedEvidence`。

Git 忽略真实样本的 `bodies/`。有权使用完整录制件的维护者可以按原站点 ID 在本地恢复目录，保留响应正文原始字节。

```sh
pnpm verify:sites
pnpm verify:dev-set
```

`verify:sites` 核对至少两校、四个不同入口和两种模板家族。`verify:dev-set` 先运行夹具测试，并要求至少八个不同入口。两条命令均校验真值的三日窗口，再用本机 HTTP 逐站核对路由状态码、正文字节和请求次数。缺少清单引用的录制正文会使核验失败。完整站点清单见[开发集说明](sites/README.md)。
