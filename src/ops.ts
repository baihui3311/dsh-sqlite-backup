import { Worker } from 'node:worker_threads'
import fsSync from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { Meta, type Retention } from './meta.js'
import { fmtTime, normalizePath, pathHash, dbStem, sanitizeComponent, removeFile, statMtimeNs, toErr, type DomainError } from './util.js'
import type { BackupItemPayload, BackupItemResult } from './engine/backup.js'
import type { PlanResult } from './engine/restore.js'

interface LiveOp {
  kind: string
  progress?: Record<string, number>
  phase?: string
  seen?: Set<string>
  items?: Map<string, { phase: string; progress_pages?: number; retries?: number; error?: DomainError; backup_id?: string }>
  startedAt: number
  /** v3.1 §15.1：保留 Worker 引用（scan 取消 postMessage / terminate 兜底用）。 */
  worker?: Worker
  cancelRequested?: boolean
  /** terminate 兜底前先置位——exit code≠0 时按 canceled 结算而非误报 failed。 */
  expectExit?: boolean
  cancelTimer?: NodeJS.Timeout
}

interface TokenRecord {
  backup_id: string
  target_path: string
  snapshot: { size: number; mtime_ns: string } | null
  sha256: string
  expires: number
  used: boolean
}

interface PendingRun {
  run_id: string
  task_id: string | null
  items: BackupItemPayload[]
  trigger: 'manual' | 'schedule'
}

const TOKEN_TTL_MS = 10 * 60 * 1000

/** 操作管理器：请求作用域 Worker 生命周期 + meta 统一写入 + 锁/队列 + token。 */
export class Ops {
  private live = new Map<string, LiveOp>()
  private tokens = new Map<string, TokenRecord>()
  private activeBackup = new Set<string>()
  private pending: PendingRun[] = []
  private scanRunning: string | null = null

  constructor(
    private meta: Meta,
    private workerUrl: URL,
    /** cancelGraceMs：scan 取消协作宽限期（默认 10s，超时 terminate 兜底；测试可缩短）。 */
    private opts: { cancelGraceMs?: number } = {},
  ) {}

  // ---------- 通用 Worker ----------
  private spawn(op: string, id: string, payload: unknown): Worker {
    return new Worker(this.workerUrl, { workerData: { op, id, payload } })
  }

  /** 异步操作：消息路由到 meta，fire-and-forget。 */
  private runAsync(op: string, id: string, payload: unknown, kind: string): void {
    const live: LiveOp = { kind, startedAt: Date.now(), seen: kind === 'scan' ? new Set() : undefined, items: kind === 'backup' ? new Map() : undefined }
    this.live.set(id, live)
    const worker = this.spawn(op, id, payload)
    live.worker = worker
    worker.on('message', (msg: Record<string, unknown>) => this.route(msg, id))
    worker.on('error', (e) => {
      this.meta.log('error', kind, `Worker 异常: ${String(e?.message ?? e)}`, id)
      this.settleError(kind, id, toErr(e))
    })
    worker.on('exit', (code) => {
      const l = this.live.get(id)
      if (!l) return
      // v3.1 §15.1：terminate 兜底已置预期退出标志 → 按 canceled 结算（防 exit≠0 误报 failed）
      if (l.expectExit && kind === 'scan') {
        this.settleScanCanceled(id)
        return
      }
      // 非正常退出且仍 live → interrupted
      if (code !== 0) {
        this.settleError(kind, id, { code: 'worker_exit', message: `Worker 退出码 ${code}` })
      }
    })
  }

