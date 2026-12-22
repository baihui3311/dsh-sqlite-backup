// 宿主工具执行形态自适应（v0.3.3，真机复现发现的第二处打包形态差异）。
// 开发 monorepo 宿主（0.2.x）：ctx.tools.execute(exec) 单调用形态
//   { callId, name, arguments: 对象, agent?, signal } → Promise<ToolExecutionResult>；
// 打包版宿主（0.3.0-rc.x）：batch 形态
//   { calls: [{ id, name, arguments: JSON 字符串 }], signal, agent? } → { results: [{ callId, result }] }，
//   单调用形态会抛 ToolBatchExecutionError（cause=TypeError: Cannot read properties of undefined (reading 'map')，
//   executeToolBatch 解构 input.calls）。
// 形态探测：打包版 ToolsService 独有 selectRoot 方法（monorepo 版无）→ typeof 检查，读取失败保守回退 single。
// 单调用结果从 batch outcomes 提取（results[0].result：{ content, isError, value? }），对上层调用方透明。

import type { Context, ToolExecutionResult } from '@deepseek-ai/cordis'
import type { ExecResultLike } from './result.js'

export interface HostToolCall {
  callId: string
  name: string
  args: Record<string, unknown>
  signal?: AbortSignal
  agent?: unknown
}

/** 探测宿主 tools.execute 的输入形态：'batch'（打包版）| 'single'（monorepo 版）。 */
export function detectExecuteShape(ctx: Context): 'batch' | 'single' {
  try {
    const tools = ctx.tools as { selectRoot?: unknown }
    return typeof tools?.selectRoot === 'function' ? 'batch' : 'single'
  } catch {
    return 'single'
  }
}

/** 执行一个宿主工具调用（形态自适应），返回与两版宿主对齐的 ExecResultLike。 */
export async function executeHostTool(ctx: Context, call: HostToolCall): Promise<ExecResultLike> {
  const shape = detectExecuteShape(ctx)
  if (shape === 'single') {
    return (await ctx.tools.execute({
      callId: call.callId,
      name: call.name,
      arguments: call.args,
      ...(call.agent === undefined ? {} : { agent: call.agent }),
      signal: call.signal,
    })) as unknown as ExecResultLike
  }
  // batch 形态（打包版）：arguments 为 JSON 字符串；无 agent 时不带该键（宿主按 undefined 跳过）
  const outcome = (await ctx.tools.execute({
    calls: [{ id: call.callId, name: call.name, arguments: JSON.stringify(call.args) }],
    ...(call.agent === undefined ? {} : { agent: call.agent }),
    signal: call.signal,
  })) as unknown as { results?: Array<{ callId?: string; result?: ExecResultLike }> }
  const one = outcome?.results?.[0]?.result
  if (!one) {
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: 'tool_error', message: '宿主工具批量执行无结果' } }) }] }
  }
  return { isError: one.isError === true, value: one.value, content: one.content } as ExecResultLike
}

/** 类型占位：宿主 ToolExecutionResult 已在 host.d.ts 声明（此导入仅为类型引用保持）。 */
export type { ToolExecutionResult }
