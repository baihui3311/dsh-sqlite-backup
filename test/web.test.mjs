// Web 面板同源路由 handler 层回归（功能稿 v3 §14.4/§14.8 第 6 条）：
// 白名单拒绝 / 无 token / 跨源拒 / 正常取数往返 / 后端故障显式化 / 适配器端到端（本机临时 http）。
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { API_OPS, LOCAL_OPS, ROUTE_PATH, TOKEN_HEADER, TOKEN_GLOBAL, TOKEN_COOKIE, handleApi, checkSameOrigin, tokenInjection, createWebHandler, createPanelCallTool, setupWebPanel, browseDirs } from '../dist/glue/web.js'

const TOKEN = 'test-token-0123456789abcdef'
const ORIGIN = 'http://127.0.0.1:3080'

function deps(overrides = {}) {
  const calls = []
  return {
    calls,
    token: TOKEN,
    getOrigin: () => ORIGIN,
    callTool: async (tool, args) => {
      calls.push({ tool, args })
      return { ok: true, echo: { tool, args } }
    },
    ...overrides,
  }
}

function req(op, body, headers = {}, method = 'POST') {
  return {
    method,
    pathname: `${ROUTE_PATH}/api/${op}`,
    headers: { [TOKEN_HEADER]: TOKEN, 'sec-fetch-site': 'same-origin', origin: ORIGIN, ...headers },
    body,
  }
}

test('web: op 白名单恰覆盖 20 个工具（v3.1 +scan_cancel）+ 本地 op browse_dirs', async () => {
  const expected = ['scan_config', 'scan_start', 'scan_status', 'scan_cancel', 'list_databases', 'database_info', 'create_task', 'list_tasks', 'task_info', 'update_task', 'delete_task', 'run_backup_now', 'run_status', 'list_history', 'list_backups', 'verify_backup', 'prune_backups', 'restore_backup', 'restore_status', 'plugin_settings']
  assert.deepEqual(Object.keys(API_OPS).sort(), expected.sort())
  assert.deepEqual(LOCAL_OPS, { browse_dirs: ['path'] })
  // scan_cancel 经工具通道正常往返
  const d = deps()
  const r = await handleApi(req('scan_cancel', { scan_id: 'scan-x' }), d)
  assert.equal(r.status, 200)
  assert.deepEqual(d.calls, [{ tool: 'scan_cancel', args: { scan_id: 'scan-x' } }])
})

test('web: 白名单外工具名一律拒（防任意 MCP 工具代理）', async () => {
  const d = deps()
  for (const op of ['schedule_create', 'shell', 'mcp__other__x', '__proto__', 'constructor']) {
    const r = await handleApi(req(op, {}), d)
    assert.equal(r.status, 404, op)
    assert.equal(r.json.error.code, 'unknown_op', op)
  }
  assert.equal(d.calls.length, 0)
})

test('web: 非 POST → 405；非 /api 路径 → 404', async () => {
  const d = deps()
  assert.equal((await handleApi(req('list_tasks', {}, {}, 'GET'), d)).status, 405)
  const r = await handleApi({ ...req('list_tasks', {}), pathname: `${ROUTE_PATH}/elsewhere` }, d)
  assert.equal(r.status, 404)
})

test('web: 无 token / 错 token → 401', async () => {
  const d = deps()
  const noTok = req('list_tasks', {})
  delete noTok.headers[TOKEN_HEADER]
  assert.equal((await handleApi(noTok, d)).status, 401)
  const badTok = req('list_tasks', {}, { [TOKEN_HEADER]: 'wrong' })
  assert.equal((await handleApi(badTok, d)).status, 401)
  assert.equal(d.calls.length, 0)
})

test('web: Sec-Fetch-Site 跨源 → 403（即使 token 正确）', async () => {
  const d = deps()
  for (const site of ['cross-site', 'same-site', 'none']) {
    const r = await handleApi(req('list_tasks', {}, { 'sec-fetch-site': site }), d)
    assert.equal(r.status, 403, site)
    assert.equal(r.json.error.code, 'cross_origin_rejected')
  }
})

