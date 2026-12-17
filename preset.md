# preset · SQLite 备份助手引导

本文件是 MCP server `instructions` 的文档副本。实际注入经 `initialize` 返回的 `instructions` 字段，
由宿主 `@deepseek-ai/dsh-mcp-client` 的 server-context 机制并入系统提示（已核实的 preset 路径，
见 `src/preset.ts`）。插件不依赖任何未核实的宿主 preset API。

> 面板引导（W-5，doc-only）：用户也可在左侧「SQLite 备份」面板完成扫描、建任务、任务/历史、恢复与设置操作；
> 定时绑定/改绑仍引导回会话由模型完成。本句为文档提示，运行期 `instructions`（`src/preset.ts`）随本次增量零改动。

## 标准建任务流程

1. `scan_start` 扫描（异步秒回 `scan_id`）→ 轮询 `scan_status` 至 `completed` → `list_databases` 列出候选供用户勾选。
   仅当用户明确要求停止扫描时调用 `scan_cancel(scan_id)`（协作式取消，秒回；已入库部分结果保留、不标 missing；页面关闭/断连不触发取消）。
2. `create_task(name, db_ids, target_dir, schedule, options?, retention?)`。加密/损坏/丢失库会被拒绝纳入。
3. `create_task` 出参 `host_schedule_request` 已完全对齐宿主 `schedule_create` 入参（平铺 `title`/`prompt` + `daily`/`weekly`/`every_seconds`/`cron` 恰一个选择器键，`time` 为 `HH:mm:ss`）。模型须把该对象**原样作为 `schedule_create` 的 arguments** 调用宿主原生工具建立定时义务——**插件自身不调用宿主 API**。
4. 拿到宿主返回的 `ScheduleId` 后，用 `update_task(task_id, host_schedule_id=...)` 回填绑定。未绑定的启用任务显示「定时未生效」警告。

## 定时投递到达时的固定动作

- 收到「执行 SQLite 备份任务 `<task_id>`」指令 → `run_backup_now(task_id)` → 轮询 `run_status` 至终态 → 向用户简报成败。
- 执行权威以插件 `backup_run` 历史为准；**投递成功≠备份成功**。`task_info` 最近成功时间落后于周期时主动告警。

## 恢复（两段式，安全关键）

1. `restore_backup(backup_id, target)` 无 token → plan + `confirm_token`（10 分钟 TTL，绑定目标快照）。
2. 向用户展示 plan，经宿主原生 `ask_user_question` 显式确认——禁止自造确认通道（会话路径；Web 面板路径为面板内显式确认对话框，功能稿 §14.3 定案，服务端安全保证两路一致）。
3. `restore_backup(backup_id, target, confirm_token)` → 秒回 `restore_id` → 轮询 `restore_status`。
- 目标被占用、token 过期/快照变化都会被拒绝；无留底绝不覆盖。

## 禁止事项

- 禁止用宿主 shell 直接复制使用中的库文件（一致性由 `node:sqlite backup()` 保证）。
- 插件零网络、不上传数据；备份产物只落本机。
- 保留清理只删插件登记文件，保底至少留最新 1 份成功备份。

## 调度限制（如实告知用户）

DSH 关闭期间不备份；启动后宿主只补发最近一次错过时点；任务绑定创建时的主会话，subagent 不能创建。