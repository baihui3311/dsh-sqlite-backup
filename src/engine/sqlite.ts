import { DatabaseSync, backup } from 'node:sqlite'
import fsSync from 'node:fs'

/** 只读打开源库取 PRAGMA 元信息；失败返回 null（加密/损坏）。 */
export function probeReadOnly(file: string): {
  page_size: number | null
  journal_mode: string | null
  encoding: string | null
} | null {
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(file, { readOnly: true })
    const pageSize = (db.prepare('PRAGMA page_size').get() as { page_size: number })?.page_size ?? null
    const jm = (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string })?.journal_mode ?? null
    const enc = (db.prepare('PRAGMA encoding').get() as { encoding: string })?.encoding ?? null
    // 触发实际读取以暴露损坏（page_size 可能缓存）
    db.prepare('PRAGMA quick_check').get()
    return { page_size: pageSize, journal_mode: jm, encoding: enc }
  } catch {
    return null
  } finally {
    try {
      db?.close()
    } catch {
      /* ignore */
    }
  }
}

/** 对副本执行 quick_check / integrity_check，返回 ok 或错误列表。 */
export function runCheck(file: string, level: 'quick' | 'full'): { ok: boolean; errors: string[] } {
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(file, { readOnly: true })
    const pragma = level === 'full' ? 'integrity_check' : 'quick_check'
    const rows = db.prepare(`PRAGMA ${pragma}`).all() as Array<Record<string, string>>
    const values = rows.map((r) => String(Object.values(r)[0]))
    const ok = values.length === 1 && values[0] === 'ok'
    return { ok, errors: ok ? [] : values }
  } catch (e) {
    return { ok: false, errors: [String((e as Error)?.message ?? e)] }
  } finally {
    try {
      db?.close()
    } catch {
      /* ignore */
    }
  }
}

/** 取 schema 概要（表数量 + 前 20 表名）。 */
export function schemaSummary(file: string): { table_count: number; table_names_top20: string[] } | null {
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(file, { readOnly: true })
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>
    const names = rows.map((r) => r.name)
    return { table_count: names.length, table_names_top20: names.slice(0, 20) }
  } catch {
    return null
  } finally {
    try {
      db?.close()
    } catch {
      /* ignore */
    }
  }
}

/** 一致性拷贝：node:sqlite 模块级 backup()（WAL 一致快照，页级进度）。 */
export async function backupCopy(
  source: string,
  dest: string,
  onProgress?: (totalPages: number, remainingPages: number) => void,
): Promise<number> {
  const src = new DatabaseSync(source, { readOnly: true })
  try {
    const total = await backup(src, dest, {
      rate: 256,
      progress: ({ totalPages, remainingPages }) => {
        onProgress?.(totalPages, remainingPages)
      },
    })
    return total
  } finally {
    try {
      src.close()
    } catch {
      /* ignore */
    }
  }
}

/** VACUUM INTO 方式拷贝（重组紧凑，无页级进度）。 */
export function vacuumInto(source: string, dest: string): void {
  const src = new DatabaseSync(source, { readOnly: true })
  try {
    const escaped = dest.replace(/'/g, "''")
    src.exec(`VACUUM INTO '${escaped}'`)
  } finally {
    try {
      src.close()
    } catch {
      /* ignore */
    }
  }
}

/** 探测目标是否被占用（S-5 修订）：
 *  - 目标不存在直接返回 false（绝不以打开动作创建 0 字节文件）；
 *  - 读写打开后 BEGIN IMMEDIATE 尝试拿写锁（busy_timeout=200），delete/WAL 模式的活动写事务均可检出；
 *  - 权限类失败（只读文件/ACL）不判占用；连接干净关闭时 SQLite 自动回收本连接创建的 -wal/-shm。
 *  固有限制：WAL 空闲连接不持写锁，探测不到——执行阶段以 rename 失败兜底（已归一为 target_in_use）。 */
export function probeInUse(file: string): boolean {
  if (!fsSync.existsSync(file)) return false
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(file)
    db.exec('PRAGMA busy_timeout=200')
    db.exec('BEGIN IMMEDIATE')
    db.exec('ROLLBACK')
    return false
  } catch (e) {
    const code = String((e as NodeJS.ErrnoException)?.code ?? '')
    const msg = String((e as Error)?.message ?? e).toUpperCase()
    if (code === 'EACCES' || code === 'EPERM' || msg.includes('READONLY')) return false
    return true
  } finally {
    try {
      db?.close()
    } catch {
      /* ignore */
    }
  }
}