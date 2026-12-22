// Web 面板同源路由（功能稿 v3 §14，候选 C）：宿主既有 webServer 上注册 /sqlite-backup/* 前缀路由，
// 同源校验 + capability token 校验 + 工具名/入参白名单，复用 glue callTool() 转发到既有 20 工具（v3.1 +scan_cancel）。
// v3.1 §15.2：另有本地辅助 op browse_dirs（只读目录列举，不进工具面、不触 meta.db）。
// 零新监听端口、零新进程；glue 不直连 meta.db（单写入者原则不变）。
// 纯函数层（handleApi/checkSameOrigin/tokenInjection/browseDirs）不依赖宿主包，可被集成测试直接导入。

import { randomBytes, timingSafeEqual, createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { GLUE_CALL_PREFIX, extractToolJson, type ExecResultLike } from './result.js'

/** 宿主 webServer 前缀路由路径（绝对 pathname、无尾斜杠；勿与 m10/ 或宿主既有路由重叠）。 */
export const ROUTE_PATH = '/sqlite-backup'
/** 面板请求回传 capability token 的请求头（小写比对）。 */
export const TOKEN_HEADER = 'x-sqlite-backup-token'
/** index-inject 下发 token 的 globalThis 属性名。 */
export const TOKEN_GLOBAL = '__SQLITE_BACKUP_TOKEN__'
/** v0.3.3 cookie 通道：auth 端点下发的 HttpOnly 同源 cookie（送达不再依赖宿主 index 注入）。
 *  动机：宿主注入机制两次形态演化踩坑（exports、emit receiver 过滤）；cookie 由面板路由自行下发，
 *  宿主无论怎么演化都不受影响。index-inject 通道保留（双通道并行）。 */
export const TOKEN_COOKIE = 'sqlite_backup_token'
/** cookie Max-Age（7 天；token 实际随宿主重启轮换，页面每次加载经 auth 刷新 cookie）。 */
const TOKEN_COOKIE_MAX_AGE = 7 * 24 * 3600

/** op 白名单：op 名 = 工具名；每个 op 只透传该工具 inputSchema 声明的参数键。
 *  白名单外的工具名/参数一律拒绝——防面板端点沦为任意 MCP 工具代理（§14.9 第 3 条）。 */
export const API_OPS: Readonly<Record<string, readonly string[]>> = {
  scan_config: ['action', 'roots', 'excludes', 'deep_scan', 'include_removable', 'include_network'],
  scan_start: ['mode', 'roots'],
  scan_status: ['scan_id'],
  scan_cancel: ['scan_id'],
  list_databases: ['query', 'status', 'has_wal', 'min_size', 'page', 'page_size'],
  database_info: ['db_id'],
  create_task: ['name', 'db_ids', 'target_dir', 'schedule', 'options', 'retention', 'enabled'],
  list_tasks: ['include_disabled', 'page'],
  task_info: ['task_id'],
  update_task: ['task_id', 'name', 'db_ids', 'target_dir', 'schedule', 'options', 'retention', 'enabled', 'host_schedule_id'],
  delete_task: ['task_id'],
  run_backup_now: ['task_id', 'db_ids', 'target_dir', 'options', 'trigger'],
  run_status: ['run_id'],
  list_history: ['task_id', 'db_id', 'status', 'trigger', 'since', 'until', 'page'],
  list_backups: ['db_id', 'task_id', 'page', 'reconcile'],
  verify_backup: ['backup_id', 'level'],
  prune_backups: ['task_id', 'dry_run'],
  restore_backup: ['backup_id', 'target', 'confirm_token'],
  restore_status: ['restore_id'],
  plugin_settings: ['action', 'max_concurrent_db_backups', 'default_options', 'default_retention', 'log_retention_days'],
}

/** v3.1 §15.2：本地辅助 op（不进 MCP 工具面，server.mjs 零改动、不触 meta.db）。
 *  browse_dirs 只读目录列举，复用同源 + token + 参数白名单通道；登记仍走 scan_config set。 */
export const LOCAL_OPS: Readonly<Record<string, readonly string[]>> = {
  browse_dirs: ['path'],
}

export interface ApiRequest {
  method: string
  /** 完整 pathname，如 /sqlite-backup/api/list_tasks */
  pathname: string
  headers: Record<string, string | string[] | undefined>
  /** 已解析的 JSON body（无 body 时为 undefined）。 */
  body: unknown
}

export interface ApiDeps {
  token: string
  /** webServer.getOrigin()——宿主回环 origin（bind 前可能抛错，按拒绝处理）。 */
  getOrigin: () => string
  callTool: (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>
  /** 本地 op browse_dirs 的 handler（缺省时该 op 显式 502，不静默）。 */
  browseDirs?: (path?: string) => Promise<Record<string, unknown>>
}

/** 宿主工具运行时的 execute 入参形状（core/tools ToolExecutionInput 的本期子集）。
 *  W1：宿主契约 signal 必传且直接解引用 .aborted（core/tools/src/index.ts L352/785/1554），
 *  传 undefined 会 TypeError → 面板全部 API 502。 */
export interface PanelExecuteInput {
  callId: string
  name: string
  arguments: Record<string, unknown>
  signal: AbortSignal
}

const TOOL_PREFIX = 'mcp__sqlite_backup__'

/** 面板路径专用 callTool 工厂：每次调用构造真实 AbortSignal（请求断连 signal 优先，
 *  缺省自建 AbortController），绝不向宿主 execute 传 undefined signal（W1）。
 *  callId 沿用 GLUE_CALL_PREFIX，post-execute 钩子照旧跳过自我投影（B-1 不受影响）。
 *  execute/brandCallId 注入，集成测试可通过 mock execute 锁定 signal 契约。 */
export function createPanelCallTool(
  execute: (input: PanelExecuteInput) => Promise<ExecResultLike>,
  brandCallId: (id: string) => string = (id) => id,
): (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>> {
  return async (tool, args, signal) => {
    const result = await execute({
      callId: brandCallId(`${GLUE_CALL_PREFIX}${tool}-${Date.now()}`),
      name: `${TOOL_PREFIX}${tool}`,
      arguments: args,
      signal: signal ?? new AbortController().signal,
    })
    return extractToolJson(result)
  }
}

export interface ApiResponse {
  status: number
  json: Record<string, unknown>
  /** 附加响应头（auth 端点的 Set-Cookie 等）。 */
  headers?: Record<string, string>
}

function header(req: ApiRequest, name: string): string | undefined {
  const v = req.headers[name]
  return Array.isArray(v) ? v[0] : v
}

function fail(status: number, code: string, message: string): ApiResponse {
  return { status, json: { ok: false, error: { code, message } } }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/** Origin 允许集：严格等于 getOrigin()，或同端口同协议的回环别名（localhost ↔ 127.0.0.1）。
 *  DNS rebinding 页面的 Origin 主机名非回环字面量，一律拒绝。 */
function originAllowed(origin: string, expected: string): boolean {
  if (origin === expected) return true
  try {
    const a = new URL(origin)
    const b = new URL(expected)
    const port = (u: URL): string => u.port || (u.protocol === 'https:' ? '443' : '80')
    return a.protocol === b.protocol && port(a) === port(b) && LOOPBACK_HOSTS.has(a.hostname) && LOOPBACK_HOSTS.has(b.hostname)
  } catch {
    return false
  }
}

/** 同源校验（§14.4 第 2 条）：Sec-Fetch-Site 非 same-origin 直接拒；
 *  Origin 存在时必须落在允许集（即使 Sec-Fetch-Site 声称 same-origin——防 DNS rebinding）；
 *  无 Origin 时回退 Referer；三者皆无（本机非浏览器客户端）放行，仍须过 token。 */
export function checkSameOrigin(req: ApiRequest, getOrigin: () => string): boolean {
  const site = header(req, 'sec-fetch-site')
  if (site !== undefined && site !== 'same-origin') return false
  let expected: string
  try {
    expected = getOrigin()
  } catch {
    return false
  }
  const origin = header(req, 'origin')
  if (origin !== undefined) return originAllowed(origin, expected)
  const referer = header(req, 'referer')
  if (referer !== undefined) {
    try {
      return originAllowed(new URL(referer).origin, expected)
    } catch {
      return false
    }
  }
  return true
}

/** 恒时比较 token（sha256 归一长度后 timingSafeEqual）。 */
function tokenEquals(got: string, token: string): boolean {
  const a = createHash('sha256').update(got).digest()
  const b = createHash('sha256').update(token).digest()
  return timingSafeEqual(a, b)
}

/** capability token 校验（v0.3.3 双通道）：请求头 `X-SQLite-Backup-Token` 或同源 HttpOnly cookie
 *  （auth 端点下发）任一命中即可；比较均为恒时。缺失/不符 → false。 */
export function checkToken(req: ApiRequest, token: string): boolean {
  const got = header(req, TOKEN_HEADER)
  if (typeof got === 'string' && got !== '' && tokenEquals(got, token)) return true
  const cookie = header(req, 'cookie')
  if (typeof cookie !== 'string' || cookie === '') return false
  for (const pair of cookie.split(';')) {
    const eq = pair.indexOf('=')
    if (eq === -1) continue
    const name = pair.slice(0, eq).trim()
    if (name !== TOKEN_COOKIE) continue
    const value = pair.slice(eq + 1).trim()
    if (value === '') return false
    return tokenEquals(value, token)
  }
  return false
}

/** 请求作用域 API 分发：方法/同源/token/op 白名单/参数白名单 → callTool。
 *  signal 为请求作用域取消信号（浏览器断连时 abort），透传给工具调用。 */
export async function handleApi(req: ApiRequest, deps: ApiDeps, signal?: AbortSignal): Promise<ApiResponse> {
  // v0.3.3 auth 端点：同源 GET 即下发 capability token cookie（HttpOnly + SameSite=Lax + Path 限定插件前缀）；
  // 该端点本身不要求 token（它是令牌送达通道），同源校验前置（CSRF 防护与 API 一致）。
  if (req.pathname === `${ROUTE_PATH}/auth`) {
    if (req.method !== 'GET') return fail(405, 'method_not_allowed', '仅接受 GET')
    if (!checkSameOrigin(req, deps.getOrigin)) return fail(403, 'cross_origin_rejected', '跨源请求被拒绝')
    const cookie = `${TOKEN_COOKIE}=${deps.token}; HttpOnly; SameSite=Lax; Path=${ROUTE_PATH}; Max-Age=${TOKEN_COOKIE_MAX_AGE}`
    return { status: 200, json: { ok: true }, headers: { 'set-cookie': cookie } }
  }
  if (req.method !== 'POST') return fail(405, 'method_not_allowed', '仅接受 POST')
  if (!checkSameOrigin(req, deps.getOrigin)) return fail(403, 'cross_origin_rejected', '跨源请求被拒绝')
  if (!checkToken(req, deps.token)) return fail(401, 'invalid_token', 'capability token 缺失或不符')
  const prefix = `${ROUTE_PATH}/api/`
  if (!req.pathname.startsWith(prefix)) return fail(404, 'not_found', '未知路径')
  const op = req.pathname.slice(prefix.length)
  const isLocal = Object.prototype.hasOwnProperty.call(LOCAL_OPS, op)
  const allowed = Object.prototype.hasOwnProperty.call(API_OPS, op) ? API_OPS[op] : isLocal ? LOCAL_OPS[op] : undefined
  if (!allowed) return fail(404, 'unknown_op', `白名单外的操作：${op.slice(0, 64)}`)
  const body = req.body === undefined ? {} : req.body
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return fail(400, 'bad_body', 'body 必须为 JSON 对象')
  const args: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (!allowed.includes(k)) return fail(400, 'forbidden_param', `白名单外的参数：${k.slice(0, 64)}`)
    args[k] = v
  }
  try {
    let data: Record<string, unknown>
    if (isLocal) {
      if (!deps.browseDirs) return fail(502, 'backend_unavailable', '本地目录列举不可用')
      // V-1：非字符串 path 显式 400 bad_path（与 browseDirs 内部守卫同口径），不再静默转 undefined 回盘根列表
      if (args.path !== undefined && typeof args.path !== 'string') return fail(400, 'bad_path', 'path 必须为字符串')
      data = await deps.browseDirs(args.path as string | undefined)
    } else {
      data = await deps.callTool(op, args, signal)
    }
    return { status: 200, json: data }
  } catch (e) {
    // stdio server 掉线等后端故障：显式「后端不可用」，不静默、不回堆栈（§14.4 第 5 条）
    const message = String((e as Error)?.message ?? e).slice(0, 200)
    return fail(502, 'backend_unavailable', `后端不可用：${message}`)
  }
}

// ---------- v3.1 §15.2：本地辅助 op browse_dirs（只读目录列举，不触 meta.db、无任何写操作） ----------

const execFileAsync = promisify(execFile)
const BROWSE_MAX_DIRS = 500
const BROWSE_TIMEOUT_MS = 5000
const BROWSE_BLACKLIST = new Set(['$recycle.bin', 'system volume information'])

function browseFail(code: string, message: string): Record<string, unknown> {
  return { ok: false, error: { code, message } }
}

/** 与 util.normalizePath 同口径（斜杠归一、组件尾点/空格剥除、resolve 绝对化消解 ..）；
 *  保留大小写供展示与登记（扫描/恢复侧会再做小写归一比对）。 */
function normalizeBrowsePath(p: string): string {
  const s = p.trim().replace(/\//g, '\\')
  const stripped = s
    .split('\\')
    .map((c, i) => (i === 0 || c === '.' || c === '..' ? c : c.replace(/[. ]+$/g, '')))
    .join('\\')
  return path.resolve(stripped).replace(/\//g, '\\')
}

/** 本地固定盘根（WMI DriveType=3，异步 execFile + 15s 超时；失败回退 A–Z 盘符探测，S-6 口径）。 */
async function fixedDriveRoots(): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | Select-Object -ExpandProperty DeviceID'],
      { timeout: 15000, windowsHide: true },
    )
    const drives = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => /^[A-Za-z]:$/.test(s))
      .map((d) => `${d}\\`)
    if (drives.length > 0) return drives
  } catch {
    /* fall through */
  }
  const letters = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i))
  const found = await Promise.all(
    letters.map(async (l) => {
      try {
        const st = await fs.stat(`${l}:\\`)
        return st.isDirectory() ? `${l}:\\` : null
      } catch {
        return null
      }
    }),
  )
  return found.filter((x): x is string => x !== null)
}

