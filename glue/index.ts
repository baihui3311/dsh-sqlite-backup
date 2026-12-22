import { fileURLToPath } from 'node:url'
import type { Context, CommandInvocation, CommandResult, PostToolDecision, PostToolExec } from '@deepseek-ai/cordis'
import { CommandDefinitionId, ToolCallId } from './brand.js'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { formatCard } from './cards.js'
import { GLUE_CALL_PREFIX, isOwnCall, extractToolJson, additiveContent } from './result.js'
import { executeHostTool } from './host-tool.js'
import { stdioChildEnvInjection } from './stdio-env.js'
import { setupWebPanel, createPanelCallTool } from './web.js'

export const name = 'dsh-sqlite-backup'
export const inject = ['commands', 'tools']

const PREFIX = 'mcp__sqlite_backup__'

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** 经宿主工具运行时调用 MCP 工具，解析 JSON 结果。
 *  B-1：读程序化 value（宿主 accept+content 投影保留原始 MCP 返回），不读可能被卡片替换的 content。 */
async function callTool(ctx: Context, tool: string, args: Record<string, unknown>, inv?: CommandInvocation): Promise<Record<string, unknown>> {
  // v0.3.3：形态自适应（monorepo 单调用 / 打包版 batch，见 glue/host-tool.ts）
  const result = await executeHostTool(ctx, {
    callId: ToolCallId(`${GLUE_CALL_PREFIX}${tool}-${Date.now()}`) as unknown as string,
    name: `${PREFIX}${tool}`,
    args,
    agent: inv?.agent,
    signal: inv?.signal,
  })
  return extractToolJson(result)
}

function ok(text: string): CommandResult {
  return { kind: 'success', text }
}
function fail(text: string): CommandResult {
  return { kind: 'error', text }
}

async function overview(ctx: Context, inv: CommandInvocation): Promise<CommandResult> {
  const tasks = await callTool(ctx, 'list_tasks', { include_disabled: true }, inv)
  const hist = await callTool(ctx, 'list_history', { page_size: 5 }, inv)
  const dbs = await callTool(ctx, 'list_databases', { page_size: 1 }, inv)
  const taskItems = (tasks.items ?? []) as Array<Record<string, unknown>>
  const histItems = (hist.items ?? []) as Array<Record<string, unknown>>
  const lines = ['📦 SQLite 备份总览', `扫描缓存：${dbs.total ?? 0} 个数据库 · 任务：${taskItems.length} 个`]
  const unbound = taskItems.filter((t) => t.enabled && !t.host_schedule_id)
  if (unbound.length) lines.push(`⚠ ${unbound.length} 个启用任务定时未绑定`)
  if (histItems.length) {
    const last = histItems[0]
    lines.push(`最近备份：${last.started_at} [${last.status}] ✓${last.ok_count} ✗${last.fail_count}`)
    const failed = histItems.filter((h) => h.status === 'failed' || h.status === 'partial')
    if (failed.length) lines.push(`⚠ 近期失败/部分成功 ${failed.length} 次，建议 /backup history 查看`)
  } else {
    lines.push('尚无备份历史')
  }
  lines.push('命令：/backup scan [full] · list [关键词] · new · run <task> · history [task] · restore · settings')
  return ok(lines.join('\n'))
}

async function scanCmd(ctx: Context, inv: CommandInvocation, full: boolean): Promise<CommandResult> {
  const start = await callTool(ctx, 'scan_start', { mode: full ? 'full' : 'incremental' }, inv)
  if (start.ok === false) return fail(`扫描启动失败：${(start.error as Record<string, string>)?.message}`)
  const scanId = start.scan_id as string
  let last: Record<string, unknown> = start
  for (let i = 0; i < 8; i++) {
    await sleep(800)
    last = await callTool(ctx, 'scan_status', { scan_id: scanId }, inv)
    if (last.status !== 'running') break
  }
  const card = formatCard('scan_status', last)
  return ok(`${card ?? JSON.stringify(last)}\nscan_id=${scanId}（未完成可继续用 scan_status 轮询）`)
}

async function listCmd(ctx: Context, inv: CommandInvocation, query?: string): Promise<CommandResult> {
  const r = await callTool(ctx, 'list_databases', query ? { query } : {}, inv)
  return ok(formatCard('list_databases', r) ?? JSON.stringify(r))
}

