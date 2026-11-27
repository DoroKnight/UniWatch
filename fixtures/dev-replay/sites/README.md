# 开发集的真实站点样本

开发集包含 3 所高校、8 个公开入口和 61 条 HTTP 路由，覆盖校级主站、学院、教务、招生及校园管理部门。

| 公开入口 | 回放栏目 | 模板证据 | 路由数 |
| --- | --- | --- | ---: |
| [上海交通大学](https://www.sjtu.edu.cn/) | [通知公告](https://www.sjtu.edu.cn/tg/index.html) | 主站的 `list-date` 列表和 `ivs_date` 日期节点 | 6 |
| [上海交通大学教务处](https://jwc.sjtu.edu.cn/) | [通知通告](https://jwc.sjtu.edu.cn/xwtg/tztg.htm) | VSB 样式和 `vsb_content` 正文节点 | 6 |
| [复旦大学计算与智能创新学院](https://cs.fudan.edu.cn/) | [重要通知](https://cs.fudan.edu.cn/24257/list.htm)、[新闻速递](https://cs.fudan.edu.cn/24256/list.htm) | WebPlus 标签和 Sudy 脚本 | 7 |
| [复旦大学教务处](https://jwc.fudan.edu.cn/main.htm) | [工作动态](https://jwc.fudan.edu.cn/9397/list.htm) | WebPlus 标签和 Sudy 脚本 | 5 |
| [上海交通大学校园管理办公室](https://xygl.sjtu.edu.cn/tzgg.htm) | [通知公告](https://xygl.sjtu.edu.cn/tzgg.htm) | VSB 公开栏目以列表页为入口 | 7 |
| [复旦大学研究生招生网](https://gsao.fudan.edu.cn/) | [硕士招生动态](https://gsao.fudan.edu.cn/15157/list.htm) | WebPlus 标签和 Sudy 脚本 | 9 |
| [西南石油大学计算机与软件学院](https://www.swpu.edu.cn/scs/index.jsp) | [学院通知](https://www.swpu.edu.cn/scs/index/tzgg.htm)、[学生工作通知](https://www.swpu.edu.cn/scs/xsgz/tzgg.htm) | VSB，同主机的 `/scs/` 学院路径 | 14 |
| [西南石油大学教务处](https://www.swpu.edu.cn/dean/) | [通知公告](https://www.swpu.edu.cn/dean/tzgg.htm) | VSB，同主机的 `/dean/` 部门路径 | 7 |

快照采集于 2026 年 11 月 22 日。各站的 `truth.json` 记录当地 11 月 20 日至 22 日内，在所列栏目的观察结果、发布日期证据、附件链接和已知覆盖缺口。在已核对的条目中有两条窗口内公告。西南石油大学计算机与软件学院录制了 10 篇详情，列表缺日期，详情的更新时间单独保存。复旦大学研究生招生网录制了 6 篇详情。超期置顶与详情补查确认为窗口内的用例由合成站提供。

录制使用匿名请求，涉及的主机当时均对 `robots.txt` 返回 HTTP 404。原网页版权归来源站点。各站的 `bodies/` 由 Git 忽略，恢复开发集需要通过已有授权取得录制响应并保留原始字节。公开分发前需核实来源站点的分发条件。

运行 `pnpm verify:dev-set` 可检查至少 8 个公开入口，并通过本机 HTTP 核对路由状态和正文字节。