/** browse_dirs：缺省 → 固定盘根列表；给定 path → 单级子目录列举（≤500 条、5s 超时、
 *  拒相对/UNC/设备路径、黑名单 $Recycle.Bin/System Volume Information、跳过 reparse、隐藏目录不过滤）。
 *  只返回 name/path，不 stat 大小/mtime、不读文件内容——不得沦为通用 fs 探针（§15.6 第 5 条）。 */
export async function browseDirs(inputPath?: string): Promise<Record<string, unknown>> {
  if (inputPath === undefined || inputPath === '') {
    const drives = await fixedDriveRoots()
    return { ok: true, path: null, parent: null, dirs: drives.map((d) => ({ name: d.replace(/\\$/, ''), path: d })), truncated: false }
  }
  if (typeof inputPath !== 'string') return browseFail('bad_path', 'path 必须为字符串')
  const raw = inputPath.trim().replace(/\//g, '\\')
  if (raw.startsWith('\\\\')) return browseFail('bad_path', '禁止 UNC/设备路径（\\\\server、\\\\.\\、\\\\?\\）')
  if (!path.isAbsolute(raw)) return browseFail('bad_path', 'path 必须为绝对路径')
  const dir = normalizeBrowsePath(raw)
  if (dir.startsWith('\\\\')) return browseFail('bad_path', '禁止 UNC/设备路径')
  let st
  try {
    st = await fs.stat(dir)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return browseFail('dir_not_found', `目录不存在：${dir}`)
    return browseFail('dir_unreadable', `无法访问目录：${code ?? '未知错误'}`)
  }
  if (!st.isDirectory()) return browseFail('not_a_directory', `不是目录：${dir}`)
  let entries
  try {
    entries = await Promise.race([
      fs.readdir(dir, { withFileTypes: true }),
      new Promise<never>((_, rej) => {
        setTimeout(() => rej({ code: 'browse_timeout' }), BROWSE_TIMEOUT_MS).unref()
      }),
    ])
  } catch (e) {
    if ((e as { code?: string })?.code === 'browse_timeout') return browseFail('dir_unreadable', '目录列举超时（5 秒上限）')
    return browseFail('dir_unreadable', `无法读取目录：${(e as NodeJS.ErrnoException)?.code ?? '未知错误'}`)
  }
  // Dirent.isDirectory() 对符号链接/junction（reparse）为 false → 天然跳过，与扫描防环一致
  const names = entries
    .filter((en) => en.isDirectory() && !BROWSE_BLACKLIST.has(en.name.toLowerCase()))
    .map((en) => en.name)
    .sort((a, b) => a.localeCompare(b))
  const truncated = names.length > BROWSE_MAX_DIRS
  const dirs = names.slice(0, BROWSE_MAX_DIRS).map((name) => ({ name, path: path.join(dir, name) }))
  const parentDir = path.dirname(dir)
  return { ok: true, path: dir, parent: parentDir === dir ? null : parentDir, dirs, truncated }
}

const MAX_BODY_BYTES = 64 * 1024
/** W-2：请求体读取总时长上限——慢速/超大 body 超时销毁请求，不长期占用读取。 */
const BODY_READ_TIMEOUT_MS = 15000

/** node:http 适配器：读 body（64KB 上限 + 15s 总时长上限）→ handleApi → JSON 响应。不发放任何 CORS 头。
 *  W1：每请求独立 AbortController，浏览器提前断连（响应未写完即 close）时 abort，级联取消工具调用。 */
export function createWebHandler(deps: ApiDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const ac = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) ac.abort()
    })
    const chunks: Buffer[] = []
    let size = 0
    let overflow = false
    let readTimedOut = false
    const readTimer = setTimeout(() => {
      readTimedOut = true
      req.destroy()
    }, BODY_READ_TIMEOUT_MS)
    try {
      for await (const chunk of req) {
        size += (chunk as Buffer).length
        if (size > MAX_BODY_BYTES) {
          // 超限后丢弃余量但仍读完请求体，保证 413 响应能完整写出（读时长上限兜底）
          overflow = true
          continue
        }
        chunks.push(chunk as Buffer)
      }
    } catch (e) {
      if (!readTimedOut) throw e
    } finally {
      clearTimeout(readTimer)
    }
    // 整体拼接后再解码，避免多字节 UTF-8 字符被 chunk 边界截断
    const raw = Buffer.concat(chunks).toString('utf8')
    let body: unknown
    let parseFailed = false
    if (raw.trim() !== '') {
      try {
        body = JSON.parse(raw)
      } catch {
        parseFailed = true
      }
    }
    let out: ApiResponse
    if (readTimedOut) out = fail(408, 'body_timeout', '请求体读取超时（15 秒上限）')
    else if (overflow) out = fail(413, 'body_too_large', '请求体超出 64KB 上限')
    else if (parseFailed) out = fail(400, 'bad_json', '请求体不是合法 JSON')
    else {
      const pathname = new URL(req.url ?? '/', 'http://x').pathname
      out = await handleApi({ method: req.method ?? 'GET', pathname, headers: req.headers, body }, deps, ac.signal)
    }
    if (res.destroyed || res.headersSent) return
    const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...out.headers }
    res.writeHead(out.status, headers)
    res.end(JSON.stringify(out.json))
  }
}

