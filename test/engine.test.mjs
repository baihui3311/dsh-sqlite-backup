import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Meta } from '../dist/meta.js'
import { Ops } from '../dist/ops.js'
import { createTools } from '../dist/tools.js'
import { extractToolJson, isOwnCall, additiveContent, GLUE_CALL_PREFIX } from '../dist/glue/result.js'
import { isParentAlive, watchParent } from '../dist/lifecycle.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-backup-test-'))
const home = path.join(tmp, 'home')
const dataDir = path.join(tmp, 'data')
const backupDir = path.join(tmp, 'backups')
fs.mkdirSync(dataDir, { recursive: true })
fs.mkdirSync(backupDir, { recursive: true })

let meta, ops, tools, byName
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function call(name, args = {}) {
  const t = byName.get(name)
  assert.ok(t, `工具存在: ${name}`)
  return await t.handler(args)
}
async function poll(fn, done, tries = 100, gap = 200) {
  let last
  for (let i = 0; i < tries; i++) {
    last = await fn()
    if (done(last)) return last
    await sleep(gap)
  }
  return last
}
function makeDb(file, { wal = true, rows = 50 } = {}) {
  const db = new DatabaseSync(file)
  if (wal) db.exec('PRAGMA journal_mode=WAL')
  db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)')
  const ins = db.prepare('INSERT INTO t(v) VALUES(?)')
  for (let i = 0; i < rows; i++) ins.run(`row-${i}`)
  db.close()
}

