import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const server = path.join(root, 'dist', 'server.mjs')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-backup-smoke-'))
const home = path.join(tmp, 'home')
const dataDir = path.join(tmp, 'data')
const backupDir = path.join(tmp, 'backups')
fs.mkdirSync(dataDir, { recursive: true })
fs.mkdirSync(backupDir, { recursive: true })

let pass = 0
let fail = 0
function check(name, cond) {
  if (cond) {
    pass++
    console.log(`  PASS ${name}`)
  } else {
    fail++
    console.error(`  FAIL ${name}`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function makeDb(file, wal = true) {
  const db = new DatabaseSync(file)
  if (wal) db.exec('PRAGMA journal_mode=WAL')
  db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)')
  const ins = db.prepare('INSERT INTO t(v) VALUES(?)')
  for (let i = 0; i < 50; i++) ins.run(`row-${i}`)
  db.close()
}

async function call(client, name, args) {
  const res = await client.callTool({ name, arguments: args })
  const text = res.content?.map((b) => b.text ?? '').join('') ?? ''
  return { isError: res.isError, data: JSON.parse(text) }
}

async function main() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [server],
    env: { ...process.env, SQLITE_BACKUP_HOME: home },
  })
  const client = new Client({ name: 'smoke', version: '0.0.0' })
  await client.connect(transport)
  console.log('stdio smoke：')

  const init = client.getServerVersion()
  check('initialize 返回 server 名称', init?.name === 'sqlite_backup')
  const instructions = client.getInstructions()
  check('initialize 携带 preset instructions', typeof instructions === 'string' && instructions.includes('run_backup_now'))

  const list = await client.listTools()
  check('tools/list 共 20 个工具（v3.1 +scan_cancel）', list.tools.length === 20)
  const names = new Set(list.tools.map((t) => t.name))
  const expected = ['scan_config', 'scan_start', 'scan_status', 'scan_cancel', 'list_databases', 'database_info', 'create_task', 'list_tasks', 'task_info', 'update_task', 'delete_task', 'run_backup_now', 'run_status', 'list_history', 'list_backups', 'verify_backup', 'prune_backups', 'restore_backup', 'restore_status', 'plugin_settings']
  check('20 工具名齐全', expected.every((n) => names.has(n)))

  const settings = await call(client, 'plugin_settings', { action: 'get' })
  check('plugin_settings get 默认 gzip', settings.data.settings?.default_options?.compression === 'gzip')
  check('plugin_settings 报告 meta_db_path', typeof settings.data.meta_db_path === 'string')
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  check('plugin_settings version 随包版本（W4）', settings.data.version === pkg.version)

  // 造 WAL 测试库并扫描
  const dbFile = path.join(dataDir, 'app.db')
  makeDb(dbFile)
  await call(client, 'scan_config', { action: 'set', roots: [dataDir], excludes: [] })
  const start = await call(client, 'scan_start', { mode: 'full' })
  check('scan_start 秒回 scan_id', typeof start.data.scan_id === 'string')
  let status
  for (let i = 0; i < 40; i++) {
    await sleep(300)
    status = await call(client, 'scan_status', { scan_id: start.data.scan_id })
    if (status.data.status !== 'running') break
  }
  check('扫描 completed', status.data.status === 'completed')
  const cancelDone = await call(client, 'scan_cancel', { scan_id: start.data.scan_id })
  check('scan_cancel 对已完成扫描幂等（false + 终态）', cancelDone.data.cancel_requested === false && cancelDone.data.status === 'completed')
  const dbs = await call(client, 'list_databases', {})
  const found = (dbs.data.items ?? []).find((d) => d.path.endsWith('app.db'))
  check('扫描发现测试库且 status=ok', found && found.status === 'ok')

  // 建任务 + 立即备份
  const task = await call(client, 'create_task', { name: '冒烟任务', db_ids: [found.db_id], target_dir: backupDir, schedule: { kind: 'daily', time: '02:30', time_zone: 'Asia/Shanghai' } })
  check('create_task 返回 host_schedule_request', task.data.host_schedule_request?.prompt?.includes('run_backup_now'))
  const hsr = task.data.host_schedule_request ?? {}
  check('host_schedule_request 平铺 daily 选择器（HH:mm:ss，无 kind/schedule 键）', hsr.daily?.time === '02:30:00' && hsr.daily?.time_zone === 'Asia/Shanghai' && !('kind' in hsr) && !('schedule' in hsr))
  const run = await call(client, 'run_backup_now', { task_id: task.data.task.task_id })
  check('run_backup_now 秒回 run_id', typeof run.data.run_id === 'string')
  let rs
  for (let i = 0; i < 60; i++) {
    await sleep(300)
    rs = await call(client, 'run_status', { run_id: run.data.run_id })
    if (rs.data.status !== 'running') break
  }
  check('备份 run completed', rs.data.status === 'completed')
  const backups = await call(client, 'list_backups', { reconcile: true })
  const bak = backups.data.items?.[0]
  check('备份产物 .db.gz 且磁盘存在', bak && bak.file_path.endsWith('.db.gz') && bak.exists_on_disk === true)
  const verify = await call(client, 'verify_backup', { backup_id: bak.backup_id, level: 'full' })
  check('verify_backup sha256_ok 且 integrity ok', verify.data.sha256_ok === true && verify.data.integrity === 'ok')

  await client.close()
  console.log(`\nstdio smoke 结果：${pass} 通过 / ${fail} 失败`)
  fs.rmSync(tmp, { recursive: true, force: true })
  process.exit(fail > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('smoke 异常:', e)
  try {
    fs.rmSync(tmp, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  process.exit(1)
})