  /**  awaited 操作（plan/verify）：返回 Promise，done 解析、error 拒绝。 */
  private runAwaited<T>(op: string, id: string, payload: unknown): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const worker = this.spawn(op, id, payload)
      let settled = false
      worker.on('message', (msg: Record<string, unknown>) => {
        if (msg.type === 'done') {
          settled = true
          resolve(msg.result as T)
        } else if (msg.type === 'error') {
          settled = true
          reject(msg.error)
        } else if (msg.type === 'log') {
          this.meta.log(msg.level as 'info', msg.scope as string, msg.message as string, msg.ref_id as string)
        }
      })
      worker.on('error', (e) => {
        if (!settled) reject(toErr(e))
      })
      worker.on('exit', (code) => {
        if (!settled && code !== 0) reject({ code: 'worker_exit', message: `Worker 退出码 ${code}` })
      })
    })
  }

  // ---------- 消息路由 ----------
  private route(msg: Record<string, unknown>, id: string): void {
    const type = msg.type as string
    const live = this.live.get(id)
    if (type === 'progress' && live) {
      live.progress = msg.progress as Record<string, number>
      if (msg.kind === 'scan') this.updateScanProgress(id, live.progress)
    } else if (type === 'phase') {
      if (msg.kind === 'backup' && live?.items) {
        const dbId = msg.db_id as string
        const cur = live.items.get(dbId) ?? { phase: 'copy' }
        cur.phase = msg.phase as string
        if (msg.progress_pages !== undefined) cur.progress_pages = msg.progress_pages as number
        live.items.set(dbId, cur)
      } else if (msg.kind === 'restore' && live) {
        live.phase = msg.phase as string
        this.meta.db.prepare('UPDATE restore_run SET phase=? WHERE restore_id=?').run(msg.phase as string, id)
      }
    } else if (type === 'records' && msg.kind === 'scan') {
      this.upsertScanRecords(id, msg.items as ScanRecordLike[])
    } else if (type === 'item-done' && msg.kind === 'backup') {
      this.onBackupItemDone(id, msg.item as BackupItemResult)
    } else if (type === 'log') {
      this.meta.log(msg.level as 'info', msg.scope as string, msg.message as string, msg.ref_id as string, msg.context)
    } else if (type === 'done') {
      this.onDone(msg, id)
    } else if (type === 'error') {
      this.settleError(msg.kind as string, id, msg.error as DomainError)
    }
  }

  private updateScanProgress(id: string, p: Record<string, number>): void {
    this.meta.db
      .prepare('UPDATE scan_run SET dirs_visited=?, files_checked=? WHERE scan_id=?')
      .run(p.dirs_visited ?? 0, p.files_checked ?? 0, id)
  }

  private upsertScanRecords(scanId: string, items: ScanRecordLike[]): void {
    const live = this.live.get(scanId)
    const now = fmtTime()
    const selByPath = this.meta.db.prepare('SELECT db_id FROM database WHERE path=?')
    for (const r of items) {
      live?.seen?.add(r.path)
      const existing = selByPath.get(r.path) as { db_id: string } | undefined
      if (existing) {
        if (r.unchanged) {
          this.meta.db
            .prepare('UPDATE database SET last_seen_at=?, has_wal=?, has_shm=?, missing_since_scan_id=NULL WHERE db_id=?')
            .run(now, r.has_wal ? 1 : 0, r.has_shm ? 1 : 0, existing.db_id)
        } else {
          this.meta.db
            .prepare(
              'UPDATE database SET name=?, size=?, mtime_ns=?, header_status=?, has_wal=?, has_shm=?, page_size=?, journal_mode=?, last_seen_at=?, missing_since_scan_id=NULL WHERE db_id=?',
            )
            .run(r.name, r.size, r.mtime_ns, r.header_status, r.has_wal ? 1 : 0, r.has_shm ? 1 : 0, r.page_size, r.journal_mode, now, existing.db_id)
        }
      } else {
        const dbId = this.meta.newId('db')
        this.meta.db
          .prepare(
            'INSERT INTO database(db_id,path,name,size,mtime_ns,header_status,has_wal,has_shm,page_size,journal_mode,first_seen_at,last_seen_at,missing_since_scan_id,path_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          )
          .run(dbId, r.path, r.name, r.size, r.mtime_ns, r.header_status, r.has_wal ? 1 : 0, r.has_shm ? 1 : 0, r.page_size, r.journal_mode, now, now, null, pathHash(r.path))
      }
    }
  }

  private onDone(msg: Record<string, unknown>, id: string): void {
    const kind = msg.kind as string
    const now = fmtTime()
    if (kind === 'scan') {
      const live = this.live.get(id)
      if (live?.cancelTimer) clearTimeout(live.cancelTimer)
      const summary = (msg.summary ?? {}) as Record<string, number>
      const canceled = Boolean(msg.canceled)
      let missing = 0
      if (!canceled) {
        // 标记本轮未见到的旧记录为 missing。
        // v3.1 §15.1 必改点：取消分支跳过——未遍历 ≠ 丢失，否则未遍历盘的库被误标 missing。
        const seen = live?.seen ?? new Set<string>()
        const all = this.meta.db.prepare('SELECT db_id, path FROM database WHERE missing_since_scan_id IS NULL').all() as Array<{ db_id: string; path: string }>
        for (const row of all) {
          if (!seen.has(row.path)) {
            this.meta.db.prepare('UPDATE database SET missing_since_scan_id=? WHERE db_id=?').run(id, row.db_id)
            missing++
          }
        }
      }
      this.meta.db
        .prepare('UPDATE scan_run SET status=?, finished_at=?, dirs_visited=?, files_checked=?, candidates_found=?, new_count=?, changed_count=?, missing_count=? WHERE scan_id=?')
        .run(canceled ? 'canceled' : 'completed', now, summary.dirs_visited ?? 0, summary.files_checked ?? 0, summary.candidates_found ?? 0, summary.new ?? 0, summary.changed ?? 0, missing, id)
      this.meta.releaseLock('scan')
      this.scanRunning = null
      this.live.delete(id)
      this.meta.log(
        'info',
        'scan',
        canceled
          ? `扫描已取消：部分结果保留（候选 ${summary.candidates_found ?? 0}，新增 ${summary.new ?? 0}，变更 ${summary.changed ?? 0}），未标 missing`
          : `扫描完成：发现 ${summary.candidates_found ?? 0} 候选，新增 ${summary.new ?? 0}，变更 ${summary.changed ?? 0}，丢失 ${missing}`,
        id,
      )
    } else if (kind === 'backup') {
      this.settleBackupRun(id)
    } else if (kind === 'restore') {
      const result = (msg.result ?? {}) as { safety_copy_path?: string | null }
      this.meta.db
        .prepare('UPDATE restore_run SET status=?, phase=?, safety_copy_path=?, finished_at=? WHERE restore_id=?')
        .run('completed', 'done', result.safety_copy_path ?? null, now, id)
      this.live.delete(id)
      this.meta.log('info', 'restore', `恢复完成，留底: ${result.safety_copy_path ?? '无（目标原不存在）'}`, id)
    }
  }

  private settleError(kind: string, id: string, error: DomainError): void {
    const now = fmtTime()
    const live = this.live.get(id)
    if (live?.cancelTimer) clearTimeout(live.cancelTimer)
    if (kind === 'scan') {
      this.meta.db.prepare('UPDATE scan_run SET status=?, finished_at=?, error=? WHERE scan_id=?').run('failed', now, error.message, id)
      this.meta.releaseLock('scan')
      this.scanRunning = null
    } else if (kind === 'backup') {
      this.meta.db.prepare('UPDATE backup_run SET status=?, finished_at=?, error_brief=? WHERE run_id=?').run('failed', now, error.message, id)
      this.meta.releaseLocksByRun(id)
      this.activeBackup.delete(id)
      this.drainQueue()
    } else if (kind === 'restore') {
      this.meta.db.prepare('UPDATE restore_run SET status=?, finished_at=?, error=? WHERE restore_id=?').run('failed', now, error.message, id)
    }
    this.live.delete(id)
    this.meta.log('error', kind, error.message, id, error)
  }

  // ---------- 扫描 ----------
  startScan(mode: 'incremental' | 'full', rootsOverride?: string[]): { scan_id: string; mode: string; started_at: string; reused?: boolean } {
    if (this.scanRunning) {
      return { scan_id: this.scanRunning, mode, started_at: fmtTime(), reused: true }
    }
    const cfg = this.meta.scanConfig()
    const scanId = this.meta.newId('scan')
    const now = fmtTime()
    this.meta.acquireLock('scan', scanId)
    this.meta.db.prepare('INSERT INTO scan_run(scan_id,mode,status,started_at) VALUES(?,?,?,?)').run(scanId, mode, 'running', now)
    // 缓存快照供增量比对
    const rows = this.meta.db.prepare('SELECT db_id, path, size, mtime_ns FROM database').all() as Array<{ db_id: string; path: string; size: number; mtime_ns: string }>
    const cache: Record<string, { db_id: string; size: number; mtime_ns: string }> = {}
    for (const r of rows) cache[r.path] = { db_id: r.db_id, size: r.size, mtime_ns: r.mtime_ns }
    this.scanRunning = scanId
    this.runAsync('scan', scanId, {
      scan_id: scanId,
      mode,
      roots: rootsOverride ?? cfg.roots,
      excludes: cfg.excludes,
      deep_scan: cfg.deep_scan,
      include_removable: cfg.include_removable,
      include_network: cfg.include_network,
      cache,
    }, 'scan')
    return { scan_id: scanId, mode, started_at: now }
  }

  scanStatus(scanId: string): Record<string, unknown> | null {
    const row = this.meta.db.prepare('SELECT * FROM scan_run WHERE scan_id=?').get(scanId) as Record<string, unknown> | undefined
    if (!row) return null
    const live = this.live.get(scanId)
    // 终态从持久化列重建（验收缺陷6：candidates_found 不再硬编码 0）
    const progress = live?.progress ?? { dirs_visited: row.dirs_visited, files_checked: row.files_checked, candidates_found: row.candidates_found ?? 0 }
    const out: Record<string, unknown> = { status: row.status, progress }
    if (row.status === 'completed') {
      out.summary = { new: row.new_count, changed: row.changed_count, missing: row.missing_count }
    } else if (row.status === 'canceled') {
      // v3.1 §15.1：canceled 终态重建部分 summary（不含 missing——未遍历 ≠ 丢失）
      out.summary = { new: row.new_count, changed: row.changed_count }
      out.canceled = true
    }
    if (live?.cancelRequested) out.cancel_requested = true
    if (row.error) out.error = row.error
    return out
  }

  /** v3.1 §15.1：请求取消进行中扫描（协作式，秒回）。已终态幂等；未知 id 报 scan_not_found。
   *  只能由显式调用触发——页面关闭/请求断连不取消（v1.4.1 R5 语义保持）。 */
  scanCancel(scanId: string): { ok: true; scan_id: string; cancel_requested: boolean; status: string } {
    const row = this.meta.db.prepare('SELECT status FROM scan_run WHERE scan_id=?').get(scanId) as { status: string } | undefined
    if (!row) throw { code: 'scan_not_found', message: `scan_id 不存在: ${scanId}` }
    const live = this.live.get(scanId)
    if (row.status !== 'running' || !live) {
      return { ok: true, scan_id: scanId, cancel_requested: false, status: row.status }
    }
    if (!live.cancelRequested) {
      live.cancelRequested = true
      live.worker?.postMessage({ type: 'cancel' })
      this.meta.log('info', 'scan', '收到取消请求（协作式；已入库部分结果保留，不标 missing）', scanId)
      // 兜底：宽限期（默认 10s）后仍 live → terminate。先置预期退出标志再 terminate，
      // 否则 exit code≠0 走 settleError 误报 failed。数据安全：记录入库全在主线程消息路由。
      const timer = setTimeout(() => {
        const l = this.live.get(scanId)
        if (!l) return
        l.expectExit = true
        void l.worker?.terminate()
      }, this.opts.cancelGraceMs ?? 10000)
      timer.unref()
      live.cancelTimer = timer
    }
    return { ok: true, scan_id: scanId, cancel_requested: true, status: row.status }
  }

  /** terminate 兜底后的取消结算：canceled 终态 + 释放锁；不标 missing、不误报 failed。 */
  private settleScanCanceled(id: string): void {
    const live = this.live.get(id)
    if (live?.cancelTimer) clearTimeout(live.cancelTimer)
    this.meta.db.prepare('UPDATE scan_run SET status=?, finished_at=? WHERE scan_id=?').run('canceled', fmtTime(), id)
    this.meta.releaseLock('scan')
    this.scanRunning = null
    this.live.delete(id)
    this.meta.log('warn', 'scan', '扫描取消：Worker 宽限期内未退出，已强制终止（部分结果保留，未标 missing）', id)
  }

  // ---------- 备份 ----------
  startBackup(taskId: string | null, adhoc: { db_ids: string[]; target_dir: string; options?: Record<string, unknown> } | null, trigger: 'manual' | 'schedule'): { run_id: string; trigger: string; item_count: number; reused?: boolean } {
    // 同一任务并发触发 → 返回进行中 run_id
    if (taskId) {
      const running = this.meta.db.prepare("SELECT run_id FROM backup_run WHERE task_id=? AND status='running'").get(taskId) as { run_id: string } | undefined
      if (running) return { run_id: running.run_id, trigger, item_count: 0, reused: true }
    }
    const settings = this.meta.settings()
    let items: BackupItemPayload[]
    let targetDir: string
    let options = { ...settings.default_options }
    if (taskId) {
      const task = this.meta.db.prepare('SELECT * FROM task WHERE task_id=?').get(taskId) as Record<string, unknown> | undefined
      if (!task) throw { code: 'task_not_found', message: `任务不存在: ${taskId}` }
      targetDir = task.target_dir as string
      options = { ...options, ...(JSON.parse(task.options_json as string) as object) }
      const dbIds = (this.meta.db.prepare('SELECT db_id FROM task_item WHERE task_id=?').all(taskId) as Array<{ db_id: string }>).map((r) => r.db_id)
      items = this.buildItems(dbIds, targetDir, options)
    } else {
      if (!adhoc) throw { code: 'bad_args', message: '临时执行需提供 db_ids 与 target_dir' }
      targetDir = adhoc.target_dir
      options = { ...options, ...(adhoc.options ?? {}) }
      items = this.buildItems(adhoc.db_ids, targetDir, options)
    }
    if (items.length === 0) throw { code: 'empty_task', message: '任务无可备份的数据库（可能全为加密/损坏/丢失库）' }

    const runId = this.meta.newId('run')
    const now = fmtTime()
    this.meta.db
      .prepare('INSERT INTO backup_run(run_id,task_id,trigger,status,started_at,ok_count,fail_count) VALUES(?,?,?,?,?,?,?)')
      .run(runId, taskId, trigger, 'running', now, 0, 0)
    for (const it of items) it.run_id = runId
    const run: PendingRun = { run_id: runId, task_id: taskId, items, trigger }
    // 并发上限 + 同库互斥（I-3）：任一目标库锁被其他 run 持有 → 排队（事件驱动，无定时器）
    const dbLocked = items.some((it) => this.meta.lockHolder(`db:${it.db_id}`))
    if (this.activeBackup.size >= settings.max_concurrent_db_backups || dbLocked || !this.launchBackup(run)) {
      this.pending.push(run)
    }
    return { run_id: runId, trigger, item_count: items.length }
  }

  private buildItems(dbIds: string[], targetDir: string, options: BackupItemPayload['options']): BackupItemPayload[] {
    const items: BackupItemPayload[] = []
    for (const dbId of dbIds) {
      const db = this.meta.db.prepare('SELECT * FROM database WHERE db_id=?').get(dbId) as Record<string, unknown> | undefined
      if (!db) continue
      const status = db.missing_since_scan_id ? 'missing' : (db.header_status as string)
      items.push({
        run_id: '',
        db_id: dbId,
        source_path: db.path as string,
        target_dir: targetDir,
        path_hash: db.path_hash as string,
        stem: sanitizeComponent(dbStem(db.path as string)),
        db_status: status,
        options,
      })
    }
    return items
  }

  /** 逐库拿锁后才启动；任一锁被他人持有则回滚已拿锁并返回 false（I-3：调用方排队）。 */
  private launchBackup(run: PendingRun): boolean {
    const acquired: string[] = []
    for (const it of run.items) {
      if (this.meta.acquireLock(`db:${it.db_id}`, run.run_id)) {
        acquired.push(it.db_id)
      } else {
        for (const id of acquired) this.meta.releaseLockIfHolder(`db:${id}`, run.run_id)
        return false
      }
    }
    this.activeBackup.add(run.run_id)
    this.runAsync('backup', run.run_id, { items: run.items }, 'backup')
    return true
  }

  private drainQueue(): void {
    const settings = this.meta.settings()
    while (this.pending.length > 0 && this.activeBackup.size < settings.max_concurrent_db_backups) {
      const next = this.pending.shift() as PendingRun
      if (!this.launchBackup(next)) {
        // 目标库仍被占用 → 回队尾，等下一次完成事件再试
        this.pending.push(next)
        break
      }
    }
  }

  private onBackupItemDone(runId: string, item: BackupItemResult): void {
    const live = this.live.get(runId)
    const now = fmtTime()
    if (item.phase === 'done' && item.backup) {
      const backupId = this.meta.newId('bak')
      this.meta.db
        .prepare('INSERT INTO backup_file(backup_id,run_id,db_id,source_path,file_path,size,compressed,sha256,verify_status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(backupId, runId, item.db_id, item.backup.source_path, item.backup.file_path, item.backup.size, item.backup.compressed, item.backup.sha256, item.backup.verify_status, now)
      this.meta.db.prepare('UPDATE backup_run SET ok_count=ok_count+1 WHERE run_id=?').run(runId)
      live?.items?.set(item.db_id, { phase: 'done', retries: item.retries, backup_id: backupId })
      this.meta.releaseLockIfHolder(`db:${item.db_id}`, runId)
      // 自动保留清理
      const run = this.meta.db.prepare('SELECT task_id FROM backup_run WHERE run_id=?').get(runId) as { task_id: string | null }
      try {
        this.prune(run.task_id, false)
      } catch (e) {
        this.meta.log('warn', 'backup', `自动保留清理失败: ${String((e as Error)?.message ?? e)}`, runId)
      }
    } else {
      this.meta.db.prepare('UPDATE backup_run SET fail_count=fail_count+1 WHERE run_id=?').run(runId)
      const brief = item.error ? `${item.db_id}: ${item.error.message}` : `${item.db_id}: 失败`
      this.meta.db.prepare("UPDATE backup_run SET error_brief=COALESCE(error_brief||'; ','')||? WHERE run_id=?").run(brief, runId)
      live?.items?.set(item.db_id, { phase: 'failed', retries: item.retries, error: item.error })
      this.meta.releaseLockIfHolder(`db:${item.db_id}`, runId)
      this.meta.log('error', 'backup', brief, runId, item.error)
    }
  }

  private settleBackupRun(runId: string): void {
    const row = this.meta.db.prepare('SELECT ok_count, fail_count FROM backup_run WHERE run_id=?').get(runId) as { ok_count: number; fail_count: number }
    const status = row.fail_count === 0 ? 'completed' : row.ok_count === 0 ? 'failed' : 'partial'
    this.meta.db.prepare('UPDATE backup_run SET status=?, finished_at=? WHERE run_id=?').run(status, fmtTime(), runId)
    this.meta.releaseLocksByRun(runId)
    this.activeBackup.delete(runId)
    this.live.delete(runId)
    this.drainQueue()
  }

  runStatus(runId: string): Record<string, unknown> | null {
    const row = this.meta.db.prepare('SELECT * FROM backup_run WHERE run_id=?').get(runId) as Record<string, unknown> | undefined
    if (!row) return null
    const live = this.live.get(runId)
    const files = this.meta.db.prepare('SELECT db_id, backup_id FROM backup_file WHERE run_id=?').all(runId) as Array<{ db_id: string; backup_id: string }>
    const fileByDb = new Map(files.map((f) => [f.db_id, f.backup_id]))
    const items: unknown[] = []
    if (live?.items) {
      for (const [dbId, it] of live.items) {
        items.push({ db_id: dbId, phase: it.phase, progress_pages: it.progress_pages, backup_id: it.backup_id ?? fileByDb.get(dbId), error: it.error, retries: it.retries ?? 0 })
      }
    } else {
      const dbs = this.meta.db.prepare('SELECT db_id FROM backup_run br JOIN task_item ti ON br.task_id=ti.task_id WHERE br.run_id=?').all(runId) as Array<{ db_id: string }>
      if (row.status === 'running') {
        // 排队未启动（I-3）：无 live 流水，标记 queued 而非误报 failed
        for (const d of dbs) items.push({ db_id: d.db_id, phase: 'queued', retries: 0 })
      } else {
        // 终态：从历史重建；error 从 error_brief 回填（验收缺陷4）
        const errByDb = new Map<string, string>()
        for (const part of String(row.error_brief ?? '').split('; ')) {
          const idx = part.indexOf(': ')
          if (idx > 0) errByDb.set(part.slice(0, idx), part.slice(idx + 2))
        }
        const okDbs = new Set(files.map((f) => f.db_id))
        for (const d of dbs) {
          const msg = errByDb.get(d.db_id)
          items.push({ db_id: d.db_id, phase: okDbs.has(d.db_id) ? 'done' : 'failed', backup_id: fileByDb.get(d.db_id), retries: 0, error: msg ? { code: 'backup_failed', message: msg } : undefined })
        }
        if (dbs.length === 0) {
          for (const f of files) items.push({ db_id: f.db_id, phase: 'done', backup_id: f.backup_id, retries: 0 })
          // 临时 run 无 task_item：失败库从 error_brief 回填
          for (const [dbId, msg] of errByDb) {
            if (!fileByDb.has(dbId)) items.push({ db_id: dbId, phase: 'failed', retries: 0, error: { code: 'backup_failed', message: msg } })
          }
        }
      }
    }
    return { status: row.status, items, summary: { ok_count: row.ok_count, fail_count: row.fail_count }, error_brief: row.error_brief }
  }

  // ---------- 保留清理 ----------
  prune(taskId: string | null, dryRun: boolean): { candidates: Array<{ backup_id: string; file_path: string; reason: string }>; kept_min_guard: boolean; deleted?: string[] } {
    const settings = this.meta.settings()
    let retention: Retention = settings.default_retention
    if (taskId) {
      const task = this.meta.db.prepare('SELECT retention_json FROM task WHERE task_id=?').get(taskId) as { retention_json: string } | undefined
      if (task) retention = { ...settings.default_retention, ...(JSON.parse(task.retention_json) as Retention) }
    }
    const keepCount = retention.keep_count ?? 30
    const keepDays = retention.keep_days
    const rows = (
      taskId
        ? this.meta.db.prepare("SELECT bf.* FROM backup_file bf JOIN backup_run br ON bf.run_id=br.run_id WHERE br.task_id=? AND bf.pruned_at IS NULL AND bf.verify_status IN ('quick_ok','full_ok') ORDER BY bf.created_at DESC").all(taskId)
        : this.meta.db.prepare("SELECT bf.* FROM backup_file bf JOIN backup_run br ON bf.run_id=br.run_id WHERE br.task_id IS NULL AND bf.pruned_at IS NULL AND bf.verify_status IN ('quick_ok','full_ok') ORDER BY bf.created_at DESC").all()
    ) as Array<Record<string, unknown>>

    const byDb = new Map<string, Array<Record<string, unknown>>>()
    for (const r of rows) {
      const dbId = r.db_id as string
      if (!byDb.has(dbId)) byDb.set(dbId, [])
      byDb.get(dbId)!.push(r)
    }
    const candidates: Array<{ backup_id: string; file_path: string; reason: string }> = []
    let keptMinGuard = false
    const cutoff = keepDays ? Date.now() - keepDays * 86400000 : null
    for (const [, list] of byDb) {
      // list 已按 created_at DESC
      for (let i = 0; i < list.length; i++) {
        const r = list[i]
        const created = Date.parse(String(r.created_at).replace(' ', 'T'))
        const overCount = i >= keepCount
        const overDays = cutoff !== null && created < cutoff
        if (overCount || overDays) {
          if (i === list.length - 1 && list.length === 1) {
            keptMinGuard = true
            continue
          }
          // 保底：每个 db 至少留最新 1 份（i=0 永不删）
          if (i === 0) {
            keptMinGuard = true
            continue
          }
          candidates.push({ backup_id: r.backup_id as string, file_path: r.file_path as string, reason: overCount ? `超出 keep_count=${keepCount}` : `超出 keep_days=${keepDays}` })
        }
      }
    }
    if (dryRun) return { candidates, kept_min_guard: keptMinGuard }
    const deleted: string[] = []
    const now = fmtTime()
    for (const c of candidates) {
      try {
        if (fsSync.existsSync(c.file_path)) {
          fsSync.unlinkSync(c.file_path)
        }
        this.meta.db.prepare('UPDATE backup_file SET pruned_at=? WHERE backup_id=?').run(now, c.backup_id)
        deleted.push(c.backup_id)
      } catch (e) {
        this.meta.log('warn', 'backup', `清理失败 ${c.file_path}: ${String((e as Error)?.message ?? e)}`)
      }
    }
    return { candidates, kept_min_guard: keptMinGuard, deleted }
  }

  // ---------- 恢复 ----------
  async plan(backupId: string, targetPath: string): Promise<{ plan: PlanResult; confirm_token: string; expires_at: string }> {
    const bf = this.meta.db.prepare('SELECT * FROM backup_file WHERE backup_id=?').get(backupId) as Record<string, unknown> | undefined
    if (!bf) throw { code: 'backup_not_found', message: `备份不存在: ${backupId}` }
    if (!fsSync.existsSync(bf.file_path as string)) throw { code: 'backup_missing', message: '备份文件磁盘缺失，无法恢复' }
    // S-8：顺带清扫过期 token（内存表，进程生命周期内）
    const nowMs = Date.now()
    for (const [t, rec] of this.tokens) if (nowMs > rec.expires) this.tokens.delete(t)
    const id = this.meta.newId('plan')
    const result = await this.runAwaited<PlanResult>('restore-plan', id, {
      backup_id: backupId,
      file_path: bf.file_path,
      compressed: bf.compressed,
      sha256: bf.sha256,
      target_path: targetPath,
      safety_dir: this.meta.safetyDir,
      tmp_dir: this.meta.tmpDir,
    })
    // I-4：哈希不符不发 token（执行阶段还会再复核一次）
    if (!result.backup_verify.sha256_ok) {
      throw { code: 'backup_hash_mismatch', message: '备份文件哈希与登记不符（可能已被篡改或损坏），拒绝生成恢复确认 token' }
    }
    const token = randomBytes(16).toString('hex')
    const expires = Date.now() + TOKEN_TTL_MS
    this.tokens.set(token, { backup_id: backupId, target_path: targetPath, snapshot: result.target_snapshot, sha256: bf.sha256 as string, expires, used: false })
    return { plan: result, confirm_token: token, expires_at: fmtTime(new Date(expires)) }
  }

  validateToken(token: string, backupId: string, targetPath: string): TokenRecord {
    const rec = this.tokens.get(token)
    if (!rec) throw { code: 'invalid_token', message: 'confirm_token 无效（可能已使用或 server 重启失效），请重新计划' }
    if (rec.used) throw { code: 'token_used', message: 'confirm_token 已使用（一次性），请重新计划' }
    if (Date.now() > rec.expires) {
      this.tokens.delete(token)
      throw { code: 'token_expired', message: 'confirm_token 已过期（10 分钟 TTL），请重新计划' }
    }
    if (rec.backup_id !== backupId || normalizePath(rec.target_path) !== normalizePath(targetPath)) {
      throw { code: 'token_mismatch', message: 'confirm_token 与 backup_id/target 不匹配' }
    }
    // 快照绑定复核（bigint:true 保纳秒精度，I-2）
    if (rec.snapshot) {
      try {
        const st = fsSync.statSync(rec.target_path, { bigint: true })
        if (Number(st.size) !== rec.snapshot.size || statMtimeNs(st) !== rec.snapshot.mtime_ns) {
          this.tokens.delete(token)
          throw { code: 'snapshot_changed', message: '目标文件快照已变化，token 失效，请重新计划确认' }
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
          this.tokens.delete(token)
          throw { code: 'snapshot_changed', message: '目标文件已不存在，token 失效，请重新计划' }
        }
        throw e
      }
    }
    return rec
  }

  startRestoreExecute(backupId: string, targetPath: string, token: string): { restore_id: string } {
    const rec = this.validateToken(token, backupId, targetPath)
    rec.used = true
    this.tokens.delete(token)
    const bf = this.meta.db.prepare('SELECT * FROM backup_file WHERE backup_id=?').get(backupId) as Record<string, unknown>
    const restoreId = this.meta.newId('rst')
    const now = fmtTime()
    this.meta.db
      .prepare('INSERT INTO restore_run(restore_id,backup_id,target_path,status,phase,started_at) VALUES(?,?,?,?,?,?)')
      .run(restoreId, backupId, targetPath, 'running', 'verify', now)
    this.runAsync('restore', restoreId, {
      restore_id: restoreId,
      backup_id: backupId,
      file_path: bf.file_path,
      compressed: bf.compressed,
      sha256: bf.sha256,
      target_path: targetPath,
      target_snapshot: rec.snapshot,
      safety_dir: this.meta.safetyDir,
      tmp_dir: this.meta.tmpDir,
    }, 'restore')
    return { restore_id: restoreId }
  }

  restoreStatus(restoreId: string): Record<string, unknown> | null {
    const row = this.meta.db.prepare('SELECT * FROM restore_run WHERE restore_id=?').get(restoreId) as Record<string, unknown> | undefined
    if (!row) return null
    const live = this.live.get(restoreId)
    return { status: row.status, phase: live?.phase ?? row.phase, safety_copy_path: row.safety_copy_path, error: row.error }
  }

  async verify(backupId: string, level: 'quick' | 'full'): Promise<Record<string, unknown>> {
    const bf = this.meta.db.prepare('SELECT * FROM backup_file WHERE backup_id=?').get(backupId) as Record<string, unknown> | undefined
    if (!bf) throw { code: 'backup_not_found', message: `备份不存在: ${backupId}` }
    if (!fsSync.existsSync(bf.file_path as string)) throw { code: 'backup_missing', message: '备份文件磁盘缺失，无法校验' }
    const id = this.meta.newId('vrf')
    const result = await this.runAwaited<{ sha256_ok: boolean; integrity: string; errors: string[]; level: string }>('verify', id, {
      backup_id: backupId,
      file_path: bf.file_path,
      compressed: bf.compressed,
      sha256: bf.sha256,
      level,
      tmp_dir: this.meta.tmpDir,
    })
    const verifyStatus = result.sha256_ok && result.integrity === 'ok' ? (level === 'full' ? 'full_ok' : 'quick_ok') : 'failed'
    this.meta.db.prepare('UPDATE backup_file SET verify_status=? WHERE backup_id=?').run(verifyStatus, backupId)
    return { backup_id: backupId, sha256_ok: result.sha256_ok, integrity: result.integrity, errors: result.errors, level, checked_at: fmtTime() }
  }

  livePhase(id: string): string | undefined {
    return this.live.get(id)?.phase
  }

  /** I-6：database_info 的只读探测/schema 概要改走 Worker，主线程不做 SQLite 重活。 */
  async dbInfo(filePath: string): Promise<{ probe: { page_size: number | null; journal_mode: string | null; encoding: string | null } | null; schema: { table_count: number; table_names_top20: string[] } | null }> {
    const id = this.meta.newId('info')
    return this.runAwaited('db-info', id, { path: filePath })
  }
}

interface ScanRecordLike {
  path: string
  name: string
  size: number
  mtime_ns: string
  header_status: 'ok' | 'encrypted' | 'corrupt'
  has_wal: boolean
  has_shm: boolean
  page_size: number | null
  journal_mode: string | null
  unchanged: boolean
}