async function newCmd(ctx: Context, inv: CommandInvocation): Promise<CommandResult> {
  const dbs = await callTool(ctx, 'list_databases', { status: 'ok', page_size: 20 }, inv)
  const card = formatCard('list_databases', dbs)
  return ok(
    [
      '🆕 新建备份任务（引导式，由模型多轮完成）',
      card ?? '',
      '流程：勾选 db_ids → 指定 target_dir 与 schedule → create_task → 宿主 schedule_create → update_task 回填 host_schedule_id。',
      '请告诉我要备份哪些库、目标目录与周期（daily/weekly/every/cron）。',
    ].join('\n'),
  )
}

async function runCmd(ctx: Context, inv: CommandInvocation, taskArg: string): Promise<CommandResult> {
  if (!taskArg) return fail('用法：/backup run <task_id 或任务名>')
  const tasks = await callTool(ctx, 'list_tasks', { include_disabled: true }, inv)
  const items = (tasks.items ?? []) as Array<Record<string, unknown>>
  const match = items.find((t) => t.task_id === taskArg || t.name === taskArg)
  if (!match) return fail(`未找到任务：${taskArg}`)
  const start = await callTool(ctx, 'run_backup_now', { task_id: match.task_id }, inv)
  if (start.ok === false) return fail(`备份启动失败：${(start.error as Record<string, string>)?.message}`)
  const runId = start.run_id as string
  let last: Record<string, unknown> = start
  for (let i = 0; i < 8; i++) {
    await sleep(800)
    last = await callTool(ctx, 'run_status', { run_id: runId }, inv)
    if (last.status !== 'running') break
  }
  return ok(`${formatCard('run_status', last) ?? JSON.stringify(last)}\nrun_id=${runId}`)
}

async function historyCmd(ctx: Context, inv: CommandInvocation, taskArg?: string): Promise<CommandResult> {
  const args: Record<string, unknown> = { page_size: 20 }
  if (taskArg) {
    const tasks = await callTool(ctx, 'list_tasks', { include_disabled: true }, inv)
    const items = (tasks.items ?? []) as Array<Record<string, unknown>>
    const match = items.find((t) => t.task_id === taskArg || t.name === taskArg)
    if (match) args.task_id = match.task_id
  }
  const r = await callTool(ctx, 'list_history', args, inv)
  return ok(formatCard('list_history', r) ?? JSON.stringify(r))
}

async function restoreCmd(ctx: Context, inv: CommandInvocation): Promise<CommandResult> {
  const r = await callTool(ctx, 'list_backups', { page_size: 15, reconcile: true }, inv)
  const card = formatCard('list_backups', r)
  return ok(
    [
      '🛟 恢复备份（引导式，两段式安全流程）',
      card ?? '',
      '流程：选 backup_id 与 target（original 或新绝对路径）→ restore_backup 生成 plan → 经宿主 ask_user_question 确认 → 携 confirm_token 执行。',
      '请告诉我要恢复哪个备份、恢复到原路径还是新路径。',
    ].join('\n'),
  )
}

async function settingsCmd(ctx: Context, inv: CommandInvocation): Promise<CommandResult> {
  const s = await callTool(ctx, 'plugin_settings', { action: 'get' }, inv)
  const c = await callTool(ctx, 'scan_config', { action: 'get' }, inv)
  const cfg = (c.config ?? {}) as Record<string, unknown>
  const roots = (cfg.roots as string[]) ?? []
  const lines = [formatCard('plugin_settings', s) ?? JSON.stringify(s), `扫描根：${roots.length ? roots.join(', ') : '全部本地固定盘'}`, `排除 ${(cfg.excludes as string[])?.length ?? 0} 项 · deep_scan=${cfg.deep_scan}`]
  return ok(lines.join('\n'))
}

