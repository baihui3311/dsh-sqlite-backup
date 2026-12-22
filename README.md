# dsh-sqlite-backup

本插件扫描本机全部固定磁盘上的 SQLite 数据库（自动识别 WAL 伴生文件、标记排除加密/损坏库），勾选后即可对指定文件夹建立定时备份：备份采用 SQLite Online Backup API 取得一致性快照（使用中的数据库也能安全备份，不直接复制文件），每次备份自动做完整性校验（integrity check + sha256）并支持 gzip 压缩与按份数保留；恢复采用两段式流程（计划预览 → 显式确认 → 覆盖前自动留底）。提供 **Web 面板**（左侧导航「SQLite 备份」：扫描 / 新建任务 / 任务与历史 / 恢复 / 设置五视图，v0.2.0 起）与**会话内 `/backup` 命令族**双入口，共暴露 20 个 MCP 工具（v0.3.0 起支持扫描中「结束扫描」）。一段式导语与社区发布稿见 [INTRO.md](INTRO.md)，完整使用说明见 [GUIDE.md](GUIDE.md)。

仓库：https://github.com/baihui3311/dsh-sqlite-backup.git · 克隆构建：`git clone https://github.com/baihui3311/dsh-sqlite-backup.git && cd dsh-sqlite-backup && npm install && npm run build`

- 运行时：Node `^22.19.0 || >=24.0.0`（与宿主同款）；SQLite 驱动 = `node:sqlite` 内置；MCP = `@modelcontextprotocol/sdk`。
- 元数据：`%LOCALAPPDATA%\dsh-sqlite-backup\meta.db`（`SQLITE_BACKUP_HOME` 可整体迁移目录）。
- 零网络、不上传数据；备份产物只落本机。

## 安装

从 DeepSeek Harness「设置 → 插件市场」搜索「SQLite 备份 / dsh-sqlite-backup」安装；
或命令行装入宿主 profile（npm/GitHub 通道均携带预编译 dist，无需构建）：

```bash
dsh plugin --profile <p> add dsh-sqlite-backup                                 # npm 通道
dsh plugin --profile <p> add https://github.com/baihui3311/dsh-sqlite-backup   # GitHub 通道
```

从源码构建（开发场景）：

```bash
npm install
npm run build      # tsc 编译 src→dist（server.mjs/worker.js）与 glue→dist/glue
```

bundle 经 `cordis.patch.yml` 挂载 glue 插件 `dsh-sqlite-backup`；glue 在 `apply()` 内以 `ctx.plugin` 创建
`@deepseek-ai/dsh-mcp-client` 的 stdio 条目（`command=process.execPath`，`args` 指向包内 `dist/server.mjs`），
并注册 `/backup` 命令族与 `tools/post-execute` 富渲染卡片。`engines.dsh` 门禁隔离宿主破坏性变更。

## 开发

```bash
npm install
npm run build      # tsc 编译 src→dist（server.mjs/worker.js）与 glue→dist/glue
npm run dev        # 直接以 stdio 启动 MCP server（SQLITE_BACKUP_HOME 默认 .dev-home）
npm run smoke      # MCP SDK 客户端 stdio 冒烟：initialize / tools/list(20) / 典型调用
npm test           # node:test 集成测试（临时目录 WAL 库，用后即删）
```

## /backup 命令族

| 命令 | 行为 |
|---|---|
| `/backup` | 总览：缓存统计、任务数、最近结果、失败告警 |
| `/backup scan [full]` | 触发扫描并展示进度 |
| `/backup list [关键词]` | 扫描结果列表 |
| `/backup new` | 引导式建任务（模型多轮完成 schedule_create + 回填） |
| `/backup run <task>` | 立即执行 + 进度 |
| `/backup history [task]` | 历史表格 |
| `/backup restore` | 引导式两段式恢复 |
| `/backup settings` | 设置卡 |

## MCP 工具清单（20，前缀 `mcp__sqlite_backup__`；v3.1 起扫描组 5→6）

- 扫描组：`scan_config` `scan_start` `scan_status` `scan_cancel` `list_databases` `database_info`
- 任务组：`create_task` `list_tasks` `task_info` `update_task` `delete_task`
- 执行组：`run_backup_now` `run_status` `list_history` `list_backups` `verify_backup`
- 保留/恢复组：`prune_backups` `restore_backup` `restore_status`
- 设置组：`plugin_settings`

