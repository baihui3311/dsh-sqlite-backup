# Changelog

所有对外可见的变更记录于此。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本语义遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [0.3.5] - 2026-12-22

元数据库升级安全重构（N-2 落地）：迁移链可靠化 + 库文件 fail-closed 诊断——升级绝不丢数据、绝不静默重建。

### 背景与取证

- 用户报告：市场迭代升级后插件元数据库「变空库」。经 git 考古与真机实验实证：
  - `src/meta.ts` 在 **v0.3.0~v0.3.4 五个版本间完全一致**（SCHEMA_VERSION=2、零 schema 迁移发生）；
  - meta 库路径解析（`%LOCALAPPDATA%\dsh-sqlite-backup` + `SQLITE_BACKUP_HOME` 覆盖）五版本完全一致；
  - 插件代码无任何删除数据目录/数据行的升级路径（remove 亦不动 `%LOCALAPPDATA%`）。
- 结论：升级本身不存在「迁移清库」代码路径；「变空库」最可能的实际形态是 **meta.db 文件层面的损坏/
  被静默重建**（强杀/磁盘故障后 SQLite 将损坏或 0 字节文件当作新库初始化，旧版代码对此无诊断），
  或 **`SQLITE_BACKUP_HOME` 环境变量残留** 使宿主进程读到另一个（空）home。旧版面对损坏文件时确实存在
  评审 N-2 指出的「ALTER 非幂等、失败无容错」与「静默重建」风险——本版一并杜绝。

### Fixed

- **迁移链可靠化（`src/meta.ts` 重构）**：
  - 顺序迁移链：每级完成即推进 `user_version`（中途崩溃 → 下次启动从断点续迁，已完成级别不重做）；
  - DDL 幂等：加列前先查 `table_info`（重复启动/半完成迁移不再抛错）；
  - **迁移前自动备份**：`PRAGMA wal_checkpoint(TRUNCATE)` 落盘后快照主文件与 -wal/-shm 至
    `meta.db.bak-v<旧版本>-<时间戳>`，保留最近 5 份；备份失败则保守放弃本次迁移（原库不动）；
  - **失败保持原样**：迁移任一步失败 → 不推进 user_version、绝不 fallback 重建/清空，抛出含备份位置
    的可读错误，重启后从断点续迁；
  - **未来版本保护**：`user_version` 高于当前插件支持的版本时拒绝启动（防旧代码降级改写新 schema）；
  - 构造失败路径关闭数据库句柄（修复句柄泄漏）。
- **库文件 fail-closed 诊断（杜绝「静默变空库」复发）**：打开前校验 SQLite 文件头——损坏/非库文件
  立即抛可读错误并**留档原文件**（`meta.db.corrupt-<时间戳>`），绝不覆盖重建；0 字节遗留文件按新库
  初始化前同样留档（`meta.db.zero-<时间戳>`）以备排查。

### Added

- 迁移回归测试 `test/migrate.test.mjs`（6 例）：v1 旧库（手造 schema + 真实数据）升级数据完整、幂等
  （重复启动无新备份不变动）、备份保留 5 份裁剪、损坏库 fail-closed（原文件字节保留 + 留档）、
  未来版本拒绝降级、0 字节留档初始化。

### 用户数据排查指引（「升级后变空库」）

1. 旧库默认位置（五个版本一致）：`%LOCALAPPDATA%\dsh-sqlite-backup\meta.db`（含同名 -wal/-shm）。
2. 先检查系统环境变量是否残留 `SQLITE_BACKUP_HOME`——若存在，宿主进程读的是该路径下的库（多半为空）；
   删除该变量后重启宿主即回到默认库。
3. 若默认位置的 meta.db 存在但被判定损坏：升级到 0.3.5+ 后原文件会留档为 `meta.db.corrupt-*`，可尝试
   用 SQLite 工具做 `.recover` 抢救，勿直接删除。
4. 若宿主曾以其他 Windows 用户/服务身份运行：检查该用户 `%LOCALAPPDATA%\dsh-sqlite-backup\meta.db`。

## [0.3.4] - 2026-12-22

热安装首开体验修复：市场装插件后首次打开面板不再报错（真机复现定位 + 客户端初始化窗口重试）。

### Fixed

- **热安装首开报错（真机复现定位）**：宿主运行中安装插件（市场安装路径）后立即打开面板，会落在
  宿主热加载窗口内——真机实测（打包宿主隔离 profile，热装后逐秒探针）：0~2s `auth` 404 / API 405
  （插件路由尚未注册），3~6s 恢复正常。此前客户端把该窗口内的瞬态失败直接抛成错误卡（不同路径下
  显示为 HTTP 404/405 或「capability token 缺失或不符」——后者是路由注册完成后 cookie 尚未建立的
  结构化 401），重启 DSH 后窗口自然消失。修复：`client.js` 新增**初始化窗口退避重试**——页面加载起
  60s 窗口内，auth 与 API 对瞬态失败（404/405/401/cookie 未及建立/MCP 连接中/连接瞬断）按指数退避
  重试（0.5s 起步、上限 8s），期间视图处于加载态不闪错误卡；窗口耗尽才按原语义抛错并保留错误码。
  安全边界零变化：同源校验、恒时比较、白名单均不动；窗口时长可经 `window.__SQLITE_BACKUP_BOOT_WINDOW__`
  覆盖（测试 seam，宿主运行期不设置）。