async function dispatch(ctx: Context, inv: CommandInvocation): Promise<CommandResult> {
  const raw = (inv.rawInput ?? '').trim()
  const [sub, ...rest] = raw.split(/\s+/)
  const arg = rest.join(' ')
  try {
    switch ((sub ?? '').toLowerCase()) {
      case '':
        return await overview(ctx, inv)
      case 'scan':
        return await scanCmd(ctx, inv, arg.toLowerCase() === 'full')
      case 'list':
        return await listCmd(ctx, inv, arg || undefined)
      case 'new':
        return await newCmd(ctx, inv)
      case 'run':
        return await runCmd(ctx, inv, arg)
      case 'history':
        return await historyCmd(ctx, inv, arg || undefined)
      case 'restore':
        return await restoreCmd(ctx, inv)
      case 'settings':
        return await settingsCmd(ctx, inv)
      default:
        return fail(`未知子命令：${sub}。可用：scan/list/new/run/history/restore/settings`)
    }
  } catch (e) {
    return fail(`命令执行异常：${String((e as Error)?.message ?? e)}`)
  }
}

export function apply(ctx: Context): void {
  // 1. 程序化挂载 MCP stdio 条目（import.meta.url 解析已安装包内 dist/server.mjs）
  const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url))
  const env: Record<string, string> = {}
  if (process.env.SQLITE_BACKUP_HOME) env.SQLITE_BACKUP_HOME = process.env.SQLITE_BACKUP_HOME
  // v0.3.3 追加固化：打包桌面版的 node 即 Electron exe——Electron 家族形态显式注入
  // ELECTRON_RUN_AS_NODE=1，保证 server.mjs 始终以 Node 模式运行（正常装配下该键已由
  // 宿主内核环境继承，此处幂等注入；纯 Node 宿主不注入，行为不变）。
  Object.assign(env, stdioChildEnvInjection(process.env, process.versions))
  ctx.plugin(McpClient, {
    serverName: 'sqlite_backup',
    transport: 'stdio',
    command: process.execPath,
    args: [serverPath],
    env,
    failOnStartupError: true,
    toolCallTimeoutMs: 60000,
  })

  // 2. /backup 命令族 + post-execute 富渲染（生命周期：先 drain 再注册）
  ctx.effect(function* () {
    const active: Array<Promise<unknown>> = []
    yield async () => {
      await Promise.allSettled(active)
    }
    const disposeCmd = ctx.commands.register({
      definitionId: CommandDefinitionId('dsh-sqlite-backup'),
      name: 'backup',
      description: 'SQLite 本机扫描与定时备份：/backup [scan|list|new|run|history|restore|settings]',
      handler: (inv: CommandInvocation) => {
        const p = dispatch(ctx, inv)
        active.push(p)
        return p
      },
    })
    const disposeHook = ctx.on('tools/post-execute', (async (exec: PostToolExec, result: { isError: boolean; content?: Array<{ type: string; text?: string }> }, next: () => Promise<PostToolDecision>) => {
      const decision = await next()
      if (decision.kind !== 'accept') return decision
      // B-1：glue 自身发起的调用不投影（命令处理器依赖原始 JSON；双保险，callTool 也已改读 value）
      if (isOwnCall(exec)) return decision
      if (!exec.name.startsWith(PREFIX) || result.isError) return decision
      const tool = exec.name.slice(PREFIX.length)
      const text = result.content?.map((b) => (typeof b.text === 'string' ? b.text : '')).join('') ?? ''
      let data: Record<string, unknown>
      try {
        data = JSON.parse(text) as Record<string, unknown>
      } catch {
        return decision
      }
      const card = formatCard(tool, data)
      if (!card) return decision
      // S-4：附加式投影——保留原始 JSON 文本块（宿主 accept+content 分支保留 value，模型取数不退化），卡片追加供人阅读
      const base = (decision as { content?: Array<{ type: string; text?: string }> }).content ?? result.content
      return { kind: 'accept', content: additiveContent(base, card) }
    }) as never)
    yield () => {
      disposeCmd()
      disposeHook()
    }
  }, 'dsh-sqlite-backup lifecycle')

  // 3. （v0.2.0）Web 面板同源路由：宿主既有 webServer 上注册 /sqlite-backup/api/*，
  //    经 createPanelCallTool 转发既有 19 工具；webServer 缺失时面板面静默缺席，命令面不受影响。
  //    W1：面板路径不复用命令面 callTool（其 signal 取自 inv，面板无 inv 会传 undefined，
  //    宿主 execute 直接解引用 .aborted → TypeError）；createPanelCallTool 每请求自建 AbortSignal。
  setupWebPanel(ctx, createPanelCallTool((input) => executeHostTool(ctx, {
    callId: input.callId,
    name: input.name,
    args: input.arguments,
    signal: input.signal,
  }), ToolCallId))
}