import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import {
  ensureDir,
  fmtStamp,
  gunzipFile,
  removeFile,
  sha256File,
  shortId,
  statMtimeNs,
  toErr,
  err,
} from '../util.js'
import { backupCopy, runCheck, probeInUse, probeReadOnly } from './sqlite.js'

type Post = (msg: unknown) => void

export interface PlanPayload {
  backup_id: string
  file_path: string
  compressed: 'none' | 'gzip'
  sha256: string
  target_path: string
  safety_dir: string
  tmp_dir: string
}

export interface PlanResult {
  backup_verify: { sha256_ok: boolean; integrity: 'ok' | 'errors'; errors: string[] }
  target_path: string
  target_exists: boolean
  target_in_use: boolean
  target_snapshot: { size: number; mtime_ns: string } | null
  safety_copy_path: string | null
  will_replace_wal_shm: boolean
  backup_sha256: string
}

/** 阶段一：校验备份 + 探测目标 + 生成留底计划（不修改现场）。 */
export async function restorePlan(p: PlanPayload, post: Post): Promise<PlanResult> {
  post({ type: 'phase', kind: 'restore-plan', phase: 'verify' })
  const actualSha = await sha256File(p.file_path)
  const sha256Ok = actualSha === p.sha256
  // 哈希不符时跳过解压/校验（被篡改的 gzip 可能解压抛错），直接给出失败结论（I-4）
  let check: { ok: boolean; errors: string[] }
  if (!sha256Ok) {
    check = { ok: false, errors: ['备份文件哈希与登记不符，跳过解压校验'] }
  } else {
    let checkFile = p.file_path
    let tmpDecomp: string | null = null
    if (p.compressed === 'gzip') {
      // 随机后缀防并发 plan/verify 同名互踩（S-3）
      tmpDecomp = path.join(p.tmp_dir, `plan_${p.backup_id}_${shortId('t')}.db`)
      await gunzipFile(p.file_path, tmpDecomp)
      checkFile = tmpDecomp
    }
    check = runCheck(checkFile, 'quick')
    if (tmpDecomp) await removeFile(tmpDecomp)
  }

  let targetExists = false
  let snapshot: { size: number; mtime_ns: string } | null = null
  let inUse = false
  try {
    const st = await fs.stat(p.target_path, { bigint: true })
    targetExists = true
    snapshot = { size: Number(st.size), mtime_ns: statMtimeNs(st) }
    inUse = probeInUse(p.target_path)
  } catch {
    targetExists = false
  }

  const safetyCopyPath = targetExists
    ? path.join(p.safety_dir, `${fmtStamp()}_${path.basename(p.target_path)}`)
    : null

  return {
    backup_verify: { sha256_ok: sha256Ok, integrity: check.ok ? 'ok' : 'errors', errors: check.errors },
    target_path: p.target_path,
    target_exists: targetExists,
    target_in_use: inUse,
    target_snapshot: snapshot,
    safety_copy_path: safetyCopyPath,
    will_replace_wal_shm: targetExists,
    backup_sha256: p.sha256,
  }
}

export interface ExecutePayload {
  restore_id: string
  backup_id: string
  file_path: string
  compressed: 'none' | 'gzip'
  sha256: string
  target_path: string
  target_snapshot: { size: number; mtime_ns: string } | null
  safety_dir: string
  tmp_dir: string
}

