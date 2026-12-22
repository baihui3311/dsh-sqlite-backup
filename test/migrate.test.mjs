// v0.3.5 迁移机制回归（N-2 重构）：基于 user_version 的顺序迁移链 + 幂等 DDL +
// 迁移前自动备份 + 失败保持旧库原样 + 损坏库 fail-closed（绝不静默重建）。
// 手造「v1 schema + 真实数据」旧库 → 当前代码升级 → 断言数据完整。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { Meta } from '../dist/meta.js'

const V1_DDL = `
  CREATE TABLE setting (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE scan_run (
    scan_id TEXT PRIMARY KEY, mode TEXT NOT NULL, status TEXT NOT NULL,
    started_at TEXT NOT NULL, finished_at TEXT,
    dirs_visited INTEGER DEFAULT 0, files_checked INTEGER DEFAULT 0,
    new_count INTEGER DEFAULT 0, changed_count INTEGER DEFAULT 0, missing_count INTEGER DEFAULT 0,
    error TEXT
  );
  CREATE TABLE database (
    db_id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
    size INTEGER NOT NULL, mtime_ns TEXT NOT NULL,
    header_status TEXT NOT NULL, has_wal INTEGER DEFAULT 0, has_shm INTEGER DEFAULT 0,
    page_size INTEGER, journal_mode TEXT,
    first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
    missing_since_scan_id TEXT, path_hash TEXT NOT NULL
  );
  CREATE TABLE task (
    task_id TEXT PRIMARY KEY, name TEXT NOT NULL, target_dir TEXT NOT NULL,
    schedule_json TEXT NOT NULL, host_schedule_id TEXT,
    options_json TEXT NOT NULL, retention_json TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE task_item (task_id TEXT NOT NULL, db_id TEXT NOT NULL, PRIMARY KEY (task_id, db_id));
  CREATE TABLE backup_run (
    run_id TEXT PRIMARY KEY, task_id TEXT, trigger TEXT NOT NULL, status TEXT NOT NULL,
    started_at TEXT NOT NULL, finished_at TEXT,
    ok_count INTEGER DEFAULT 0, fail_count INTEGER DEFAULT 0, error_brief TEXT
  );
  CREATE TABLE backup_file (
    backup_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, db_id TEXT NOT NULL,
    source_path TEXT NOT NULL, file_path TEXT NOT NULL, size INTEGER NOT NULL,
    compressed TEXT NOT NULL, sha256 TEXT NOT NULL, verify_status TEXT NOT NULL,
    created_at TEXT NOT NULL, pruned_at TEXT
  );
  CREATE TABLE restore_run (
    restore_id TEXT PRIMARY KEY, backup_id TEXT NOT NULL, target_path TEXT NOT NULL,
    safety_copy_path TEXT, status TEXT NOT NULL, phase TEXT NOT NULL,
    started_at TEXT NOT NULL, finished_at TEXT, error TEXT
  );
  CREATE TABLE op_lock (scope TEXT PRIMARY KEY, run_id TEXT NOT NULL, acquired_at TEXT NOT NULL);
  CREATE TABLE event_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, level TEXT NOT NULL,
    scope TEXT NOT NULL, ref_id TEXT, message TEXT NOT NULL, context_json TEXT);
`

/** 手造 v1 旧库（user_version=1、无 candidates_found 列、含真实数据行）。 */
function makeV1Home() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-v1-'))
  const db = new DatabaseSync(path.join(home, 'meta.db'))
  db.exec(V1_DDL)
  db.exec('PRAGMA user_version=1')
  const now = '2026-12-01 10:00:00'
  for (let i = 0; i < 3; i++) {
    db.prepare(
      'INSERT INTO database(db_id,path,name,size,mtime_ns,header_status,has_wal,first_seen_at,last_seen_at,path_hash) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ).run(`db_old${i}`, `C:\\data\\db${i}.db`, `db${i}.db`, 1024 * (i + 1), '1790000000000000000', 'ok', 1, now, now, `h${i}`)
  }
  db.prepare(
    'INSERT INTO scan_run(scan_id,mode,status,started_at,finished_at,dirs_visited,files_checked,new_count,changed_count,missing_count) VALUES(?,?,?,?,?,?,?,?,?,?)',
  ).run('scan_old1', 'full', 'completed', now, now, 10, 100, 3, 0, 0)
  db.prepare(
    'INSERT INTO task(task_id,name,target_dir,schedule_json,options_json,retention_json,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
  ).run('task_old1', '旧任务', 'C:\\backups', '{}', '{}', '{}', 1, now, now)
  db.prepare('INSERT INTO task_item(task_id,db_id) VALUES(?,?)').run('task_old1', 'db_old0')
  db.prepare(
    'INSERT INTO backup_run(run_id,task_id,trigger,status,started_at,finished_at,ok_count,fail_count) VALUES(?,?,?,?,?,?,?,?)',
  ).run('run_old1', 'task_old1', 'manual', 'completed', now, now, 1, 0)
  db.close()
  return home
}