/** index-inject 行：global 行渲染在 head、先于一切模块脚本（webserver/injections.ts 已核实）。 */
export function tokenInjection(token: string): { kind: 'global'; name: string; value: string } {
  return { kind: 'global', name: TOKEN_GLOBAL, value: token }
}

interface WebServerLike {
  register(route: { kind: 'prefix' | 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }): () => void
  getOrigin(): string
}

/** glue apply 内增量初始化 Web 面板面（§14.6）：
 *  - capability token 每次宿主启动（apply）随机生成，经 webserver/index-inject 下发；
 *  - ctx.inject(['webServer']) 即时回调 + 3s 轮询兜底（M10 实测三次启动一次不触发回调），
 *    5 分钟窗口，注册成功即停；幂等；注册失败（路径冲突等）捕获降级，不拖垮命令面；
 *    W-1：连续 3 次注册抛错视为永久失败，停止重试（首错 + 放弃各留一条诊断日志，不刷屏）；
 *  - effect disposer：清轮询、注销路由、摘除 index-inject 监听。
 *  webServer 不可用时面板面静默缺席，/backup 命令面与 MCP 挂载不受影响。 */
export function setupWebPanel(ctx: Context, callTool: (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>): void {
  const token = randomBytes(32).toString('hex')
  ctx.effect(function* () {
    let disposed = false
    let registered = false
    let registerFailures = 0
    const MAX_REGISTER_FAILURES = 3
    let disposeRoute: (() => void) | undefined
    const deps: ApiDeps = {
      token,
      getOrigin: () => (ctx.get('webServer') as WebServerLike).getOrigin(),
      callTool,
      browseDirs,
    }
    const handler = createWebHandler(deps)
    const tryRegister = (scope?: unknown): void => {
      if (registered || disposed || registerFailures >= MAX_REGISTER_FAILURES) return
      // 兼容 inject 回调给服务实例本身或 { webServer } 包装两种形态（M10 同款）
      const wrapped = scope as { webServer?: WebServerLike } | undefined
      const svc = (wrapped && wrapped.webServer) || (scope as WebServerLike | undefined) || (ctx.get('webServer') as WebServerLike | undefined)
      if (!svc || typeof svc.register !== 'function') return
      try {
        disposeRoute = svc.register({ kind: 'prefix', path: ROUTE_PATH, handler })
        registered = true
        ctx.logger.info(`[dsh-sqlite-backup] webServer 路由已注册：${ROUTE_PATH}/api/*（同源 + token 校验）`)
      } catch (e) {
        registerFailures++
        if (registerFailures === 1) {
          ctx.logger.warn(`[dsh-sqlite-backup] webServer 路由注册失败（第 1/${MAX_REGISTER_FAILURES} 次）：${String((e as Error)?.message ?? e)}`)
        }
        if (registerFailures >= MAX_REGISTER_FAILURES) {
          ctx.logger.warn(`[dsh-sqlite-backup] webServer 路由注册连续失败 ${MAX_REGISTER_FAILURES} 次，停止重试（面板面缺席，/backup 命令面不受影响）`)
        }
      }
    }
    // v0.3.2：global 选项必须——打包版宿主（webserver 0.3.0-rc.x + cordis 4.2.1）以 WebServer 服务实例为
    // dispatch thisArg（ctx.emit(this, …)），cordis 按 Service 的 isolate filter 过滤监听者；插件 ctx 与
    // webServer 服务在打包形态分属不同 isolate 域，不加 global 会被静默过滤 → index 页面拿不到
    // __SQLITE_BACKUP_TOKEN__ → 面板 API 全部 401（monorepo 0.2.x 版 emit 无 thisArg 不过滤，故开发态一直正常）。
    // global=true 为 cordis 官方出口（"Receive the event regardless of context filter checks"），两版宿主行为一致。
    const injectListener = ((table: Array<Record<string, unknown>>) => {
      table.push(tokenInjection(token))
    }) as never
    const disposeInject = ctx.on('webserver/index-inject', injectListener, { global: true } as never)
    if (typeof ctx.inject === 'function') ctx.inject(['webServer'], (scope: unknown) => tryRegister(scope))
    tryRegister()
    const timer = setInterval(() => {
      if (registered || registerFailures >= MAX_REGISTER_FAILURES) {
        clearInterval(timer)
        return
      }
      tryRegister()
    }, 3000)
    const window_ = setTimeout(() => {
      clearInterval(timer)
      if (!registered) ctx.logger.warn('[dsh-sqlite-backup] webServer 轮询窗口（5 分钟）到期仍未注册，面板面缺席')
    }, 300000)
    timer.unref()
    window_.unref()
    yield () => {
      disposed = true
      clearInterval(timer)
      clearTimeout(window_)
      disposeInject()
      disposeRoute?.()
    }
  }, 'dsh-sqlite-backup web panel')
}