# Changelog

所有对外可见的变更记录于此。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本语义遵循 [SemVer](https://semver.org/lang/zh-CN/)。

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