test('web: 第三方 Origin/Referer → 403（DNS rebinding 主机名非回环亦拒）', async () => {
  const d = deps()
  // rebinding：Sec-Fetch-Site 声称 same-origin 但 Origin 主机名非回环 → 仍拒
  const r1 = await handleApi(req('list_tasks', {}, { origin: 'http://evil.example:3080' }), d)
  assert.equal(r1.status, 403)
  const noOrigin = req('list_tasks', {}, { referer: 'http://evil.example/page' })
  delete noOrigin.headers.origin
  assert.equal((await handleApi(noOrigin, d)).status, 403)
  // 端口不符同样拒
  assert.equal((await handleApi(req('list_tasks', {}, { origin: 'http://127.0.0.1:9999' }), d)).status, 403)
  assert.equal(d.calls.length, 0)
})

test('web: localhost ↔ 127.0.0.1 回环别名同源放行；无 Origin/Referer 的本机客户端凭 token 放行', async () => {
  const d = deps()
  assert.equal((await handleApi(req('list_tasks', {}, { origin: 'http://localhost:3080' }), d)).status, 200)
  const bare = req('list_tasks', {})
  delete bare.headers.origin
  delete bare.headers['sec-fetch-site']
  assert.equal((await handleApi(bare, d)).status, 200)
  assert.equal(checkSameOrigin({ ...bare, headers: { referer: `${ORIGIN}/index.html` } }, () => ORIGIN), true)
})

test('web: 白名单外参数 → 400 forbidden_param；body 非对象 → 400', async () => {
  const d = deps()
  const r = await handleApi(req('list_tasks', { include_disabled: true, evil_key: 1 }), d)
  assert.equal(r.status, 400)
  assert.equal(r.json.error.code, 'forbidden_param')
  assert.equal((await handleApi(req('list_tasks', [1, 2]), d)).status, 400)
  assert.equal(d.calls.length, 0)
})

test('web: 正常取数往返——op 映射工具名、参数原样透传、200 回 JSON', async () => {
  const d = deps()
  const r = await handleApi(req('list_databases', { status: 'ok', page: 2, page_size: 20 }), d)
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.deepEqual(d.calls, [{ tool: 'list_databases', args: { status: 'ok', page: 2, page_size: 20 } }])
  // 无 body 视为 {}
  const r2 = await handleApi(req('list_tasks', undefined), d)
  assert.equal(r2.status, 200)
  assert.deepEqual(d.calls[1], { tool: 'list_tasks', args: {} })
})

test('web: 后端故障（stdio 掉线）→ 502 backend_unavailable，不回堆栈', async () => {
  const d = deps({ callTool: async () => { throw new Error('MCP transport closed') } })
  const r = await handleApi(req('list_tasks', {}), d)
  assert.equal(r.status, 502)
  // W-4：强化断言——ok:false + 错误码 + message 不带 Error: 标记/堆栈帧
  assert.equal(r.json.ok, false)
  assert.equal(r.json.error.code, 'backend_unavailable')
  assert.ok(!String(r.json.error.message).includes('Error:'))
  assert.ok(!JSON.stringify(r.json).includes('at '))
})

test('web: W-4 Sec-Fetch-Site 缺失 + 恶意 Origin → 403（fetch 元数据缺失不放行）', async () => {
  const d = deps()
  const r0 = req('list_tasks', {}, { origin: 'http://evil.example:3080' })
  delete r0.headers['sec-fetch-site']
  const r = await handleApi(r0, d)
  assert.equal(r.status, 403)
  assert.equal(r.json.error.code, 'cross_origin_rejected')
  // Referer 回退路径同样拒
  const r1 = req('list_tasks', {}, { referer: 'http://evil.example/page' })
  delete r1.headers['sec-fetch-site']
  delete r1.headers.origin
  assert.equal((await handleApi(r1, d)).status, 403)
  assert.equal(d.calls.length, 0)
})

test('web: getOrigin 抛错（未 bind）时同源校验 fail-closed', () => {
  const r = req('list_tasks', {})
  assert.equal(checkSameOrigin(r, () => { throw new Error('origin read before bind') }), false)
})

