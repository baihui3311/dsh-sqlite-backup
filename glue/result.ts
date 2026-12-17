// 纯函数：glue 内部调用的结果取数与卡片投影决策（B-1 / S-4）。
// 不依赖宿主包，可被集成测试直接导入验证。

export interface ContentBlockLike {
  type?: string
  text?: string
  [k: string]: unknown
}

export interface ExecResultLike {
  isError?: boolean
  value?: unknown
  content?: ContentBlockLike[]
}

/** glue 自身发起的工具调用 callId 前缀：post-execute 钩子据此跳过自我投影（B-1）。 */
export const GLUE_CALL_PREFIX = 'sqlite-backup-'

export function isOwnCall(exec: { callId?: string }): boolean {
  return typeof exec.callId === 'string' && exec.callId.startsWith(GLUE_CALL_PREFIX)
}

/** B-1：优先从程序化 value（宿主 accept+content 投影保留原始 MCP 返回）取 JSON；
 *  value.content 为 MCP 原始文本块数组。仅当 value 不可用时回退 content 文本。
 *  W7：宿主对 isError 结果文本加 "Error: " 前缀（JSON 本体完整）——剥掉标记恢复结构化错误语义，
 *  业务错误（如 scan_not_found）不再被包成 parse_error；isError 且非 JSON 时归一 tool_error。 */
export function extractToolJson(result: ExecResultLike): Record<string, unknown> {
  const valueBlocks = (result.value as { content?: ContentBlockLike[] } | undefined)?.content
  const blocks = Array.isArray(valueBlocks) ? valueBlocks : result.content
  const text = (blocks ?? []).map((b) => (typeof b?.text === 'string' ? b.text : '')).join('')
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    /* fall through */
  }
  if (text.startsWith('Error: ')) {
    try {
      return JSON.parse(text.slice(7)) as Record<string, unknown>
    } catch {
      /* fall through */
    }
  }
  if (result.isError) return { ok: false, error: { code: 'tool_error', message: text.slice(0, 200) || '工具执行失败' } }
  return { ok: false, error: { code: 'parse_error', message: text || '工具无文本结果' } }
}

/** S-4：附加式投影——保留原始 JSON 文本块（模型取数不退化），卡片追加在后供人阅读。 */
export function additiveContent(original: ContentBlockLike[] | undefined, card: string): ContentBlockLike[] {
  return [...(original ?? []), { type: 'text', text: card }]
}