异步约定：`scan_start` / `run_backup_now` / `restore_backup`(执行) 秒回操作 id，对应 `*_status` 轮询，规避宿主 60s 调用超时。
`scan_cancel`（v0.3.0）：协作式取消进行中扫描，秒回 `cancel_requested`；已入库部分结果保留、不标 missing；仅显式调用触发（页面关闭/断连不取消）。

## Web 面板（v0.2.0 增量，功能稿 v3 §14）

左侧导航「SQLite 备份」入口 + 主区五视图（扫描勾选 / 新建任务 / 任务与历史 / 恢复 / 设置），由 `client.js`
（dsh.client 浏览器面插件，单文件手写、无前端构建链，React 只从宿主平台模块表 `require`）渲染，视觉全部继承宿主
`--dsw-alias-*` CSS 变量（带兜底值）。v0.2.0 当时 `server.mjs`、`cordis.patch.yml`、卡片投影与工具面**零改动**；
v0.3.0 工具面 +`scan_cancel`（19→20，见下节），`cordis.patch.yml` 与卡片投影仍零改动。

**数据链路（候选 C）**：glue 在宿主**既有** webServer（127.0.0.1 回环）上注册同源前缀路由 `/sqlite-backup/api/<op>`
（`glue/web.ts`），面板同源相对路径 fetch → 同源/token 校验 → 工具名/入参白名单 → 复用 glue `callTool()` 转发既有
20 工具（v3.1 +scan_cancel）。零新监听端口、零新进程；glue 不直连 meta.db（单写入者原则不变）。

**安全边界（§14.4）**：
- 同源校验：`Sec-Fetch-Site` 非 `same-origin` 拒绝；Origin 存在时必须等于 `webServer.getOrigin()` 或同端口同协议的
  回环别名（localhost ↔ 127.0.0.1）——即使 Sec-Fetch-Site 声称 same-origin，非回环主机名（DNS rebinding）仍拒；
  无 Origin 时回退 Referer。不发放任何 CORS 头。
- capability token：每次宿主启动随机生成（node:crypto），经 `webserver/index-inject` global 行注入
  `window.__SQLITE_BACKUP_TOKEN__`，请求头 `X-SQLite-Backup-Token` 回传、恒时比较；缺失/不符 → 401。
  本宿主已核实具备 index-inject 机制，故**未启用**「无该机制时降级仅同源校验」的备选——token 恒为必需。
- 白名单：op 名 = 工具名（恰 20 个），每个 op 只透传该工具 inputSchema 声明的参数键；另有本地辅助 op
  `browse_dirs`（白名单恰 `['path']`，只读目录列举，不进工具面、不触 meta.db，见 v0.3.0 节）；白名单外工具名/参数一律拒，
  端点不会沦为任意 MCP 工具代理。请求体 64KB 上限 + 读取总时长 15s 上限（超时 408）；后端故障显式 502「后端不可用」。
- 面板工具调用每请求携带真实 `AbortSignal`（宿主 execute 契约 signal 必传；浏览器提前断连时级联取消工具调用）。
- 恢复两段式在面板内闭环：plan 完整展示 → **面板内显式确认对话框**（人工点头的呈现面；token 一次性/10 分钟 TTL/
  快照绑定/无留底不覆盖等服务端保证与会话路径完全一致）→ 携 token 执行。
- 定时绑定/改绑/解绑**不做面板直绑**（会话归属未定案）：深链预填提示词引导回会话完成；layout/uiWorkspace 桥软探测，
  缺失时降级为可复制提示词的文字指引。删除已绑任务先警示孤儿定时并提供 schedule_delete 深链。

**注册时序**：`ctx.inject(['webServer'])` 即时回调 + 3s 轮询兜底（5 分钟窗口，M10 实测 inject 回调有概率不触发），
幂等注册；路径冲突等注册失败捕获降级（面板面缺席，`/backup` 命令面不受影响），连续 3 次注册抛错即停止重试
（首错 + 放弃各留一条诊断日志，不刷屏）；effect disposer 清轮询、注销路由、摘除 index-inject 监听。

**升级 / 回滚**：新版本发布后 `dsh plugin --profile <p> update` 升级（异常时 remove+add 兜底；
meta.db 在 %LOCALAPPDATA%，任务与历史无损），升级后重启宿主并刷新页面生效。
回滚 = remove + add 旧版 tgz（0.2.0 → 0.3.0 数据结构零变化，canceled 为自由 TEXT 终态、旧版可读）。