- 真机复验：运行中宿主热装 0.3.4 后按 client.js 重试语义探针——T+0~2s 瞬态、T+4s auth 200 + cookie
  + API 200（version=0.3.4），无需重启即恢复。

### Changed

- 无规格变化：20 个 MCP 工具、`/backup` 命令族、安全边界零改动。

## [0.3.3] - 2026-12-22

打包桌面版真机复测后的加固发版：令牌送达通道去宿主化 + 第二处打包形态工具接口适配。

### Fixed

- **打包版宿主工具执行失败（后端不可用：Tool batch execution failed）**：打包版宿主（dsh-tools 0.3.0-rc.x）
  的 `ctx.tools.execute` 为**批量形态**（`{ calls: [{ id, name, arguments: JSON 字符串 }], signal }`，
  返回 `{ results: [...] }`），开发 monorepo 宿主（0.2.x）为单调用形态——插件单调用输入在打包形态
  抛 `ToolBatchExecutionError`（cause：`executeToolBatch` 解构 `input.calls` 得 undefined），面板与
  `/backup` 命令面的全部工具调用不可用。修复：`glue/host-tool.ts` 按宿主服务形状探测（打包版独有
  `selectRoot`）自适应两种形态，对上层调用方透明。
- **stdio 子进程 Electron 环境加固（追加取证后的防御性修复）**：打包桌面版的「node」即 Electron 可执行
  文件（runtime/bin/node、dsh.cmd 与宿主内核 spawn 均显式 `ELECTRON_RUN_AS_NODE=1`）。取证确认正常装配
  下该键经宿主内核环境继承至插件 stdio 子进程（scrubbedParentEnv 只剔 /KEY|PASSWORD|SECRET|TOKEN/i 与
  DSH_*，不剔 ELECTRON_RUN_AS_NODE）；为防宿主装配演化（内核改内嵌 Electron 主进程、spawn 环境清洗等
  场景），`glue/stdio-env.ts` 按 Electron 家族双条件（env 已带 RUN_AS_NODE=1 / process.versions.electron
  存在）向 McpClient 挂载 config 的 env 显式幂等注入，纯 Node 宿主不注入、行为不变。
- **令牌送达通道去宿主化加固（cookie 双通道）**：index-inject 依赖宿主注入机制，宿主演化已两次踩坑
  （v0.3.1 exports、v0.3.2 emit receiver 过滤）。新增同源 `GET /sqlite-backup/auth` 端点：校验通过后
  Set-Cookie 下发 capability token（HttpOnly + SameSite=Lax + Path=/sqlite-backup + Max-Age 7 天），
  API 校验改为**请求头或同源 cookie 双通道任一命中**（恒时比较不变；同源校验前置不变，安全边界不削弱）。
  token 仍每次启动随机、重启轮换（旧凭据 401、刷新页面即获得新凭据）；index-inject 通道保留并行。
  `client.js` 页面加载即请求 auth 建立 cookie 通道（与首次 API 的竞态经共享 promise 消除），401 文案
  给出明确指引。

### Verified（打包宿主真机实测，隔离 profile + 打包真实产物）

- 0.3.2 的 `{ global: true }` 注入修复在真实打包宿主（0.3.0-rc.4 webserver + cordis 4.2.1）验证有效
  （index 页面携带 `__SQLITE_BACKUP_TOKEN__`）——若升级后仍 401，请先确认实际安装版本 ≥ 0.3.2 并刷新页面。
- 0.3.3 真机全功能自检 33/33：扫描（全量/增量/取消/幂等/未知 id）、四周期建任务（daily/weekly/every/cron
  的 host_schedule_request）、立即备份全流水、历史/库存/校验/保留预览、恢复两段式（plan→确认→执行→完成）、
  设置读写、目录列举、无凭据 401；token 轮换（重启后旧凭据 401、auth 后新凭据 200）。

### Changed

- 无规格变化：20 个 MCP 工具签名、`/backup` 命令族、安全边界（同源校验 + token 恒时比较 + 白名单）零改动。

## [0.3.2] - 2026-12-21

兼容性修复：打包桌面版 DSH 下 Web 面板 API 全部 401（capability token 未送达页面）。

### Fixed