/** 阶段二：留底 → 暂存 → 原子替换 → 清理伴生。任何一步失败即停。 */
export async function restoreExecute(p: ExecutePayload, post: Post): Promise<{ safety_copy_path: string | null }> {
  const phase = (ph: string) => post({ type: 'phase', kind: 'restore', id: p.restore_id, phase: ph })

  // 6. 复核备份哈希（I-4：plan 与 execute 之间备份文件可能被篡改/损坏）+ 占用
  phase('verify')
  const actualSha = await sha256File(p.file_path)
  if (actualSha !== p.sha256) {
    throw err('backup_hash_mismatch', '备份文件哈希与登记不符（可能已被篡改或损坏），中止恢复')
  }
  let targetExists = false
  try {
    const st = await fs.stat(p.target_path, { bigint: true })
    targetExists = true
    if (p.target_snapshot && (Number(st.size) !== p.target_snapshot.size || statMtimeNs(st) !== p.target_snapshot.mtime_ns)) {
      throw err('snapshot_changed', '目标文件快照已变化，token 失效，请重新计划确认')
    }
    if (probeInUse(p.target_path)) {
      throw err('target_in_use', '恢复目标正被占用，请先关闭使用方后重试')
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') targetExists = false
    else throw e
  }

  // 7. 留底并验证可读
  let safetyPath: string | null = null
  if (targetExists) {
    phase('safety')
    await ensureDir(p.safety_dir)
    safetyPath = path.join(p.safety_dir, `${fmtStamp()}_${path.basename(p.target_path)}`)
    const probe = probeReadOnly(p.target_path)
    try {
      if (probe) {
        await backupCopy(p.target_path, safetyPath)
      } else {
        await fs.copyFile(p.target_path, safetyPath)
        post({ type: 'log', level: 'warn', scope: 'restore', ref_id: p.restore_id, message: '目标无法只读打开，采用文件级留底（可能不含未合并 WAL）' })
      }
      // 验证留底可读
      const safetyProbe = probeReadOnly(safetyPath)
      if (!safetyProbe && probe) {
        throw err('safety_failed', '留底副本无法读取，中止（绝不无留底覆盖）')
      }
    } catch (e) {
      throw err('safety_failed', `留底失败，中止恢复: ${String((e as Error)?.message ?? e)}`)
    }
  }

  // 8. 暂存到目标同卷临时文件 + integrity_check
  phase('stage')
  const targetDir = path.dirname(p.target_path)
  await ensureDir(targetDir)
  const stageDir = path.join(targetDir, '.restore-tmp')
  await ensureDir(stageDir)
  const stageFile = path.join(stageDir, `${p.restore_id}.db`)
  await removeFile(stageFile)
  try {
    if (p.compressed === 'gzip') await gunzipFile(p.file_path, stageFile)
    else await fs.copyFile(p.file_path, stageFile)
    const check = runCheck(stageFile, 'full')
    if (!check.ok) {
      await removeFile(stageFile)
      throw err('stage_verify_failed', `暂存备份 integrity_check 失败: ${check.errors.join('; ')}`)
    }
    // 9. 原子替换
    phase('swap')
    try {
      fsSync.renameSync(stageFile, p.target_path)
    } catch (e) {
      // 缺陷5：被打开目标在 Windows 上 rename 失败（EPERM/EBUSY/EACCES），归一为占用提示
      const code = (e as NodeJS.ErrnoException)?.code
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
        throw err('target_in_use', `恢复目标无法替换（正被占用或无替换权限，${code}）：${String((e as Error)?.message ?? e)}`)
      }
      throw e
    }
    // 清理旧伴生（防旧 WAL 污染新库）
    for (const suffix of ['-wal', '-shm', '-journal']) {
      await removeFile(p.target_path + suffix)
    }
  } catch (e) {
    await removeFile(stageFile)
    throw e
  } finally {
    try {
      await fs.rmdir(stageDir)
    } catch {
      /* ignore */
    }
  }
  phase('done')
  return { safety_copy_path: safetyPath }
}

export interface VerifyPayload {
  backup_id: string
  file_path: string
  compressed: 'none' | 'gzip'
  sha256: string
  level: 'quick' | 'full'
  tmp_dir: string
}

/** 校验备份文件：哈希比对 + quick/integrity_check（压缩包先解压）。 */
export async function verifyBackup(p: VerifyPayload): Promise<{ sha256_ok: boolean; integrity: 'ok' | 'errors'; errors: string[]; level: 'quick' | 'full' }> {
  const actual = await sha256File(p.file_path)
  const sha256Ok = actual === p.sha256
  let checkFile = p.file_path
  let tmp: string | null = null
  if (p.compressed === 'gzip') {
    // 随机后缀防并发 plan/verify 同名互踩（S-3）
    tmp = path.join(p.tmp_dir, `verify_${p.backup_id}_${shortId('t')}.db`)
    await gunzipFile(p.file_path, tmp)
    checkFile = tmp
  }
  const check = runCheck(checkFile, p.level)
  if (tmp) await removeFile(tmp)
  return { sha256_ok: sha256Ok, integrity: check.ok ? 'ok' : 'errors', errors: check.errors, level: p.level }
}