## 面板三项改进（v0.3.0 增量，功能稿 v3.1 §15）

1. **扫描取消（需求①）**：第 20 个工具 `scan_cancel(scan_id)`——协作式，秒回 `cancel_requested:true`；
   引擎检查点 = 每目录 + 目录内每 50 文件（取消延迟上界 ≈ 单目录 readdir + 50 文件批，超大单目录会更久）；
   取消分支**跳过 missing 标记**（未遍历 ≠ 丢失），已入库部分结果保留不回滚；`scan_run` 终态 +`canceled`
   （status 自由 TEXT，零迁移）；10s 宽限后 terminate 兜底（先置预期退出标志，防 exit≠0 误报 failed）。
   仅显式调用触发——页面关闭/请求断连不取消（v1.4.1 R5 语义保持）。P1「全量扫描」右侧「结束扫描」按钮
   （仅 running 可点、点击后「停止中…」防重入、canceled 后显示「已取消 · 部分结果保留」）。**不做备份取消**。
2. **目录选择（需求③）**：glue 本地辅助 op `browse_dirs`（不进工具面、server 侧零改动、不触 meta.db）——
   缺省返回本地固定盘根（WMI DriveType=3 异步 execFile + 15s 超时，失败回退 A–Z 盘符探测）；给定路径单级列举子目录。
   安全边界：拒相对/UNC/设备路径（`bad_path`）、≤500 条按名排序超限 `truncated:true`、列举 5s 超时、只列目录名/路径
   （不 stat 大小/mtime、不读内容、无写操作）、黑名单 `$Recycle.Bin`/`System Volume Information`、跳过 reparse、
   隐藏目录不过滤（AppData 可达，D5）；复用同源+token+白名单通道；登记仍走 `scan_config set`。
   P5 roots 改行列表（只读路径+浏览…+移除）+ DirPicker 对话框（盘符起点/逐级/上一级/选择当前目录，不做新建文件夹）；
   excludes 保留手输模式 +「浏览添加…」追加绝对路径行；P2 target_dir 复用同组件（保留手输兜底）。
3. **路径提示（需求②）**：P1 挂载拉 `scan_config`，roots 为空显示「扫描前请先在设置中设置扫描路径（当前默认=全部本地固定盘）」
   +「去设置 →」跳转；软提示不阻断扫描（D5 默认全盘语义不变）。
4. **W4 顺带修（§15.4 批准）**：`plugin_settings` 出参 `version` 改读包内 package.json（随包版本 0.3.0），不再硬编码。

## 默认值（功能稿 v2.1 定案）

gzip 压缩（`.db.gz`）· keep_count=30、保底 1 份不可关 · 全部本地固定盘 + 默认排除清单（AppData 不排除）·
加密/损坏标记排除 · method=backup_api、verify=quick、重试 2 次退避 5s→30s、every≥60s、并发 2 · token TTL 10 分钟 ·
调度方案 A（纯宿主 schedule，DSH 关闭期间不备份、启动只补最近一次、投递成功≠备份成功）。

## 与功能稿的差异（按宿主事实实现）

1. **stdio 条目挂载方式**：功能稿设想在 `cordis.patch.yml` 内直接写 `@deepseek-ai/dsh-mcp-client` stdio 行、`args` 指 `dist/server.mjs`。
   核实宿主 Loader 的 `!!js` 表达式作用域（`vendor/loader/src/config/utils.ts`，`with(ctx){eval(expr)}`）仅提供 `dshHomePath` 等全局，
   **无法在 YAML 内解析已安装包的绝对路径**（无 `require.resolve`/`import.meta`）。故改为 glue 用 `import.meta.url` 解析包内路径后
   以 `ctx.plugin(McpClient, …)` 程序化挂载同一 stdio 条目（`command=process.execPath` 而非字面 `node`，与宿主 fixture 一致）。
   效果等价：一键安装后 20 工具经 `mcp__sqlite_backup__` 暴露。