test('migrate: v1 旧库（含数据）升级到当前——数据完整、candidates_found 幂等加列、user_version 推进、自动备份', () => {
  const home = makeV1Home()
  const meta = new Meta(home)
  try {
    const uv = (meta.db.prepare('PRAGMA user_version').get()).user_version
    assert.equal(uv, 2, 'user_version 推进到 2')
    const cols = (meta.db.prepare('PRAGMA table_info(scan_run)').all()).map((c) => c.name)
    assert.ok(cols.includes('candidates_found'), 'v2 列已加')
    const dbs = meta.db.prepare('SELECT COUNT(*) AS n FROM database').get()
    assert.equal(dbs.n, 3, 'database 3 行保留')
    const row = meta.db.prepare('SELECT name, size FROM database WHERE db_id=?').get('db_old1')
    assert.equal(row.name, 'db1.db', '字段 name 完整')
    assert.equal(row.size, 2048, '字段 size 完整')
    const tasks = meta.db.prepare('SELECT COUNT(*) AS n FROM task').get()
    assert.equal(tasks.n, 1, 'task 保留')
    const runs = meta.db.prepare('SELECT scan_id, candidates_found FROM scan_run WHERE scan_id=?').get('scan_old1')
    assert.equal(runs.scan_id, 'scan_old1')
    assert.equal(runs.candidates_found, 0, '新列默认 0')
    const baks = fs.readdirSync(home).filter((n) => n.startsWith('meta.db.bak-'))
    assert.ok(baks.length >= 1, '升级前自动备份存在')
    // 备份内容可用且为 v1 形态（无 candidates_found）
    const bak = new DatabaseSync(path.join(home, baks[0]))
    const bakCols = (bak.prepare('PRAGMA table_info(scan_run)').all()).map((c) => c.name)
    assert.equal(bakCols.includes('candidates_found'), false, '备份是迁移前形态')
    bak.close()
  } finally {
    meta.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('migrate: 幂等——重复启动不报错、数据不变、不再产生新备份', () => {
  const home = makeV1Home()
  const m1 = new Meta(home)
  m1.close()
  const before = fs.readdirSync(home).filter((n) => n.startsWith('meta.db.bak-')).length
  const probe = new DatabaseSync(path.join(home, 'meta.db'))
  const rowsBefore = (probe.prepare('SELECT COUNT(*) AS n FROM database').get()).n
  probe.close()
  const m2 = new Meta(home) // 第二次启动（version=2）
  try {
    const after = fs.readdirSync(home).filter((n) => n.startsWith('meta.db.bak-')).length
    assert.equal(after, before, '已是当前 schema：不再备份')
    const rowsAfter = (m2.db.prepare('SELECT COUNT(*) AS n FROM database').get()).n
    assert.equal(rowsAfter, rowsBefore, '数据不变')
  } finally {
    m2.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('migrate: 备份保留最近 5 份（超过裁剪）', () => {
  const home = makeV1Home()
  for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(home, `meta.db.bak-v1-fake${i}`), 'x')
  const meta = new Meta(home)
  try {
    const baks = fs.readdirSync(home).filter((n) => n.startsWith('meta.db.bak-')).sort()
    assert.equal(baks.length, 5, '裁剪到 5 份')
  } finally {
    meta.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('migrate: 损坏库（非 SQLite 文件）fail-closed——抛可读错误、原文件字节保留、留档 .corrupt', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-bad-'))
  const metaPath = path.join(home, 'meta.db')
  const garbage = 'this is definitely not a sqlite database file'.repeat(4)
  fs.writeFileSync(metaPath, garbage)
  const before = fs.readFileSync(metaPath)
  let message = ''
  try {
    new Meta(home)
    assert.fail('应抛错而非静默重建')
  } catch (e) {
    message = String((e).message)
  }
  assert.ok(message.includes('不是有效的 SQLite 数据库'), '可读错误（实际：' + message.slice(0, 80) + '）')
  assert.equal(fs.readFileSync(metaPath).length, before.length, '原文件未被改动/重建')
  const kept = fs.readdirSync(home).filter((n) => n.startsWith('meta.db.corrupt-'))
  assert.equal(kept.length, 1, '损坏原文件已留档')
  fs.rmSync(home, { recursive: true, force: true })
})

test('migrate: 未来版本库（user_version=99）拒绝降级改写、原样保留', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-fut-'))
  const db = new DatabaseSync(path.join(home, 'meta.db'))
  db.exec('CREATE TABLE t(x)')
  db.exec('PRAGMA user_version=99')
  db.close()
  const before = fs.readFileSync(path.join(home, 'meta.db'))
  let message = ''
  try {
    new Meta(home) // 构造内 migrate：未来版本应抛
    assert.fail('应抛错而非降级改写')
  } catch (e) {
    message = String((e).message)
  }
  assert.ok(message.includes('高于当前插件支持的版本'), '明确提示升级插件（实际：' + message.slice(0, 80) + '）')
  const after = new DatabaseSync(path.join(home, 'meta.db'))
  const uv = (after.prepare('PRAGMA user_version').get()).user_version
  const t = after.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='t'").get()
  after.close()
  assert.equal(uv, 99, 'user_version 未被推进/降级')
  assert.ok(t, '未来版本库的表保留')
  void before
  fs.rmSync(home, { recursive: true, force: true })
})

test('migrate: 0 字节遗留文件留档 .zero 后按新库初始化；全新目录正常建表', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-zero-'))
  fs.writeFileSync(path.join(home, 'meta.db'), '')
  const meta = new Meta(home)
  try {
    const uv = (meta.db.prepare('PRAGMA user_version').get()).user_version
    assert.equal(uv, 2)
    const zeros = fs.readdirSync(home).filter((n) => n.startsWith('meta.db.zero-'))
    assert.equal(zeros.length, 1, '0 字节原文件留档')
  } finally {
    meta.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-new-'))
  const m = new Meta(fresh)
  try {
    const uv = (m.db.prepare('PRAGMA user_version').get()).user_version
    assert.equal(uv, 2, '全新库直接建至当前 schema')
  } finally {
    m.close()
    fs.rmSync(fresh, { recursive: true, force: true })
  }
})
