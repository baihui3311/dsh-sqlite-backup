import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import {
  ensureDir,
  fmtMonth,
  fmtStamp,
  gzipFile,
  hasFreeSpace,
  isTransient,
  removeFile,
  sha256File,
  sleep,
  toErr,
  err,
  type DomainError,
} from '../util.js'
import type { BackupOptions } from '../meta.js'
import { backupCopy, vacuumInto, runCheck } from './sqlite.js'

export interface BackupItemPayload {
  run_id: string
  db_id: string
  source_path: string
  target_dir: string
  path_hash: string
  stem: string
  db_status: string
  options: BackupOptions
}

export interface BackupItemResult {
  db_id: string
  path: string
  phase: 'done' | 'failed'
  backup?: {
    file_path: string
    size: number
    compressed: 'none' | 'gzip'
    sha256: string
    verify_status: 'pending' | 'quick_ok' | 'full_ok' | 'failed'
    source_path: string
  }
  error?: DomainError
  retries: number
}

type Post = (msg: unknown) => void

function backoffSchedule(base: number, retries: number): number[] {
  // 退避 5s→30s（base 默认 5）；第二次 30s
  const out: number[] = []
  for (let i = 0; i < retries; i++) out.push(i === 0 ? base * 1000 : 30000)
  return out
}

/** 单库备份流水线（含瞬态重试）。 */
export async function runBackupItem(p: BackupItemPayload, post: Post): Promise<BackupItemResult> {
  const phase = (ph: string, pages?: number) =>
    post({ type: 'phase', kind: 'backup', run_id: p.run_id, db_id: p.db_id, phase: ph, progress_pages: pages })

  const maxRetries = Math.max(0, p.options.max_retries ?? 2)
  const schedule = backoffSchedule(p.options.retry_backoff_seconds ?? 5, maxRetries)
  let attempt = 0
  let lastErr: DomainError = err('unknown', '未执行')

  while (attempt <= maxRetries) {
    try {
      const backup = await pipelineOnce(p, phase)
      return { db_id: p.db_id, path: p.source_path, phase: 'done', backup, retries: attempt }
    } catch (e) {
      lastErr = toErr(e)
      const transient = isTransient(e)
      if (!transient || attempt >= maxRetries) {
        return { db_id: p.db_id, path: p.source_path, phase: 'failed', error: lastErr, retries: attempt }
      }
      post({ type: 'log', level: 'warn', scope: 'backup', ref_id: p.run_id, message: `瞬态错误重试 ${attempt + 1}/${maxRetries}: ${lastErr.message}`, context: { db_id: p.db_id } })
      await sleep(schedule[attempt] ?? 30000)
      attempt++
    }
  }
  return { db_id: p.db_id, path: p.source_path, phase: 'failed', error: lastErr, retries: attempt }
}

async function pipelineOnce(
  p: BackupItemPayload,
  phase: (ph: string, pages?: number) => void,
): Promise<NonNullable<BackupItemResult['backup']>> {
  // 1. 前置检查
  let st
  try {
    st = await fs.stat(p.source_path)
  } catch {
    throw err('source_missing', `源库不存在或不可访问: ${p.source_path}`)
  }
  if (p.db_status !== 'ok') {
    throw err(`source_${p.db_status}`, `源库状态为 ${p.db_status}，不备份（加密/损坏/丢失库排除）`)
  }
  await ensureDir(p.target_dir)
  // S-2：gzip 期间明文副本与 .gz 并存，瞬时峰值高于源大小；统一按规格 §8.2 的 1.3× 预检
  const factor = 1.3
  const okSpace = await hasFreeSpace(p.target_dir, Math.ceil(st.size * factor))
  if (!okSpace) throw err('insufficient_space', `目标盘剩余空间不足（需 ≥ 源大小×${factor}）`)

  // 2. 一致性拷贝到同卷临时文件（finally 统一清理临时产物与伴生，缺陷3）
  const tmpRoot = path.join(p.target_dir, '.tmp')
  await ensureDir(tmpRoot)
  const tmpCopy = path.join(tmpRoot, `${p.run_id}_${p.db_id}.copy`)
  const gz = tmpCopy + '.gz'
  try {
    await removeFile(tmpCopy)
    phase('copy')
    if (p.options.method === 'vacuum_into') {
      vacuumInto(p.source_path, tmpCopy)
    } else {
      await backupCopy(p.source_path, tmpCopy, (total, remaining) => {
        phase('copy', total - remaining)
      })
    }

    // 3. 校验副本
    let verifyStatus: 'pending' | 'quick_ok' | 'full_ok' | 'failed' = 'pending'
    if (p.options.verify !== 'off') {
      phase('verify')
      const level = p.options.verify === 'full' ? 'full' : 'quick'
      const check = runCheck(tmpCopy, level)
      if (!check.ok) {
        throw err('verify_failed', `备份副本校验失败: ${check.errors.join('; ')}`)
      }
      verifyStatus = level === 'full' ? 'full_ok' : 'quick_ok'
    }

    // 4. 压缩 + sha256（最终产物）
    let artifact = tmpCopy
    const compressed = p.options.compression
    if (compressed === 'gzip') {
      phase('compress')
      await gzipFile(tmpCopy, gz)
      await removeFile(tmpCopy)
      artifact = gz
    }
    const sha256 = await sha256File(artifact)
    const artifactSize = (await fs.stat(artifact)).size

    // 5. 原子落位（同卷 rename）
    phase('place')
    const monthDir = path.join(p.target_dir, `${p.stem}-${p.path_hash}`, fmtMonth())
    await ensureDir(monthDir)
    const ext = compressed === 'gzip' ? '.db.gz' : '.db'
    const finalPath = path.join(monthDir, `${fmtStamp()}_${p.run_id.slice(-8)}${ext}`)
    fsSync.renameSync(artifact, finalPath)
    phase('done')
    return { file_path: finalPath, size: artifactSize, compressed, sha256, verify_status: verifyStatus, source_path: p.source_path }
  } finally {
    // 成功路径产物已 rename 离开（删除为 no-op）；失败路径清理明文/压缩临时文件与 -wal/-shm/-journal 伴生。
    // 尽力而为：清理失败不掩盖主错误（残留由启动清扫兜底，I-5）
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      await removeFile(tmpCopy + suffix).catch(() => {})
    }
    await removeFile(gz).catch(() => {})
  }
}