2. **preset 注入**：采用已核实的 MCP `instructions`→系统提示机制（`src/preset.ts`），不依赖未核实的宿主 preset API。
3. **glue 命令为人类面**：`/backup` 命令直接调 MCP 工具并返回文本卡（不向模型注入消息）；建任务/恢复的多轮引导由 preset 驱动模型完成。
   glue 内部取数读程序化 `value`（宿主 accept+content 投影保留原始 MCP 返回），且 post-execute 钩子跳过 glue 自有 callId，命令面不受卡片投影影响。
4. **富渲染**：经 `tools/post-execute` 的**附加式** content 投影——原始 JSON 文本块保留在前（模型取数不退化），人类可读卡片追加在后（MCP 桥接工具无 `output.render`/`presentResult`，遵守 §2.3）。
5. **宿主定时对接**：`create_task`/`update_task` 出参 `host_schedule_request` 逐字段对齐宿主 `schedule_create` 入参
   （平铺 `title`/`prompt` + `daily`/`weekly`/`every_seconds`/`cron` 恰一个选择器键；`time` 归一为 `HH:mm:ss`；`weekdays` 为 ISO 周一=1..周日=7），模型可原样传入。
6. **（v0.2.0）Web 面板细节对齐宿主事实**：路由前缀取 `/sqlite-backup`（webserver 契约为绝对 pathname、无尾斜杠，
   §14.2 文字图里的 `sqlite-backup/` 为相对示意）；同源校验在严格 `getOrigin()` 相等之外放行同端口同协议的回环别名
   （localhost ↔ 127.0.0.1，避免用户以 localhost 打开页面时面板自锁）；index-inject 机制已核实存在，token 恒为必需
   （未做「仅同源」降级）。`plugin_settings` 出参 `version` 在 v0.2.0 曾为 server 侧字面量 `0.1.0`（当时 server 零改动），
   **v0.3.0 已修（W4）**：改读包内 package.json，随包版本展示。
7. **（v0.3.1）brand 导入兼容打包版宿主**：glue 曾运行时导入 `@deepseek-ai/dsh-commands/brand`（打包安装版宿主
   0.3.0-rc.x 的 exports 白名单已移除该子路径，模块加载即抛 `ERR_PACKAGE_PATH_NOT_EXPORTED`、整插件不可用；
   开发 monorepo 0.2.x 版曾暴露）。宿主 brand 构造器实为恒等（`return id as T`，无验证），故改为本地恒等
   构造器（`glue/brand.ts`），运行时行为零差异；`ToolCallId` 同步本地化。glue 对宿主包的运行时导入从此
   仅剩 `@deepseek-ai/dsh-mcp-client` 主入口（exports `.` 白名单内）；`npm run build` 内置
   `scripts/check-host-imports.mjs` 静态合规检查（对照打包版 exports 白名单实测清单），防同类回归。
8. **（v0.3.2）index-inject 监听以 global 选项注册（打包版面板 401 修复）**：打包版宿主
   （webserver 0.3.0-rc.x + cordis 4.2.1）分发 `webserver/index-inject` 时以 WebServer 服务实例为 receiver，
   cordis 按 Service 的 isolate filter 过滤监听者；插件 ctx 与 webServer 服务在打包形态分属不同 isolate 域，
   glue 的 token 注入监听曾被静默过滤 → 页面无 `__SQLITE_BACKUP_TOKEN__` → 面板 API 全部 401（开发
   monorepo 0.2.x 分发无 receiver 不过滤，故仅打包形态暴露）。现以 `{ global: true }` 注册（cordis 官方
   出口），两版宿主行为一致；token 每次启动随机生成、刷新页面即取新 token、轮换后旧 token 401 的语义不变。
   机制级复现与回归用例见 CHANGELOG 0.3.2。
9. **（v0.3.3）令牌双通道 + 工具执行形态自适应（打包形态加固）**：
   - **工具执行**：打包版宿主 `ctx.tools.execute` 为批量形态（`calls` 数组、arguments 为 JSON 字符串），
     monorepo 为单调用形态——`glue/host-tool.ts` 按服务形状探测（打包版独有 `selectRoot`）自适应，
     对上层透明（真机根因：单调用输入在打包形态抛 ToolBatchExecutionError）。
   - **令牌送达**：新增同源 `GET /sqlite-backup/auth` 下发 capability token cookie（HttpOnly + SameSite=Lax +
     Path=/sqlite-backup + 7 天），API 校验为**请求头或同源 cookie 双通道任一命中**（恒时比较、同源校验前置
     不变）；token 仍每次启动随机、重启轮换；index-inject 通道保留并行。`client.js` 页面加载即请求 auth
     建立通道。宿主注入机制无论怎么演化，令牌送达不再受影响。
   - 真机实测（打包宿主隔离 profile）：全功能自检 33/33 + token 轮换（旧凭据 401/新凭据 200），见
     CHANGELOG 0.3.3。
