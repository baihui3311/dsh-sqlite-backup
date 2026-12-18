# Changelog

所有对外可见的变更记录于此。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本语义遵循 [SemVer](https://semver.org/lang/zh-CN/)。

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