before(() => {
  meta = new Meta(home)
  meta.recover()
  ops = new Ops(meta, new URL('../dist/worker.js', import.meta.url))
  tools = createTools(meta, ops)
  byName = new Map(tools.map((t) => [t.name, t]))
})
after(() => {
  try {
    meta.close()
  } catch {
    /* ignore */
  }
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('20 工具齐全（v3.1 扫描组 +scan_cancel）', () => {
  assert.equal(tools.length, 20)
  assert.ok(byName.has('scan_cancel'))
})

test('扫描识别 ok/encrypted/corrupt 并排除 node_modules', async () => {
  makeDb(path.join(dataDir, 'app.db'))
  // 加密疑似：.db 扩展名但随机头
  fs.writeFileSync(path.join(dataDir, 'encrypted.db'), Buffer.from(Array.from({ length: 4096 }, () => Math.floor(Math.random() * 256))))
  // 损坏：magic 对但内容非法
  const corrupt = Buffer.alloc(4096)
  corrupt.write('SQLite format 3\u0000', 0, 'latin1')
  corrupt.write('garbage-not-a-valid-header', 16, 'latin1')
  fs.writeFileSync(path.join(dataDir, 'corrupt.db'), corrupt)
  // 排除目录内的库
  const nm = path.join(dataDir, 'node_modules')
  fs.mkdirSync(nm, { recursive: true })
  makeDb(path.join(nm, 'ignored.db'))

  await call('scan_config', { action: 'set', roots: [dataDir] })
  const start = await call('scan_start', { mode: 'full' })
  const st = await poll(() => call('scan_status', { scan_id: start.scan_id }), (s) => s.status !== 'running')
  assert.equal(st.status, 'completed')
  const dbs = await call('list_databases', { page_size: 100 })
  const byPath = new Map(dbs.items.map((d) => [path.basename(d.path), d]))
  assert.equal(byPath.get('app.db')?.status, 'ok')
  assert.equal(byPath.get('encrypted.db')?.status, 'encrypted')
  assert.equal(byPath.get('corrupt.db')?.status, 'corrupt')
  assert.equal(byPath.has('ignored.db'), false, 'node_modules 内库被排除')
})

test('create_task 拒绝加密/损坏库', async () => {
  const dbs = await call('list_databases', { page_size: 100 })
  const enc = dbs.items.find((d) => d.name === 'encrypted.db')
  await assert.rejects(() => call('create_task', { name: 'x', db_ids: [enc.db_id], target_dir: backupDir, schedule: { kind: 'every', every_seconds: 60 } }), (e) => e.code === 'no_valid_db')
})

test('热写 WAL 库备份一致性 + gzip 产物 + quick_check', async () => {
  const dbs = await call('list_databases', { status: 'ok' })
  const app = dbs.items.find((d) => d.name === 'app.db')
  const task = await call('create_task', { name: '热写任务', db_ids: [app.db_id], target_dir: backupDir, schedule: { kind: 'daily', time: '02:30', time_zone: 'Asia/Shanghai' }, retention: { keep_count: 30 } })
  assert.ok(task.host_schedule_request.prompt.includes('run_backup_now'))
  assert.ok(task.host_schedule_request.title.length <= 120)

  // 备份期间持续热写
  const writer = new DatabaseSync(app.path)
  const ins = writer.prepare('INSERT INTO t(v) VALUES(?)')
  const timer = setInterval(() => {
    try {
      ins.run(`hot-${Date.now()}`)
    } catch {
      /* ignore */
    }
  }, 5)
  const run = await call('run_backup_now', { task_id: task.task.task_id })
  const rs = await poll(() => call('run_status', { run_id: run.run_id }), (s) => s.status !== 'running', 200, 200)
  clearInterval(timer)
  writer.close()
  assert.equal(rs.status, 'completed', `备份应完成: ${JSON.stringify(rs)}`)

  const backups = await call('list_backups', { db_id: app.db_id, reconcile: true })
  const bak = backups.items[0]
  assert.ok(bak.file_path.endsWith('.db.gz'), 'gzip 产物 .db.gz')
  assert.equal(bak.compressed, 'gzip')
  assert.equal(bak.exists_on_disk, true)
  const verify = await call('verify_backup', { backup_id: bak.backup_id, level: 'full' })
  assert.equal(verify.sha256_ok, true)
  assert.equal(verify.integrity, 'ok')
})

test('保留策略保底：keep_count=0 仍留最新 1 份', async () => {
  const dbs = await call('list_databases', { status: 'ok' })
  const app = dbs.items.find((d) => d.name === 'app.db')
  const task = await call('create_task', { name: '保留任务', db_ids: [app.db_id], target_dir: backupDir, schedule: { kind: 'every', every_seconds: 60 }, retention: { keep_count: 0 } })
  for (let i = 0; i < 3; i++) {
    const run = await call('run_backup_now', { task_id: task.task.task_id })
    await poll(() => call('run_status', { run_id: run.run_id }), (s) => s.status !== 'running', 200, 150)
  }
  const prune = await call('prune_backups', { task_id: task.task.task_id, dry_run: false })
  assert.equal(prune.kept_min_guard, true, '保底生效')
  const backups = await call('list_backups', { task_id: task.task.task_id })
  assert.equal(backups.total, 1, '仅留最新 1 份')
})

test('恢复：留底 + 成功替换 + 快照绑定拒绝 + token 过期/无效拒绝', async () => {
  const dbs = await call('list_databases', { status: 'ok' })
  const app = dbs.items.find((d) => d.name === 'app.db')
  const run = await call('run_backup_now', { db_ids: [app.db_id], target_dir: backupDir })
  await poll(() => call('run_status', { run_id: run.run_id }), (s) => s.status !== 'running', 200, 150)
  const backups = await call('list_backups', { db_id: app.db_id })
  const bak = backups.items[0]

  // 计划阶段
  const plan = await call('restore_backup', { backup_id: bak.backup_id, target: 'original' })
  assert.ok(plan.plan.safety_copy_path, '目标存在应有留底计划')
  assert.ok(plan.confirm_token)
  assert.equal(plan.plan.backup_verify.sha256_ok, true)

  // 快照绑定拒绝：确认期间改动目标
  const mod = new DatabaseSync(app.path)
  mod.exec("INSERT INTO t(v) VALUES('changed-during-confirm')")
  mod.close()
  await assert.rejects(() => call('restore_backup', { backup_id: bak.backup_id, target: 'original', confirm_token: plan.confirm_token }), (e) => e.code === 'snapshot_changed')

  // 重新计划 → 成功执行（留底可回退）
  const plan2 = await call('restore_backup', { backup_id: bak.backup_id, target: 'original' })
  const exec = await call('restore_backup', { backup_id: bak.backup_id, target: 'original', confirm_token: plan2.confirm_token })
  assert.ok(exec.restore_id)
  const rst = await poll(() => call('restore_status', { restore_id: exec.restore_id }), (s) => s.status !== 'running', 200, 150)
  assert.equal(rst.status, 'completed', `恢复应完成: ${JSON.stringify(rst)}`)
  assert.ok(rst.safety_copy_path && fs.existsSync(rst.safety_copy_path), '留底文件存在')
  const check = new DatabaseSync(app.path, { readOnly: true })
  const qc = check.prepare('PRAGMA quick_check').get()
  check.close()
  assert.equal(Object.values(qc)[0], 'ok')

  // token 一次性：重复使用被拒
  await assert.rejects(() => call('restore_backup', { backup_id: bak.backup_id, target: 'original', confirm_token: plan2.confirm_token }), (e) => e.code === 'token_used' || e.code === 'invalid_token')

  // 无效 token
  await assert.rejects(() => call('restore_backup', { backup_id: bak.backup_id, target: 'original', confirm_token: 'deadbeef' }), (e) => e.code === 'invalid_token')

  // token 过期（直接构造过期记录验证 TTL 路径）
  const expiredToken = 'expired-token-test'
  ops.tokens.set(expiredToken, { backup_id: bak.backup_id, target_path: app.path, snapshot: null, sha256: bak.sha256, expires: Date.now() - 1000, used: false })
  await assert.rejects(() => call('restore_backup', { backup_id: bak.backup_id, target: 'original', confirm_token: expiredToken }), (e) => e.code === 'token_expired')
})

test('恢复到新路径 + 禁止系统目录/meta.db', async () => {
  const dbs = await call('list_databases', { status: 'ok' })
  const app = dbs.items.find((d) => d.name === 'app.db')
  const backups = await call('list_backups', { db_id: app.db_id })
  const bak = backups.items[0]
  const newTarget = path.join(tmp, 'restored-new.db')
  const plan = await call('restore_backup', { backup_id: bak.backup_id, target: newTarget })
  assert.equal(plan.plan.target_exists, false)
  assert.equal(plan.plan.safety_copy_path, null)
  const exec = await call('restore_backup', { backup_id: bak.backup_id, target: newTarget, confirm_token: plan.confirm_token })
  const rst = await poll(() => call('restore_status', { restore_id: exec.restore_id }), (s) => s.status !== 'running', 200, 150)
  assert.equal(rst.status, 'completed')
  assert.ok(fs.existsSync(newTarget))
  await assert.rejects(() => call('restore_backup', { backup_id: bak.backup_id, target: meta.metaPath }), (e) => e.code === 'forbidden_target')
  await assert.rejects(() => call('restore_backup', { backup_id: bak.backup_id, target: 'C:\\Windows\\x.db' }), (e) => e.code === 'forbidden_target')
})

test('启动恢复：running 操作改 interrupted、清 op_lock', () => {
  meta.db.prepare('INSERT INTO backup_run(run_id,task_id,trigger,status,started_at,ok_count,fail_count) VALUES(?,?,?,?,?,?,?)').run('run_zombie', null, 'manual', 'running', '2026-01-01 00:00:00', 0, 0)
  meta.acquireLock('db:x', 'run_zombie')
  meta.recover()
  const row = meta.db.prepare("SELECT status FROM backup_run WHERE run_id='run_zombie'").get()
  assert.equal(row.status, 'interrupted')
  assert.equal(meta.lockHolder('db:x'), undefined)
})

// ===== 修复回归（评审 B-1/I-1~I-6/S-1~S-3 + 验收缺陷 2/3/4/5/6）=====

async function getAppDb() {
  const dbs = await call('list_databases', { status: 'ok', page_size: 100 })
  return dbs.items.find((d) => d.name === 'app.db')
}
async function runToDone(args) {
  const run = await call('run_backup_now', args)
  const rs = await poll(() => call('run_status', { run_id: run.run_id }), (s) => s.status !== 'running', 200, 150)
  return { run, rs }
}

test('I-1: host_schedule_request 逐字段对齐宿主 schedule_create 入参', async () => {
  const app = await getAppDb()
  const mk = (schedule) => call('create_task', { name: '形状任务', db_ids: [app.db_id], target_dir: backupDir, schedule })
  const daily = await mk({ kind: 'daily', time: '02:30', time_zone: 'Asia/Shanghai' })
  assert.deepEqual(daily.host_schedule_request.daily, { time: '02:30:00', time_zone: 'Asia/Shanghai' }, 'HH:mm 归一为 HH:mm:ss')
  const weekly = await mk({ kind: 'weekly', time: '03:00:00', time_zone: 'Asia/Shanghai', weekdays: [1, 5] })
  assert.deepEqual(weekly.host_schedule_request.weekly, { time: '03:00:00', time_zone: 'Asia/Shanghai', weekdays: [1, 5] })
  const every = await mk({ kind: 'every', every_seconds: 120 })
  assert.equal(every.host_schedule_request.every_seconds, 120)
  const cron = await mk({ kind: 'cron', expression: '30 2 * * *', time_zone: 'Asia/Shanghai' })
  assert.deepEqual(cron.host_schedule_request.cron, { expression: '30 2 * * *', time_zone: 'Asia/Shanghai' })
  for (const r of [daily, weekly, every, cron]) {
    const req = r.host_schedule_request
    assert.equal('schedule' in req, false, '无 schedule 包装键')
    assert.equal('kind' in req, false, '无非法 kind 键')
    const selectors = Object.keys(req).filter((k) => k !== 'title' && k !== 'prompt')
    assert.equal(selectors.length, 1, '恰一个选择器键')
    assert.ok(req.title.length <= 120 && req.prompt.includes('run_backup_now'))
  }
  await assert.rejects(() => mk({ kind: 'daily', time: '25:00', time_zone: 'Asia/Shanghai' }), (e) => e.code === 'bad_args')
  await assert.rejects(() => mk({ kind: 'weekly', time: '02:30', time_zone: 'Asia/Shanghai', weekdays: [0, 8] }), (e) => e.code === 'bad_args')
})

test('I-2: 同大小内容变更被增量扫描检出（纳秒 mtime）+ 缺陷6 终态候选数', async () => {
  const app = await getAppDb()
  const before = fs.statSync(app.path).size
  const db = new DatabaseSync(app.path)
  db.exec("UPDATE t SET v='ROW-0' WHERE v='row-0'")
  db.close()
  assert.equal(fs.statSync(app.path).size, before, '前提：文件大小不变')
  const start = await call('scan_start', { mode: 'incremental' })
  const st = await poll(() => call('scan_status', { scan_id: start.scan_id }), (s) => s.status !== 'running')
  assert.equal(st.status, 'completed')
  assert.ok(st.summary.changed >= 1, '同大小变更按纳秒 mtime 检出')
  assert.ok(st.progress.candidates_found >= 1, '缺陷6：终态 candidates_found 不再恒 0')
})

test('I-3: 同库跨任务互斥——持锁排队不抢锁，释放后由完成事件驱动出队', async () => {
  makeDb(path.join(dataDir, 'other.db'))
  const start = await call('scan_start', { mode: 'incremental' })
  await poll(() => call('scan_status', { scan_id: start.scan_id }), (s) => s.status !== 'running')
  const dbs = await call('list_databases', { status: 'ok', page_size: 100 })
  const app = dbs.items.find((d) => d.name === 'app.db')
  const other = dbs.items.find((d) => d.name === 'other.db')
  const taskA = await call('create_task', { name: '互斥A', db_ids: [app.db_id], target_dir: backupDir, schedule: { kind: 'every', every_seconds: 60 } })
  const taskB = await call('create_task', { name: '互斥B', db_ids: [app.db_id], target_dir: backupDir, schedule: { kind: 'every', every_seconds: 60 } })

  // 外部持锁 → taskB 的 run 排队，绝不抢锁
  assert.equal(meta.acquireLock(`db:${app.db_id}`, 'run_blocker'), true)
  const runB = await call('run_backup_now', { task_id: taskB.task.task_id })
  const stB = await call('run_status', { run_id: runB.run_id })
  assert.equal(stB.status, 'running')
  assert.ok(stB.items.length > 0 && stB.items.every((i) => i.phase === 'queued'), '排队态标记 queued')
  assert.equal(meta.lockHolder(`db:${app.db_id}`), 'run_blocker', '锁未被抢走')

  // 释放锁；另一库备份的完成事件驱动队列
  meta.releaseLockIfHolder(`db:${app.db_id}`, 'run_blocker')
  await runToDone({ db_ids: [other.db_id], target_dir: backupDir })
  const stB2 = await poll(() => call('run_status', { run_id: runB.run_id }), (s) => s.status !== 'running', 200, 150)
  assert.equal(stB2.status, 'completed', `出队后应完成: ${JSON.stringify(stB2)}`)
  assert.equal(meta.lockHolder(`db:${app.db_id}`), undefined, '完成后锁清空')

  // 自然并发：同库两任务背靠背触发，双双完成且无锁残留
  const r1 = await call('run_backup_now', { task_id: taskA.task.task_id })
  const r2 = await call('run_backup_now', { task_id: taskB.task.task_id })
  assert.notEqual(r1.run_id, r2.run_id)
  for (const r of [r1, r2]) {
    const rs = await poll(() => call('run_status', { run_id: r.run_id }), (s) => s.status !== 'running', 200, 150)
    assert.equal(rs.status, 'completed', `并发同库任务应完成: ${JSON.stringify(rs)}`)
  }
  assert.equal(meta.lockHolder(`db:${app.db_id}`), undefined)
})

test('I-4: 哈希不符 plan 拒发 token；plan 后篡改 execute 复核拒绝', async () => {
  const app = await getAppDb()
  await runToDone({ db_ids: [app.db_id], target_dir: backupDir })
  const backups = await call('list_backups', { db_id: app.db_id })
  const bak = backups.items[0]
  const original = fs.readFileSync(bak.file_path)
  try {
    // 篡改备份 → plan 拒绝发 token
    fs.appendFileSync(bak.file_path, Buffer.from('tamper'))
    await assert.rejects(() => call('restore_backup', { backup_id: bak.backup_id, target: 'original' }), (e) => e.code === 'backup_hash_mismatch')

    // 还原 → 正常拿 token → 再篡改 → execute 复核拒绝，现场未动
    fs.writeFileSync(bak.file_path, original)
    const plan = await call('restore_backup', { backup_id: bak.backup_id, target: 'original' })
    assert.ok(plan.confirm_token)
    fs.appendFileSync(bak.file_path, Buffer.from('tamper2'))
    const exec = await call('restore_backup', { backup_id: bak.backup_id, target: 'original', confirm_token: plan.confirm_token })
    const rst = await poll(() => call('restore_status', { restore_id: exec.restore_id }), (s) => s.status !== 'running', 200, 150)
    assert.equal(rst.status, 'failed')
    assert.ok(String(rst.error).includes('哈希'), `错误应指明哈希不符: ${rst.error}`)
  } finally {
    fs.writeFileSync(bak.file_path, original)
  }
})

test('占用目标（delete 模式 EXCLUSIVE）：plan 标记占用 + execute 拒绝 target_in_use（缺陷5 归一）', async () => {
  const app = await getAppDb()
  const backups = await call('list_backups', { db_id: app.db_id })
  const bak = backups.items[0]
  const target = path.join(tmp, 'busy-target.db')
  makeDb(target, { wal: false })
  const holder = new DatabaseSync(target)
  holder.exec('BEGIN EXCLUSIVE')
  try {
    const plan = await call('restore_backup', { backup_id: bak.backup_id, target })
    assert.equal(plan.plan.target_in_use, true, 'plan 应探测出占用')
    const exec = await call('restore_backup', { backup_id: bak.backup_id, target, confirm_token: plan.confirm_token })
    const rst = await poll(() => call('restore_status', { restore_id: exec.restore_id }), (s) => s.status !== 'running', 200, 150)
    assert.equal(rst.status, 'failed')
    assert.ok(String(rst.error).includes('占用'), `错误应归一为占用提示: ${rst.error}`)
  } finally {
    holder.exec('ROLLBACK')
    holder.close()
  }
  const chk = new DatabaseSync(target, { readOnly: true })
  const n = chk.prepare('SELECT COUNT(*) c FROM t').get().c
  chk.close()
  assert.equal(n, 50, '现场未被替换')
})

test('S-1: 恢复目标路径形态防护（\\\\?\\ 设备前缀/尾点/尾空格/UNC/8.3 短名）', async () => {
  const app = await getAppDb()
  const backups = await call('list_backups', { db_id: app.db_id })
  const bak = backups.items[0]
  const forbidden = ['\\\\?\\C:\\Windows\\x.db', 'C:\\Windows.\\x.db', 'C:\\Windows \\x.db', '\\\\server\\share\\x.db', '\\\\.\\C:\\x.db']
  if (fs.existsSync('C:\\PROGRA~1')) forbidden.push('C:\\PROGRA~1\\x.db')
  for (const t of forbidden) {
    await assert.rejects(() => call('restore_backup', { backup_id: bak.backup_id, target: t }), (e) => e.code === 'forbidden_target', `应拒绝: ${t}`)
  }
})

test('S-7: options/retention 非法枚举拒绝', async () => {
  const app = await getAppDb()
  const base = { name: '枚举任务', db_ids: [app.db_id], target_dir: backupDir, schedule: { kind: 'every', every_seconds: 60 } }
  await assert.rejects(() => call('create_task', { ...base, options: { compression: 'zip' } }), (e) => e.code === 'bad_args')
  await assert.rejects(() => call('create_task', { ...base, retention: { keep_count: -1 } }), (e) => e.code === 'bad_args')
  await assert.rejects(() => call('run_backup_now', { db_ids: [app.db_id], target_dir: backupDir, options: { method: 'copy_paste' } }), (e) => e.code === 'bad_args')
})

test('S-3: 同一备份并发 plan + verify 不互踩', async () => {
  const app = await getAppDb()
  const backups = await call('list_backups', { db_id: app.db_id })
  const bak = backups.items[0]
  const [plan, verify] = await Promise.all([
    call('restore_backup', { backup_id: bak.backup_id, target: path.join(tmp, 's3-target.db') }),
    call('verify_backup', { backup_id: bak.backup_id, level: 'full' }),
  ])
  assert.ok(plan.confirm_token)
  assert.equal(plan.plan.backup_verify.sha256_ok, true)
  assert.equal(verify.sha256_ok, true)
  assert.equal(verify.integrity, 'ok')
})

test('缺陷4: 终态 run_status 逐库回填 error', async () => {
  const victim = path.join(dataDir, 'victim.db')
  makeDb(victim)
  const start = await call('scan_start', { mode: 'incremental' })
  await poll(() => call('scan_status', { scan_id: start.scan_id }), (s) => s.status !== 'running')
  const dbs = await call('list_databases', { status: 'ok', page_size: 100 })
  const vdb = dbs.items.find((d) => d.name === 'victim.db')
  fs.unlinkSync(victim)
  const { rs } = await runToDone({ db_ids: [vdb.db_id], target_dir: backupDir })
  assert.equal(rs.status, 'failed')
  const item = rs.items.find((i) => i.db_id === vdb.db_id)
  assert.ok(item?.error?.message, '终态 items 应含 error 明细')
})

test('缺陷3/I-5: 备份伴生零残留 + 启动清扫目标目录暂存', async () => {
  // 此前所有备份完成后 .tmp 内不应有 .copy/-wal/-shm 残留
  const tmpDir = path.join(backupDir, '.tmp')
  const residue = fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : []
  assert.deepEqual(residue, [], '目标 .tmp 无伴生残留')
  // 模拟崩溃残留 → recover 清扫（含恢复目标目录的 .restore-tmp）
  fs.mkdirSync(tmpDir, { recursive: true })
  fs.writeFileSync(path.join(tmpDir, 'stale.copy'), 'x')
  fs.writeFileSync(path.join(tmpDir, 'stale.copy-wal'), 'x')
  const rt = path.join(tmp, '.restore-tmp')
  fs.mkdirSync(rt, { recursive: true })
  fs.writeFileSync(path.join(rt, 'stale.db'), 'x')
  meta.recover()
  assert.equal(fs.existsSync(tmpDir), false, '.tmp 被启动清扫')
  assert.equal(fs.existsSync(rt), false, '.restore-tmp 被启动清扫')
})

test('B-1/S-4: glue 取数读 value 优先 + 附加式投影 + 自有 callId 跳过', () => {
  const data = { ok: true, total: 3, items: [{ db_id: 'db_1' }] }
  // 宿主投影后：content 已是卡片文本，value 保留原始 MCP 返回
  const projected = { isError: false, value: { content: [{ type: 'text', text: JSON.stringify(data) }] }, content: [{ type: 'text', text: '🗃 卡片文本' }] }
  assert.deepEqual(extractToolJson(projected), data, 'value 优先，不受卡片投影影响')
  assert.deepEqual(extractToolJson({ content: [{ type: 'text', text: JSON.stringify(data) }] }), data, '无 value 回退 content')
  assert.equal(extractToolJson({ content: [{ type: 'text', text: '纯卡片' }] }).ok, false)
  assert.equal(isOwnCall({ callId: `${GLUE_CALL_PREFIX}list_tasks-123` }), true)
  assert.equal(isOwnCall({ callId: 'call_abc' }), false)
  assert.equal(isOwnCall({}), false)
  const blocks = additiveContent([{ type: 'text', text: '{"ok":true}' }], '卡片')
  assert.equal(blocks.length, 2, '附加而非替换')
  assert.equal(blocks[0].text, '{"ok":true}', '原始 JSON 块保留')
  assert.equal(blocks[1].text, '卡片')
})

test('I-6: database_info 探测经 Worker 往返（主线程不做 SQLite 重活）', async () => {
  const app = await getAppDb()
  const info = await call('database_info', { db_id: app.db_id })
  assert.equal(info.ok, true)
  assert.ok(info.encoding, 'PRAGMA 元信息返回')
  assert.ok(info.schema_summary && info.schema_summary.table_count >= 1, 'schema 概要返回')
})

test('缺陷2: 父进程存活监测触发逻辑（单元级）', async () => {
  assert.equal(isParentAlive(process.pid), true, '自身 pid 存活')
  assert.equal(isParentAlive(0), false)
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await new Promise((r) => child.on('exit', r))
  assert.equal(isParentAlive(child.pid), false, '已退出进程判死')
  // 判死 → 触发一次后自动停止
  let fired = 0
  watchParent({ alive: () => false, intervalMs: 10, onDead: () => fired++ })
  await sleep(80)
  assert.equal(fired, 1, '只触发一次')
  // stop 后不再触发
  let fired2 = 0
  const stop2 = watchParent({ alive: () => false, intervalMs: 10, onDead: () => fired2++ })
  stop2()
  await sleep(40)
  assert.equal(fired2, 0)
})
// ================= v3.1 §15.1 扫描取消（scan_cancel 全链） =================

/** 造一棵足够大的目录树，保证取消时扫描仍在 running（300 目录 × 100 文件）。 */
function makeBigTree(root) {
  fs.mkdirSync(root, { recursive: true })
  makeDb(path.join(root, 'a.db'))
  const pad = Buffer.alloc(16)
  for (let d = 0; d < 300; d++) {
    const sub = path.join(root, `dir-${String(d).padStart(3, '0')}`)
    fs.mkdirSync(sub)
    for (let f = 0; f < 100; f++) fs.writeFileSync(path.join(sub, `f-${f}.txt`), pad)
  }
}

test('v3.1 scan_cancel 全链：canceled 终态 + 部分结果保留 + missing 不误标 + 锁释放可再扫', async () => {
  const cancelDir = path.join(tmp, 'cancel-data')
  makeBigTree(cancelDir)
  // 取消前快照：既有 ok 库（含 dataDir 的 app.db 等）取消后不得被标 missing
  const before = await call('list_databases', { status: 'ok', page_size: 200 })
  assert.ok(before.items.length > 0)
  await call('scan_config', { action: 'set', roots: [cancelDir] })
  const start = await call('scan_start', { mode: 'full' })
  // 等扫描真正跑起来（仍 running）再取消
  const mid = await poll(() => call('scan_status', { scan_id: start.scan_id }), (s) => s.status !== 'running' || (s.progress && s.progress.dirs_visited > 0), 200, 30)
  assert.equal(mid.status, 'running', '取消时扫描应仍在进行')
  const c = await call('scan_cancel', { scan_id: start.scan_id })
  assert.equal(c.cancel_requested, true)
  assert.equal(c.status, 'running')
  const st = await poll(() => call('scan_status', { scan_id: start.scan_id }), (s) => s.status !== 'running', 100, 100)
  assert.equal(st.status, 'canceled', `协作取消应落 canceled 终态: ${JSON.stringify(st)}`)
  assert.equal(st.canceled, true)
  assert.ok(st.summary && !('missing' in st.summary), 'canceled summary 为部分统计、不含 missing')
  // 部分结果保留：首目录已见的 a.db 已入库
  const partial = await call('list_databases', { query: 'cancel-data', page_size: 100 })
  assert.ok(partial.items.some((d) => d.name === 'a.db'), '取消前已见库保留')
  // missing 不误标：取消前 ok 的库全部仍 ok（未遍历 ≠ 丢失）
  const after = await call('list_databases', { status: 'ok', page_size: 200 })
  const afterPaths = new Set(after.items.map((d) => d.path))
  for (const d of before.items) assert.ok(afterPaths.has(d.path), `取消不得把未遍历库标 missing: ${d.path}`)
  // 锁释放：可立即再扫（新 scan_id，非 reused）
  await call('scan_config', { action: 'set', roots: [dataDir] })
  const again = await call('scan_start', { mode: 'incremental' })
  assert.notEqual(again.scan_id, start.scan_id)
  assert.ok(!again.reused)
  const st2 = await poll(() => call('scan_status', { scan_id: again.scan_id }), (s) => s.status !== 'running')
  assert.equal(st2.status, 'completed', '取消后增量重扫正常完成')
})

test('v3.1 完整扫完 missing 恢复生效 + 幂等取消 + scan_not_found', async () => {
  // 上一用例末尾对 dataDir 的完整扫描已完成：cancel-data 的库本轮未见 → 应被标 missing
  const missing = await call('list_databases', { status: 'missing', page_size: 100 })
  assert.ok(missing.items.some((d) => d.name === 'a.db' && d.path.includes('cancel-data')), '完整扫完时真丢失库仍被标 missing')
  // 幂等：对 canceled/completed 终态再 cancel → cancel_requested:false + 终态，无副作用
  const hist = meta.db.prepare("SELECT scan_id, status FROM scan_run WHERE status IN ('canceled','completed') ORDER BY started_at DESC LIMIT 2").all()
  for (const row of hist) {
    const r = await call('scan_cancel', { scan_id: row.scan_id })
    assert.equal(r.cancel_requested, false)
    assert.equal(r.status, row.status)
  }
  await assert.rejects(() => call('scan_cancel', { scan_id: 'scan-nonexistent' }), (e) => e.code === 'scan_not_found')
})

test('v3.1 早 cancel：startScan 后立即取消（消息监听先于 main 注册）→ canceled', async () => {
  const cancelDir = path.join(tmp, 'cancel-data')
  await call('scan_config', { action: 'set', roots: [cancelDir] })
  const start = await call('scan_start', { mode: 'full' })
  const c = await call('scan_cancel', { scan_id: start.scan_id }) // 同一 tick，Worker 可能尚未启动
  assert.equal(c.cancel_requested, true)
  const st = await poll(() => call('scan_status', { scan_id: start.scan_id }), (s) => s.status !== 'running', 100, 100)
  assert.equal(st.status, 'canceled', `极早 cancel 消息不得丢失: ${JSON.stringify(st)}`)
})

test('v3.1 terminate 兜底：先置预期退出标志，exit≠0 按 canceled 结算不误报 failed', async () => {
  // 独立 meta + 短宽限期 + 「卡死」Worker（同步忙循环，cancel 消息永远无法被处理）→ 必走 terminate 兜底
  const home2 = path.join(tmp, 'home2')
  const meta2 = new Meta(home2)
  meta2.recover()
  const stuckWorker = path.join(tmp, 'stuck-worker.mjs')
  fs.writeFileSync(stuckWorker, [
    "import { parentPort, workerData } from 'node:worker_threads'",
    "parentPort.postMessage({ type: 'progress', kind: 'scan', id: workerData.id, progress: { dirs_visited: 1, files_checked: 1, candidates_found: 0 } })",
    'const end = Date.now() + 60000',
    'while (Date.now() < end) { /* 同步忙循环：阻塞消息通道 */ }',
    'parentPort.close()',
  ].join('\n'))
  const ops2 = new Ops(meta2, pathToFileURL(stuckWorker), { cancelGraceMs: 300 })
  try {
    const start = ops2.startScan('full', [dataDir])
    await sleep(150) // 让 Worker 启动并进入忙循环
    const c = ops2.scanCancel(start.scan_id)
    assert.equal(c.cancel_requested, true)
    let st
    for (let i = 0; i < 50; i++) {
      st = ops2.scanStatus(start.scan_id)
      if (st.status !== 'running') break
      await sleep(100)
    }
    assert.equal(st.status, 'canceled', `terminate 兜底应落 canceled 而非 failed: ${JSON.stringify(st)}`)
    assert.ok(!meta2.lockHolder('scan'), 'scan 锁已释放')
    const again = ops2.startScan('incremental', [dataDir])
    assert.ok(!again.reused, '兜底后可立即再扫')
    // 收尾：取消第二个扫描，避免遗留 Worker
    ops2.scanCancel(again.scan_id)
    for (let i = 0; i < 50; i++) {
      if (ops2.scanStatus(again.scan_id).status !== 'running') break
      await sleep(100)
    }
  } finally {
    meta2.close()
  }
})