- **打包版面板 401（index-inject 注入行被静默过滤）**：打包版宿主（webserver 0.3.0-rc.x + cordis 4.2.1）
  的 `webserver/index-inject` 分发以 WebServer 服务实例为 dispatch receiver（`ctx.emit(this, …)`），
  cordis 按 Service 的 isolate filter 过滤监听者；插件上下文与 webServer 服务在打包形态分属不同
  isolate 域，glue 的 token 注入监听被过滤 → index 页面拿不到 `__SQLITE_BACKUP_TOKEN__` → 面板 API
  全部 401（面板五视图与同源路由不受影响——路由注册走服务解析、不经事件过滤）。开发 monorepo 宿主
  （webserver 0.2.x）分发不带 receiver、无过滤，同代码一直正常，故仅在打包安装形态暴露。
  修复：`webserver/index-inject` 监听以 `{ global: true }` 注册（cordis 官方出口："Receive the event
  regardless of context filter checks"）——打包版与 monorepo 版宿主行为一致，token 下发/轮换语义不变。
- 机制级复现（本地以 asar 提取的打包真实产物 cordis 4.2.1 驱动）：插件域与服务域 isolate 分离时，
  普通监听收不到注入行、`{ global: true }` 监听正常收到；旧版分发形态（无 receiver）两种监听都收到——
  与缺陷现象及修复预期完全一致。新增回归用例锁定监听必须携带 global 选项。

### Changed

- 无功能变化：20 个 MCP 工具、`/backup` 命令族、Web 面板、安全边界（同源校验、token 恒时比较、白名单）
  均零改动。

## [0.3.1] - 2026-12-21

兼容性修复：打包安装版 DSH（app.asar 形态）下插件加载即失败的导入错误。

### Fixed

- **打包版宿主加载失败（ERR_PACKAGE_PATH_NOT_EXPORTED）**：glue 曾运行时导入
  `@deepseek-ai/dsh-commands/brand`（CommandDefinitionId）；打包版宿主（0.3.0-rc.x）的 exports 白名单
  已移除该子路径（开发 monorepo 0.2.x 版曾暴露），模块加载即抛错，整插件（MCP 挂载、`/backup` 命令族、
  Web 面板）在打包安装形态下全部不可用。现改为本地恒等构造器（`glue/brand.ts`）——宿主 brand 函数
  实为恒等（`return id as T`，无验证），运行时行为零差异。`ToolCallId` 同步本地化（打包版 dsh-llm
  主入口虽仍导出，但宿主实现同为恒等；本地化后 glue 对宿主包的运行时导入收敛到唯一必要的
  `@deepseek-ai/dsh-mcp-client` 主入口，消除宿主包加载链差异面）。
- 新增 `scripts/check-host-imports.mjs` 导入合规检查（`npm run build` 自动执行）：静态扫描 glue 产物
  全部 `@deepseek-ai/*` 运行时导入，逐一对照打包版宿主 exports 白名单（实测提取自 0.3.0-rc.4），
  白名单外子路径直接构建失败，防同类回归。

### Changed

- 无功能变化：20 个 MCP 工具、`/backup` 命令族、Web 面板、安全边界均零改动。

## [0.3.0] - 2026-12-18

首个市场化发布版本：SQLite 本机扫描 + 定时备份 DSH 插件（Web 面板 + `/backup` 命令族 + 20 个 MCP 工具）。

### Added

- 本机扫描：遍历全部本地固定盘 SQLite 库，自动识别 WAL 伴生文件，标记排除加密/损坏库；
  异步秒回 scan_id + `scan_status` 轮询；`scan_cancel`（v0.3.0）协作式取消，已入库部分结果保留。
- 定时备份：SQLite Online Backup API 一致性快照（使用中的库也能安全备份），完整性校验
  （integrity check + sha256）、gzip 压缩、按份数保留（默认 30 份、保底 1 份）、失败重试退避。
- 两段式恢复：计划预览 → 显式确认（一次性 confirm token，10 分钟 TTL、快照绑定）→ 覆盖前自动留底。
- Web 面板：左侧导航「SQLite 备份」，五视图（扫描勾选 / 新建任务 / 任务与历史 / 恢复 / 设置）；
  同源 + capability token + 工具白名单安全通道；目录选择（v0.3.0）DirPicker 对话框与扫描路径空提示。
- `/backup` 命令族：`/backup [scan|list|new|run|history|restore|settings]`，MCP 工具共 20 个
  （前缀 `mcp__sqlite_backup__`）；宿主定时对接 `schedule_create` 入参逐字段对齐。

### Changed

- `plugin_settings` 出参 `version` 改读包内 package.json（随包版本展示），不再硬编码。

### Fixed

- `npm test` 在 Node ≥24（engines 允许的运行时）下因 `node --test <目录>` 参数解析失败而报 MODULE_NOT_FOUND；
  改为 glob 形式 `node --test "test/**/*.test.mjs"`，Node 22/24 双兼容（57 用例全过）。

### Security

- Web 面板同源校验（Sec-Fetch-Site + Origin/Referer 回环别名）+ 每次宿主启动随机 capability token
  （恒时比较）+ 工具名/入参双白名单 + 请求体 64KB / 读取 15s 上限；零网络、不上传数据。
