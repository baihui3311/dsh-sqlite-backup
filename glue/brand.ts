// brand 恒等构造器（本地实现，v0.3.1 兼容性修复）。
// 背景：打包版宿主（app.asar 0.3.0-rc.x）的 exports 白名单未暴露 brand 子路径——
// `@deepseek-ai/dsh-commands/brand` 已从 exports 移除（monorepo 0.2.x 版曾有），运行时导入该子路径
// 会抛 ERR_PACKAGE_PATH_NOT_EXPORTED，glue 模块加载即失败、整插件（MCP 挂载 + /backup + Web 面板）不可用。
// 宿主 brand 构造器（dsh-commands brand.ts / dsh-llm brandString）实为恒等：`return id as T`，无验证、
// 无格式化——本地等价实现运行时行为零差异；id 类型在宿主表面（host.d.ts）均为 string。
// 从此 glue 对宿主包的运行时导入仅剩 `@deepseek-ai/dsh-mcp-client` 主入口（exports `.` 白名单内），
// 由 scripts/check-host-imports.mjs 静态锁定。

/** 品牌化命令定义身份（恒等：返回同一字符串，供宿主 commands.register 的 definitionId 使用）。 */
export function CommandDefinitionId(id: string): string {
  return id
}

/** 品牌化工具调用关联 id（恒等：返回同一字符串，供宿主 tools.execute 的 callId 使用）。 */
export function ToolCallId(id: string): string {
  return id
}
