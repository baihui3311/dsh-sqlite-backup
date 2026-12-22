// 宿主 cordis / DSH 包的环境类型声明（glue 编译期使用，运行期由宿主提供）。
// 仅声明本插件用到的最小表面，避免引入宿主包构建依赖。

declare module '@deepseek-ai/cordis' {
  export interface CommandDescriptor {
    definitionId: string
    name: string
    description?: string
    handler: (invocation: CommandInvocation) => Promise<CommandResult> | CommandResult
  }
  export interface CommandInvocation {
    commandId: string
    agent: unknown
    rawInput: string
    attachments?: unknown[]
    signal?: AbortSignal
  }
  export type CommandResult = { kind: 'success'; text?: string } | { kind: 'error'; text: string }
  export interface CommandsService {
    register(descriptor: CommandDescriptor): () => void
  }
  export interface ContentBlock {
    type: string
    text?: string
    [k: string]: unknown
  }
  export interface ToolExecutionInput {
    callId: string
    name: string
    arguments: Record<string, unknown>
    agent?: unknown
    signal?: AbortSignal
  }
  // v0.3.3：打包版宿主（0.3.0-rc.x）execute 为 batch 形态（calls 数组、arguments 为 JSON 字符串）；
  // monorepo 0.2.x 为单调用形态。executeHostTool 按服务形状探测后择一传入。
  export interface ToolBatchExecutionInput {
    calls: Array<{ id: string; name: string; arguments: string }>
    agent?: unknown
    signal?: AbortSignal
  }
  export interface ToolBatchExecutionResult {
    results: Array<{ callId?: string; result?: { isError?: boolean; value?: unknown; content?: ContentBlock[] } }>
    concluded?: boolean
  }
  // MCP 桥接工具的 value 为 McpResult：{ content: JsonValue[]（原始 MCP 文本块）, structuredContent? }。
  // accept+content 投影仅替换 content、保留 value（宿主 core/tools postExecute 已核实）。
  export type ToolExecutionResult =
    | { isError: false; value: unknown; content: ContentBlock[]; meta?: unknown }
    | { isError: true; value?: unknown; content?: ContentBlock[]; error?: unknown }
  export interface ToolsService {
    execute(input: ToolExecutionInput | ToolBatchExecutionInput): Promise<ToolExecutionResult | ToolBatchExecutionResult>
  }
  export interface PostToolExec {
    /** 宿主 ToolExecution 携带 callId（extends ToolExecutionInput）；glue 据此跳过自我投影。 */
    callId?: string
    name: string
    arguments?: Record<string, unknown>
    agent?: unknown
  }
  export type PostToolDecision =
    | { kind: 'accept'; content?: ContentBlock[] }
    | { kind: 'accept'; value?: unknown }
    | { kind: 'block'; feedback: string }
  export class Context {
    commands: CommandsService
    tools: ToolsService
    logger: { info: (...a: unknown[]) => void; warn: (...a: unknown[]) => void; error: (...a: unknown[]) => void }
    plugin(plugin: unknown, config?: unknown): unknown
    on(event: string, listener: (...args: never[]) => unknown, options?: unknown): () => void
    effect(fn: () => Generator<unknown, void, unknown>, label?: string): void
    get(name: string): unknown
    /** 动态服务注入：服务就绪时回调（子上下文等待，不阻塞本插件其余面）。webServer 面用。 */
    inject(names: string[], callback: (scope: unknown) => void): unknown
  }
}

// 注（v0.3.1）：CommandDefinitionId / ToolCallId 改为本地恒等构造器（glue/brand.ts）——
// 打包版宿主 exports 白名单未暴露 brand 子路径（@deepseek-ai/dsh-commands/brand 已移除），
// 运行时导入会 ERR_PACKAGE_PATH_NOT_EXPORTED；故不再声明/导入这两个宿主模块。

declare module '@deepseek-ai/dsh-mcp-client' {
  const plugin: { name: string; inject: string[]; apply: (ctx: unknown, config: unknown) => void }
  export default plugin
  export const name: string
  export const inject: string[]
  export function apply(ctx: unknown, config: unknown): void
}