10. **（v0.3.4）热安装初始化窗口重试**：宿主运行中装插件（市场路径）后立即打开面板，会落在宿主热加载
    窗口（真机实测 0~6s：auth 404 / API 405 → 恢复）。`client.js` 对窗口内瞬态失败（404/405/401/cookie
    未及建立/MCP 连接中/连接瞬断）按指数退避重试（0.5s 起步、上限 8s、窗口 60s），期间加载态不闪错误卡，
    窗口耗尽才按原语义抛错；安全边界零变化。真机复验：热装 0.3.4 后按重试语义探针 T+4s 自动恢复。
11. **（v0.3.5）元数据库升级安全重构（N-2 落地）**：`src/meta.ts` 迁移链重构——顺序迁移（逐级推进
    `user_version`、断点续迁）+ DDL 幂等（先查 `table_info`）+ **迁移前自动备份**（checkpoint 后快照至
    `meta.db.bak-v<版本>-<时间戳>`，保留 5 份，备份失败不迁移）+ **失败保持原样**（绝不重建/清空，抛含
    备份位置的可读错误）+ 未来版本库拒绝降级改写；打开前 SQLite 文件头校验——损坏/非库文件 fail-closed
    （留档 `meta.db.corrupt-*`、抛可读错误，杜绝「升级后静默变空库」），0 字节遗留文件留档 `.zero-*`。
    取证结论：v0.3.0~v0.3.4 的 meta.ts 与库路径解析完全一致，升级路径本身无清库代码；「空库」形态与
    用户数据排查指引见 CHANGELOG 0.3.5。迁移回归 6 例（test/migrate.test.mjs）。

## 已知风险（供评审/验收）

- 恢复 plan 与 verify 为 awaited Worker，超大备份（数 GB）的 sha256/integrity_check 可能逼近宿主 60s 工具超时；异步 run 路径无此问题（工具 description 已标注，超大库建议 quick）。
- `probeInUse` 以读写打开 + `BEGIN IMMEDIATE`（busy_timeout=200）探测占用：delete/WAL 模式的**活动写事务**可检出；WAL **空闲连接**不持写锁仍探测不到（SQLite 语义），执行阶段以快照绑定 + 留底兜底，rename 失败（EPERM/EBUSY/EACCES）已归一为 `target_in_use` 提示。目标不存在时探测直接返回，不会创建 0 字节文件。
- 进程生命周期：stdio 断开即退出；另设父进程存活轮询（2s，`src/lifecycle.ts`）兜底——宿主被强杀（含备份运行中）时 server 将运行中操作登记 interrupted、清锁后随动退出，不留孤儿。属生命周期管理，非调度循环。
- 调度依赖宿主 schedule 与 LLM 轮次（方案 A 固有限制，功能稿 §6.3 已声明）。
- `engines.dsh` 暂用 `>=0.2.0` 宽松门禁，正式发版前应按目标宿主版本收紧。
- `backup_run`/`backup_file` 历史无自动清理（审计权威数据，规格未定义保留期）；`event_log` 与文本日志按 `log_retention_days` 启动清理。
- （v0.2.0）Web 面板待真宿主复验项：slots 渲染（hooks 组件形态按 ui-plugin-manager 官方模式实现，M10 曾报告旧内核
  hooks 不被调用的历史问题）、webServer inject 竞态下轮询兜底的实际注册、index-inject token 下发、深链桥
  （layout/uiWorkspace 为宿主内部 API，已软探测降级）、`--dsw-alias-*` 变量在目标宿主版本的目测回归。
  handler 层安全/白名单（含 v0.3.0 scan_cancel 与 browse_dirs）/往返/宿主 execute signal 契约/断连取消/注册失败上限/目录列举安全边界/工具错误结构化透传（W7）已有 29 个单元级回归锁定；
  面板渲染层（DirPicker dot 目录可见可选 W5、并发列举序列守卫与卸载防护 V-2）另有 3 个渲染级回归（test/client.test.mjs，最小 React 桩、零新依赖）。