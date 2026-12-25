# dsh-ws-recency

DSH 侧栏的会话管理插件：工作区按最近活跃排序、过期历史折叠、三色标记、全局置顶区，外加回收站/归档管理、按来源拆分的 token 统计、会话跨工作区移动、交接到新会话，以及跨会话内容搜索。单独安装即可生效，不依赖其它插件。

## 界面

截图来自插件自己的页面，使用示例数据，不是真实会话。

![搜索：结果按工作区 → 会话 → 轮次分组](https://raw.githubusercontent.com/chyxhtc/dsh-ws-recency/main/docs/search-keyword.png)

![只选日期：列出那天有交互的会话](https://raw.githubusercontent.com/chyxhtc/dsh-ws-recency/main/docs/search-day.png)

![回收站与归档：两个分区，每个工作区一块面板](https://raw.githubusercontent.com/chyxhtc/dsh-ws-recency/main/docs/trash.png)

## 功能

- **分组排序**：工作区按组内最新活动时间排序，只写宿主的 flex `order`，不改它的数据；还没有会话的新工作区按它自己的创建时间参加排序，不会沉到列表底部。
- **历史折叠**：超过设定天数（默认 3 天）的会话收进「展开历史 N」；选中、运行中、等待中、带跟进标记的会话不折叠。
- **三色标记**：运行中=蓝、完成未读=绿、手动「需要跟进」=琥珀，只手动取消。子代理还在运行时，父会话仍算运行中（蓝），直到最后一个子代理停下。
- **全局置顶区**：置顶会话集中到分组之上，可点进会话，状态色与图标和分组行一致。
- **回收站与归档**：删除把日志搬进 `.trash/ws-recency/`，可恢复、可彻底删除，子会话按整组处理；宿主的归档集合也在同一面板管理（取消归档 / 移入回收站 / 彻底删除 / 移出失效记录）。面板分「已删除 / 已归档」两段，每段再按工作区分组，每组是一块工作区面板。
- **Token 消耗统计**：输入框上方的「用量分析」胶囊；真实 usage + 按工具估算的分布，条形图分参数/结果两段，另有放大归因（内容块 × 之后被重读的次数）与明细两个 tab。会话树里有子代理/团队成员时，卡片下方另起一块：主会话一行、子代理合计一行（数量/步数/tokens/占比）、默认只列占整棵树 ≥1% 的子代理会话（最多 5 个），其余合并成「其余 N 个」一行，可展开看全部；点子代理行走它自己的统计（标题栏可返回）。尚未并入卡片和图表。
- **移动到工作区**：重写会话 `cwd` 并回放日志，失败回滚；只移动会话记录，不搬文件。
- **交接到新会话**：每轮动作行的「交接」把要点整理成文档，确认后新建或复用会话，并把正文作为第一条消息发出。
- **内容搜索**：侧栏放大镜进入搜索页，结果按工作区 → 会话 → 轮次分组；点结果跳到说过那句话的那一轮。也可以只选一个日期，列出那天有交互的会话（带当天条数与最后时间），或把日期和关键词一起用。

## 按日期找会话

搜索页的「日期」和关键词是两个独立入口，可以单用也可以叠加：

- **只选日期、不填关键词**：列出那天有交互的会话，一行一个，带当天消息条数与最后一条时间，点开即进入会话。
- **日期 + 关键词**：只在那天的消息里找这句话，命中的还是具体轮次。
- **两者都不填**：不搜索。

适合的场景：想不起关键词、只记得“是上周二聊的”；写周报或交接前把某天的会话过一遍；查某个决定是哪天定下的；配合「工作区」筛选看某个项目某一天的活动。

“有交互”只算你和助手说过的文本，工具调用和命令输出不算；日期按本机时区的自然日计算。

## 安装

推荐从 npm 安装（升级最简单）：

```powershell
dsh plugin --profile <profile> add dsh-ws-recency
```

或固定版本（Release 附件）：

```powershell
dsh plugin --profile <profile> add https://github.com/chyxhtc/dsh-ws-recency/releases/download/v0.37.10/dsh-ws-recency-0.37.10.tgz
```

也可以从仓库直装：`dsh plugin --profile <profile> add github:chyxhtc/dsh-ws-recency`。

装完把 `dsh-ws-recency` 加进 `~/.hypers-work/profiles/<profile>/package.json` 的 `dsh.profile.bundles`，重启应用（宿主那半边的路由不热更）。

兼容 DSH 0.2.x 与 0.3.x（在 DSH 0.3.0-rc.2 上验证过）。

## 设置

**设置 → 通用**：历史折叠天数（1–90）、选中/运行中/等待中的会话不折叠、颜色标记总开关、全局置顶区、把工具参数计入主 agent。

**插件功能开关**：侧栏「插件」→ `dsh-ws-recency` →「插件功能」，每项可单独关闭，也能一键全部启用。侧栏会话管理、跟进标记、Token 统计、交接、移动当场生效；**搜索与回收站需要重启**（侧栏那一行在启动时按设置注册一次）。

## 已知边界

- 依赖宿主的 DOM 标识（分组容器、`data-row-key`、溢出按钮类名、`data-chat-turn`）；宿主改结构时对应功能可能失效，不影响其它功能。
- 折叠只作用于宿主已渲染的行；跳早轮次要等宿主加载历史，长会话会慢一些。
- 搜索是字面匹配、按时间倒序，不是全文检索；不索引思维链、工具参数和工具结果。
- 回收站/归档的工作区名来自 cwd 匹配，匹配不到时用目录名。
- 宿主路由只接受同源请求（网关访问同源可用，跨站页面会被 403）；会话「…」菜单里本插件只加「标记需要跟进」与「移动到工作区」两项。

## 开发

8 套离线测试（桩 DOM / 桩 Host）：

```powershell
node tests/selfcheck.cjs
node tests/stats.cjs
node tests/search.cjs
node tests/move.cjs
node tests/trash.cjs
node tests/archive.cjs
node tests/archive-page.cjs
node tests/handoff.cjs
```

发布流程见 [PUBLISHING.md](PUBLISHING.md)，版本历史与实现细节见 [HANDOFF.md](HANDOFF.md)。

## License

MIT
