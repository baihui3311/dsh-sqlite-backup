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
  // MCP 桥接工具的 value 为 McpResult：{ content: JsonValue[]（原始 MCP 文本块）, structuredContent? }。
  // accept+content 投影仅替换 content、保留 value（宿主 core/tools postExecute 已核实）。
  export type ToolExecutionResult =
    | { isError: false; value: unknown; content: ContentBlock[]; meta?: unknown }
    | { isError: true; value?: unknown; content?: ContentBlock[]; error?: unknown }
  export interface ToolsService {
    execute(input: ToolExecutionInput): Promise<ToolExecutionResult>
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

declare module '@deepseek-ai/dsh-commands/brand' {
  export function CommandDefinitionId(id: string): string
}

declare module '@deepseek-ai/dsh-llm' {
  export function ToolCallId(id: string): string
}

declare module '@deepseek-ai/dsh-mcp-client' {
  const plugin: { name: string; inject: string[]; apply: (ctx: unknown, config: unknown) => void }
  export default plugin
  export const name: string
  export const inject: string[]
  export function apply(ctx: unknown, config: unknown): void
}