test('web: token 经 index-inject global 行下发（head、先于模块脚本）', () => {
  const row = tokenInjection(TOKEN)
  assert.deepEqual(row, { kind: 'global', name: TOKEN_GLOBAL, value: TOKEN })
  assert.equal(TOKEN_GLOBAL, '__SQLITE_BACKUP_TOKEN__')
})

test('web: node:http 适配器端到端——正常 200 / 错 token 401 / 超大 body 413 / 坏 JSON 400，无 CORS 头', async () => {
  const d = deps()
  const server = http.createServer(createWebHandler(d))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const okRes = await fetch(`${base}${ROUTE_PATH}/api/list_tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TOKEN_HEADER]: TOKEN },
      body: JSON.stringify({ include_disabled: true }),
    })
    assert.equal(okRes.status, 200)
    assert.equal(okRes.headers.get('access-control-allow-origin'), null)
    const j = await okRes.json()
    assert.equal(j.ok, true)
    assert.deepEqual(d.calls.at(-1), { tool: 'list_tasks', args: { include_disabled: true } })

    const badRes = await fetch(`${base}${ROUTE_PATH}/api/list_tasks`, { method: 'POST', headers: { [TOKEN_HEADER]: 'nope' }, body: '{}' })
    assert.equal(badRes.status, 401)

    const bigRes = await fetch(`${base}${ROUTE_PATH}/api/list_tasks`, { method: 'POST', headers: { [TOKEN_HEADER]: TOKEN }, body: JSON.stringify({ pad: 'x'.repeat(70 * 1024) }) })
    assert.equal(bigRes.status, 413)

    const brokenRes = await fetch(`${base}${ROUTE_PATH}/api/list_tasks`, { method: 'POST', headers: { [TOKEN_HEADER]: TOKEN }, body: '{broken' })
    assert.equal(brokenRes.status, 400)
  } finally {
    await new Promise((r) => server.close(r))
  }
})

// ---------- W1：面板 callTool → 宿主 execute 契约（signal 必传且直接解引用 .aborted） ----------

/** 模拟宿主 core/tools execute 契约：直接解引用 input.signal.aborted（undefined → TypeError，即 W1 根因）。 */
function hostExecuteLike(seen, payload = { ok: true }) {
  return async (input) => {
    if (input.signal.aborted) throw new Error('caller aborted')
    seen.push(input)
    return { isError: false, value: { content: [{ type: 'text', text: JSON.stringify(payload) }] }, content: [] }
  }
}

test('web: W1 handleApi 全链路 → 宿主 execute 契约不再 TypeError（signal 必为真实 AbortSignal）', async () => {
  const seen = []
  const callTool = createPanelCallTool(hostExecuteLike(seen), (id) => id)
  const d = { token: TOKEN, getOrigin: () => ORIGIN, callTool }
  const r = await handleApi(req('list_tasks', { include_disabled: true }), d)
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.equal(seen.length, 1)
  assert.ok(seen[0].signal instanceof AbortSignal)
  assert.equal(seen[0].signal.aborted, false)
  assert.equal(seen[0].name, 'mcp__sqlite_backup__list_tasks')
  assert.ok(seen[0].callId.startsWith('sqlite-backup-'), 'callId 保留 glue 前缀（B-1 自我投影跳过不受影响）')
  assert.deepEqual(seen[0].arguments, { include_disabled: true })
})

test('web: W1 缺省 signal 每请求独立自建；显式请求 signal 原样透传（pre-abort 可感知）', async () => {
  const seen = []
  const callTool = createPanelCallTool(hostExecuteLike(seen))
  await callTool('list_tasks', {})
  await callTool('list_tasks', {})
  assert.ok(seen[0].signal instanceof AbortSignal && seen[1].signal instanceof AbortSignal)
  assert.notEqual(seen[0].signal, seen[1].signal, '每请求独立 AbortController，不复用')
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(() => callTool('scan_status', { scan_id: 'x' }, ac.signal), /caller aborted/)
})

test('web: W1 适配器端到端——浏览器提前断连 → 请求 signal 级联 abort', async () => {
  let captured
  let release
  const d = deps({
    callTool: (tool, args, signal) => new Promise((resolve) => {
      captured = signal
      release = () => resolve({ ok: true })
    }),
  })
  const server = http.createServer(createWebHandler(d))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const ac = new AbortController()
    const pending = fetch(`${base}${ROUTE_PATH}/api/list_tasks`, {
      method: 'POST', headers: { [TOKEN_HEADER]: TOKEN }, body: '{}', signal: ac.signal,
    }).catch(() => null)
    for (let i = 0; i < 200 && !captured; i++) await new Promise((r) => setTimeout(r, 10))
    assert.ok(captured instanceof AbortSignal, 'callTool 收到请求作用域 signal')
    assert.equal(captured.aborted, false)
    ac.abort()
    await pending
    for (let i = 0; i < 200 && !captured.aborted; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(captured.aborted, true, '响应未写完即 close → abort 级联到工具调用')
    release()
  } finally {
    release?.()
    await new Promise((r) => server.close(r))
  }
})

// ---------- W-1：注册永久失败停重试（首错 + 放弃各一条日志，不刷屏） ----------

function fakeCtx(svc) {
  const logs = { info: [], warn: [] }
  return {
    logs,
    logger: { info: (m) => logs.info.push(m), warn: (m) => logs.warn.push(m), error: () => {} },
    effect(fn) { this._dispose = fn().next().value },
    on() { return () => {} },
    get() { return svc },
    inject(names, cb) { cb(svc); return () => {} },
  }
}

test('web: W-1 注册成功幂等（inject 回调 + 同步 tryRegister 只注册一次），disposer 注销路由', () => {
  let attempts = 0
  let unregistered = 0
  const svc = { register: () => { attempts++; return () => { unregistered++ } }, getOrigin: () => ORIGIN }
  const ctx = fakeCtx(svc)
  setupWebPanel(ctx, async () => ({ ok: true }))
  assert.equal(attempts, 1)
  assert.equal(ctx.logs.info.length, 1)
  ctx._dispose()
  assert.equal(unregistered, 1)
})

test('web: v0.3.2 index-inject 监听必须以 global 选项注册（打包版宿主 Service isolate filter 否则静默过滤 → 401）', () => {
  const seen = []
  const svc = { register: () => () => { }, getOrigin: () => ORIGIN }
  const ctx = fakeCtx(svc)
  ctx.on = (event, listener, options) => { seen.push({ event, options }); return () => { } }
  setupWebPanel(ctx, async () => ({ ok: true }))
  const inject = seen.find((s) => s.event === 'webserver/index-inject')
  assert.ok(inject, 'index-inject 监听已注册')
  assert.equal(inject.options?.global, true, '必须携带 global:true（否则打包版宿主按 Service isolate filter 过滤掉注入行）')
})

test('web: W-1 注册连续失败 3 次后停止重试（约 100 条/5 分钟刷屏 → 2 条诊断日志）', async () => {
  let attempts = 0
  const svc = { register: () => { attempts++; throw new Error('duplicate route path') }, getOrigin: () => ORIGIN }
  const ctx = fakeCtx(svc)
  setupWebPanel(ctx, async () => ({ ok: true }))
  // inject 即时回调 + apply 内同步 tryRegister：同步已失败 2 次，仅首错留 1 条日志
  assert.equal(attempts, 2)
  assert.equal(ctx.logs.warn.length, 1)
  await new Promise((r) => setTimeout(r, 3300))
  assert.equal(attempts, 3, '3s 轮询补一次即达上限')
  assert.equal(ctx.logs.warn.length, 2, '放弃时再留 1 条，此后不再告警')
  await new Promise((r) => setTimeout(r, 3300))
  assert.equal(attempts, 3, '轮询已停，不再尝试注册')
  assert.equal(ctx.logs.warn.length, 2)
  ctx._dispose()
})

// ---------- v3.1 §15.2：本地 op browse_dirs（只读目录列举） ----------

test('browse_dirs: 缺省返回本地固定盘根（path/parent 为 null，盘符形态）', async () => {
  const r = await browseDirs()
  assert.equal(r.ok, true)
  assert.equal(r.path, null)
  assert.equal(r.parent, null)
  assert.equal(r.truncated, false)
  assert.ok(r.dirs.length >= 1, '至少一个固定盘')
  for (const d of r.dirs) {
    assert.match(d.name, /^[A-Za-z]:$/)
    assert.equal(d.path, d.name + '\\')
    assert.deepEqual(Object.keys(d).sort(), ['name', 'path'], '只含 name/path，无大小/mtime')
  }
})

test('browse_dirs: 单级列举只返回子目录（不列文件、按名排序、parent 正确）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-test-'))
  try {
    fs.mkdirSync(path.join(dir, 'beta'))
    fs.mkdirSync(path.join(dir, 'alpha'))
    fs.mkdirSync(path.join(dir, 'alpha', 'nested'))
    fs.writeFileSync(path.join(dir, 'file.txt'), 'x')
    const r = await browseDirs(dir)
    assert.equal(r.ok, true)
    assert.equal(r.path, path.resolve(dir))
    assert.equal(r.parent, path.dirname(path.resolve(dir)))
    assert.deepEqual(r.dirs.map((d) => d.name), ['alpha', 'beta'], '只列目录且排序；nested 不递归出现')
    assert.deepEqual(r.dirs[0], { name: 'alpha', path: path.join(path.resolve(dir), 'alpha') })
    assert.equal(r.truncated, false)
    // 盘符根的 parent 为 null
    const root = await browseDirs(path.parse(dir).root)
    assert.equal(root.ok, true)
    assert.equal(root.parent, null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('browse_dirs: 相对/UNC/设备路径一律拒 bad_path（防遍历探针）', async () => {
  const badPaths = ['relative\\dir', '\\\\server\\share', '\\\\.\\C:', '\\\\?\\C:\\', 'C:foo']
  for (const p of badPaths) {
    const r = await browseDirs(p)
    assert.equal(r.ok, false, p)
    assert.equal(r.error.code, 'bad_path', p)
  }
})

test('browse_dirs: 黑名单过滤 + reparse 跳过 + 隐藏目录不过滤', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-test-'))
  try {
    fs.mkdirSync(path.join(dir, '$Recycle.Bin'))
    fs.mkdirSync(path.join(dir, 'System Volume Information'))
    fs.mkdirSync(path.join(dir, '.hidden'))
    fs.mkdirSync(path.join(dir, 'normal'))
    fs.symlinkSync(path.join(dir, 'normal'), path.join(dir, 'link'), 'junction')
    const r = await browseDirs(dir)
    assert.equal(r.ok, true)
    assert.deepEqual(r.dirs.map((d) => d.name), ['.hidden', 'normal'], '黑名单/junction 跳过，隐藏目录可达（D5）')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('browse_dirs: >500 子目录截断 truncated:true（上限 500）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-test-'))
  try {
    for (let i = 0; i < 510; i++) fs.mkdirSync(path.join(dir, `d${String(i).padStart(3, '0')}`))
    const r = await browseDirs(dir)
    assert.equal(r.ok, true)
    assert.equal(r.dirs.length, 500)
    assert.equal(r.truncated, true)
    assert.equal(r.dirs[0].name, 'd000', '按名排序取前 500')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('browse_dirs: dir_not_found / not_a_directory 结构化错误（不回堆栈）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-test-'))
  try {
    const nf = await browseDirs(path.join(dir, 'no-such-dir'))
    assert.equal(nf.ok, false)
    assert.equal(nf.error.code, 'dir_not_found')
    const file = path.join(dir, 'f.txt')
    fs.writeFileSync(file, 'x')
    const nd = await browseDirs(file)
    assert.equal(nd.ok, false)
    assert.equal(nd.error.code, 'not_a_directory')
    assert.ok(!JSON.stringify(nd).includes('at '), '无堆栈')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('browse_dirs: 经 handleApi 通道——白名单恰 [path]、错 token 401、跨源 403、缺 handler 502', async () => {
  const seen = []
  const d = deps({ browseDirs: async (p) => { seen.push(p); return { ok: true, path: p ?? null, parent: null, dirs: [], truncated: false } } })
  const ok = await handleApi(req('browse_dirs', { path: 'C:\\' }), d)
  assert.equal(ok.status, 200)
  assert.equal(ok.json.ok, true)
  assert.deepEqual(seen, ['C:\\'])
  // 缺省 path（无 body）→ undefined 透传
  assert.equal((await handleApi(req('browse_dirs', undefined), d)).status, 200)
  assert.deepEqual(seen[1], undefined)
  // 白名单外参数
  const bad = await handleApi(req('browse_dirs', { path: 'C:\\', evil: 1 }), d)
  assert.equal(bad.status, 400)
  assert.equal(bad.json.error.code, 'forbidden_param')
  // 错 token / 跨源
  assert.equal((await handleApi(req('browse_dirs', {}, { [TOKEN_HEADER]: 'wrong' }), d)).status, 401)
  assert.equal((await handleApi(req('browse_dirs', {}, { 'sec-fetch-site': 'cross-site' }), d)).status, 403)
  // deps 未提供 browseDirs → 显式 502，不静默
  const noHandler = deps()
  const r = await handleApi(req('browse_dirs', {}), noHandler)
  assert.equal(r.status, 502)
  assert.equal(r.json.error.code, 'backend_unavailable')
  assert.equal(noHandler.calls.length, 0, '本地 op 不走 callTool')
})

// ---------- W7：工具 isError 结果结构化透传（不再包成 parse_error） ----------

test('web: W7 isError 业务错误结构化透传——Error: 前缀剥除，scan_not_found 原样回传（200 + ok:false + 错误码）', async () => {
  const payload = { ok: false, error: { code: 'scan_not_found', message: 'scan_id 不存在' } }
  // 宿主真实形态（验收 v1.6 取证）：isError 文本被加 "Error: " 前缀，JSON 本体完整
  const execute = async () => ({ isError: true, value: { content: [{ type: 'text', text: 'Error: ' + JSON.stringify(payload) }] }, content: [] })
  const d = { token: TOKEN, getOrigin: () => ORIGIN, callTool: createPanelCallTool(execute) }
  const r = await handleApi(req('scan_cancel', { scan_id: 'no-such' }), d)
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, false)
  assert.equal(r.json.error.code, 'scan_not_found')
  assert.equal(r.json.error.message, 'scan_id 不存在')
  // value 缺失时回退 content 文本的路径同样结构化
  const execute2 = async () => ({ isError: true, content: [{ type: 'text', text: 'Error: ' + JSON.stringify(payload) }] })
  const d2 = { token: TOKEN, getOrigin: () => ORIGIN, callTool: createPanelCallTool(execute2) }
  const r2 = await handleApi(req('scan_status', { scan_id: 'x' }), d2)
  assert.equal(r2.status, 200)
  assert.equal(r2.json.error.code, 'scan_not_found')
})

test('web: W7 isError 且非 JSON 文本 → tool_error 结构化兜底；正常非 JSON 仍 parse_error（口径不变）', async () => {
  const execute = async () => ({ isError: true, content: [{ type: 'text', text: 'Error: transport closed unexpectedly' }] })
  const d = { token: TOKEN, getOrigin: () => ORIGIN, callTool: createPanelCallTool(execute) }
  const r = await handleApi(req('list_tasks', {}), d)
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, false)
  assert.equal(r.json.error.code, 'tool_error')
  assert.ok(String(r.json.error.message).length > 0)
  // 非 isError 的不可解析文本维持既有 parse_error 口径
  const execute2 = async () => ({ isError: false, content: [{ type: 'text', text: 'not json' }] })
  const d2 = { token: TOKEN, getOrigin: () => ORIGIN, callTool: createPanelCallTool(execute2) }
  const r2 = await handleApi(req('list_tasks', {}), d2)
  assert.equal(r2.json.error.code, 'parse_error')
})

test('browse_dirs: V-1 非字符串 path → 400 bad_path（不再静默转 undefined 回盘根列表）', async () => {
  const seen = []
  const d = deps({ browseDirs: async (p) => { seen.push(p); return { ok: true, path: p ?? null, parent: null, dirs: [], truncated: false } } })
  for (const p of [123, {}, [], true, null]) {
    const r = await handleApi(req('browse_dirs', { path: p }), d)
    assert.equal(r.status, 400, JSON.stringify(p))
    assert.equal(r.json.error.code, 'bad_path', JSON.stringify(p))
  }
  assert.equal(seen.length, 0, '非法 path 不进 browseDirs')
  // 字符串 path 与缺省 path 不受影响
  assert.equal((await handleApi(req('browse_dirs', { path: 'C:\\' }), d)).status, 200)
  assert.equal((await handleApi(req('browse_dirs', undefined), d)).status, 200)
  assert.deepEqual(seen, ['C:\\', undefined])
})

// ---------- v0.3.3：auth 端点（cookie 令牌通道）+ 双通道校验 ----------

function authReq(headers = {}, method = 'GET') {
  return {
    method,
    pathname: `${ROUTE_PATH}/auth`,
    headers: { 'sec-fetch-site': 'same-origin', origin: ORIGIN, ...headers },
    body: undefined,
  }
}

test('web: auth 端点——同源 GET 下发 HttpOnly+SameSite=Lax cookie（token 值、Path 限定插件前缀）', async () => {
  const d = deps()
  const r = await handleApi(authReq(), d)
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  const c = r.headers?.['set-cookie'] ?? ''
  assert.ok(c.startsWith(`${TOKEN_COOKIE}=${TOKEN};`), 'cookie 名与值=capability token')
  assert.ok(c.includes('HttpOnly'), 'HttpOnly')
  assert.ok(c.includes('SameSite=Lax'), 'SameSite=Lax')
  assert.ok(c.includes(`Path=${ROUTE_PATH}`), 'Path 限定 /sqlite-backup')
  assert.ok(c.includes('Max-Age='), '带 Max-Age')
})

test('web: auth 端点——跨源 403、非 GET 405；既有 API 无凭据仍 401（语义不变）', async () => {
  const d = deps()
  assert.equal((await handleApi(authReq({ 'sec-fetch-site': 'cross-site' }), d)).status, 403)
  assert.equal((await handleApi(authReq({}, 'POST'), d)).status, 405)
  const noCred = req('list_tasks', {})
  delete noCred.headers[TOKEN_HEADER]
  assert.equal((await handleApi(noCred, d)).status, 401)
})

test('web: cookie 通道——HttpOnly cookie 命中即 200（无需请求头），错值 401，跨源正确 cookie 仍 403', async () => {
  const d = deps()
  const cookieOnly = req('list_tasks', {}, { cookie: `${TOKEN_COOKIE}=${TOKEN}` })
  delete cookieOnly.headers[TOKEN_HEADER]
  assert.equal((await handleApi(cookieOnly, d)).status, 200, 'cookie 命中（恒时比较）')
  assert.deepEqual(d.calls, [{ tool: 'list_tasks', args: {} }])
  const badCookie = req('list_tasks', {}, { cookie: `${TOKEN_COOKIE}=wrong-value` })
  delete badCookie.headers[TOKEN_HEADER]
  assert.equal((await handleApi(badCookie, d)).status, 401)
  // header + cookie 双双在场：任一命中即可
  const both = req('list_tasks', {}, { cookie: `${TOKEN_COOKIE}=nope` })
  assert.equal((await handleApi(both, d)).status, 200, 'header 命中即过（cookie 错值不影响）')
  const crossCookie = req('list_tasks', {}, { cookie: `${TOKEN_COOKIE}=${TOKEN}`, 'sec-fetch-site': 'cross-site' })
  delete crossCookie.headers[TOKEN_HEADER]
  assert.equal((await handleApi(crossCookie, d)).status, 403, '同源校验前置，cookie 通道不绕过')
})
