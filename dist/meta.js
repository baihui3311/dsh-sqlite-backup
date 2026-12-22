import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fmtTime, shortId } from './util.js';
export const DEFAULT_EXCLUDES = [
    'C:\\Windows',
    '$Recycle.Bin',
    'System Volume Information',
    'Recovery',
    'node_modules',
    '.git',
    '__pycache__',
    'Temp',
    'Cache',
    'Code Cache',
    'GPUCache',
];
export const DEFAULT_OPTIONS = {
    method: 'backup_api',
    compression: 'gzip',
    verify: 'quick',
    max_retries: 2,
    retry_backoff_seconds: 5,
};
export const DEFAULT_RETENTION = { keep_count: 30 };
export const DEFAULT_SETTINGS = {
    max_concurrent_db_backups: 2,
    default_options: { ...DEFAULT_OPTIONS },
    default_retention: { ...DEFAULT_RETENTION },
    log_retention_days: 30,
};
export const DEFAULT_SCAN_CONFIG = {
    roots: [],
    excludes: [...DEFAULT_EXCLUDES],
    deep_scan: false,
    include_removable: false,
    include_network: false,
};
const SCHEMA_VERSION = 2;
/** meta.db 升级备份保留份数（同目录 meta.db.bak-*）。 */
const META_BACKUP_KEEP = 5;
/** 插件私有 meta.db：主线程统一执笔。WAL + synchronous=FULL + busy_timeout=5000。
 *  迁移纪律（v0.3.5，N-2 重构）：基于 user_version 的顺序迁移链；每个 DDL 幂等（先查 table_info）；
 *  迁移前自动备份（checkpoint 后快照，保留最近 META_BACKUP_KEEP 份）；任一步失败保持旧库原样
 *  （不推进 user_version、绝不重建/清空）并抛可读错误；成功才逐级推进 user_version。
 *  打开时做完整性诊断：损坏/非库文件立即抛错并保留原文件，绝不静默重建。 */
export class Meta {
    db;
    home;
    metaPath;
    safetyDir;
    logsDir;
    tmpDir;
    constructor(home) {
        this.home = home;
        fs.mkdirSync(home, { recursive: true });
        this.metaPath = path.join(home, 'meta.db');
        this.safetyDir = path.join(home, 'safety');
        this.logsDir = path.join(home, 'logs');
        this.tmpDir = path.join(home, 'tmp');
        fs.mkdirSync(this.safetyDir, { recursive: true });
        fs.mkdirSync(this.logsDir, { recursive: true });
        fs.mkdirSync(this.tmpDir, { recursive: true });
        this.diagnoseExistingDb();
        this.db = new DatabaseSync(this.metaPath);
        this.db.exec('PRAGMA journal_mode=WAL');
        this.db.exec('PRAGMA synchronous=FULL');
        this.db.exec('PRAGMA busy_timeout=5000');
        try {
            this.migrate();
        }
        catch (e) {
            // 迁移/诊断失败：关闭句柄（防泄漏），错误继续上抛（库文件保持原样）
            try {
                this.db.close();
            }
            catch {
                /* ignore */
            }
            throw e;
        }
    }
    /** 打开前诊断既有 meta.db：非库/损坏文件绝不覆盖（保留原文件、抛可读错误）。
     *  0 字节文件视为可安全初始化的新库（SQLite 语义），但先留档 .zero-<时间戳> 以备排查。 */
    diagnoseExistingDb() {
        let st;
        try {
            st = fs.statSync(this.metaPath);
        }
        catch {
            return; // 首次启动：尚无库文件
        }
        if (st.size === 0) {
            // 0 字节：SQLite 会当新库；留档原文件防覆盖排查现场（历史数据可能因强杀/WAL 丢失曾到此形态）
            const keep = `${this.metaPath}.zero-${fmtTime().replace(/[: ]/g, '-')}`;
            try {
                fs.copyFileSync(this.metaPath, keep);
            }
            catch {
                /* 留档失败不阻塞初始化 */
            }
            return;
        }
        // 非 0 字节：校验 SQLite 文件头（16 字节 "SQLite format 3\0"）。损坏/被写坏的非库文件
        // 若放行会被 SQLite 当新库重建覆盖（用户「升级后变空库」的最危险形态）——此处 fail-closed。
        const fd = fs.openSync(this.metaPath, 'r');
        try {
            const header = Buffer.alloc(16);
            const read = fs.readSync(fd, header, 0, 16, 0);
            if (read < 16 || header.toString('latin1') !== 'SQLite format 3\0') {
                const keep = `${this.metaPath}.corrupt-${fmtTime().replace(/[: ]/g, '-')}`;
                try {
                    fs.copyFileSync(this.metaPath, keep);
                }
                catch {
                    /* 留档失败不影响抛错 */
                }
                throw new Error(`meta.db 不是有效的 SQLite 数据库（已保留原文件于 ${path.basename(keep)}）。` +
                    `可能原因：文件损坏或被其他程序改写。切勿删除该文件——可将它提供给排查；` +
                    `确认无需保留后自行移除或重命名，重启插件才会创建新库。`);
            }
        }
        finally {
            fs.closeSync(fd);
        }
    }
    /** 迁移前备份：checkpoint 落盘后快照主文件与 -wal/-shm，保留最近 META_BACKUP_KEEP 份。 */
    backupMetaForUpgrade(fromVersion) {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        const stamp = fmtTime().replace(/[: ]/g, '-');
        const bak = path.join(this.home, `meta.db.bak-v${fromVersion}-${stamp}`);
        fs.copyFileSync(this.metaPath, bak);
        for (const ext of ['-wal', '-shm']) {
            const src = this.metaPath + ext;
            if (fs.existsSync(src))
                fs.copyFileSync(src, bak + ext);
        }
        try {
            const baks = fs
                .readdirSync(this.home)
                .filter((n) => n.startsWith('meta.db.bak-'))
                .sort();
            for (const name of baks.slice(0, Math.max(0, baks.length - META_BACKUP_KEEP))) {
                fs.rmSync(path.join(this.home, name), { force: true });
            }
        }
        catch {
            /* 清理旧备份失败不影响迁移 */
        }
        return bak;
    }
    /** 幂等加列：先查 table_info，列已存在则跳过（重复启动/半完成迁移不抛错）。 */
    addColumnIfMissing(table, column, ddl) {
        const cols = this.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
        if (!cols.includes(column))
            this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
    migrate() {
        const row = this.db.prepare('PRAGMA user_version').get();
        const version = Number(row?.user_version ?? 0);
        if (!Number.isInteger(version) || version < 0) {
            throw new Error(`meta.db user_version 异常（${row?.user_version ?? 'null'}）：库文件可能损坏，原库未改动。`);
        }
        if (version > SCHEMA_VERSION) {
            // 来自更新版本插件的库：旧代码不得降级/改写（防止破坏新 schema）
            throw new Error(`meta.db schema 版本（user_version=${version}）高于当前插件支持的版本（${SCHEMA_VERSION}）：` +
                `请升级插件后再使用，原库未改动。`);
        }
        if (version >= SCHEMA_VERSION)
            return; // 已是当前 schema（幂等：不再备份、不再 DDL）
        let backupPath = '';
        try {
            backupPath = this.backupMetaForUpgrade(version);
        }
        catch (e) {
            throw new Error(`meta.db 迁移前备份失败（${String(e?.message ?? e)}）：为保守起见本次不迁移，原库未改动。` +
                `请检查 ${this.home} 的磁盘空间/权限后重启插件。`);
        }
        try {
            // 顺序迁移链：每级完成即推进 user_version（中途崩溃 → 下次从断点续迁，已完成的级别不重做）
            if (version < 1) {
                this.db.exec(`
          CREATE TABLE IF NOT EXISTS setting (
            key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS scan_run (
            scan_id TEXT PRIMARY KEY, mode TEXT NOT NULL, status TEXT NOT NULL,
            started_at TEXT NOT NULL, finished_at TEXT,
            dirs_visited INTEGER DEFAULT 0, files_checked INTEGER DEFAULT 0, candidates_found INTEGER DEFAULT 0,
            new_count INTEGER DEFAULT 0, changed_count INTEGER DEFAULT 0, missing_count INTEGER DEFAULT 0,
            error TEXT
          );
          CREATE TABLE IF NOT EXISTS database (
            db_id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
            size INTEGER NOT NULL, mtime_ns TEXT NOT NULL,
            header_status TEXT NOT NULL, has_wal INTEGER DEFAULT 0, has_shm INTEGER DEFAULT 0,
            page_size INTEGER, journal_mode TEXT,
            first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
            missing_since_scan_id TEXT, path_hash TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS task (
            task_id TEXT PRIMARY KEY, name TEXT NOT NULL, target_dir TEXT NOT NULL,
            schedule_json TEXT NOT NULL, host_schedule_id TEXT,
            options_json TEXT NOT NULL, retention_json TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS task_item (
            task_id TEXT NOT NULL, db_id TEXT NOT NULL, PRIMARY KEY (task_id, db_id)
          );
          CREATE TABLE IF NOT EXISTS backup_run (
            run_id TEXT PRIMARY KEY, task_id TEXT, trigger TEXT NOT NULL, status TEXT NOT NULL,
            started_at TEXT NOT NULL, finished_at TEXT,
            ok_count INTEGER DEFAULT 0, fail_count INTEGER DEFAULT 0, error_brief TEXT
          );
          CREATE TABLE IF NOT EXISTS backup_file (
            backup_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, db_id TEXT NOT NULL,
            source_path TEXT NOT NULL, file_path TEXT NOT NULL, size INTEGER NOT NULL,
            compressed TEXT NOT NULL, sha256 TEXT NOT NULL, verify_status TEXT NOT NULL,
            created_at TEXT NOT NULL, pruned_at TEXT
          );
          CREATE TABLE IF NOT EXISTS restore_run (
            restore_id TEXT PRIMARY KEY, backup_id TEXT NOT NULL, target_path TEXT NOT NULL,
            safety_copy_path TEXT, status TEXT NOT NULL, phase TEXT NOT NULL,
            started_at TEXT NOT NULL, finished_at TEXT, error TEXT
          );
          CREATE TABLE IF NOT EXISTS op_lock (
            scope TEXT PRIMARY KEY, run_id TEXT NOT NULL, acquired_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS event_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, level TEXT NOT NULL,
            scope TEXT NOT NULL, ref_id TEXT, message TEXT NOT NULL, context_json TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_backup_file_db ON backup_file(db_id);
          CREATE INDEX IF NOT EXISTS idx_backup_file_run ON backup_file(run_id);
          CREATE INDEX IF NOT EXISTS idx_backup_run_task ON backup_run(task_id);
          CREATE INDEX IF NOT EXISTS idx_event_log_ts ON event_log(ts);
        `);
                this.db.exec('PRAGMA user_version=1');
            }
            if (version < 2) {
                // v2：scan_run 终态持久化 candidates_found（验收缺陷6）——幂等（先查 table_info）
                this.addColumnIfMissing('scan_run', 'candidates_found', 'INTEGER DEFAULT 0');
                this.db.exec('PRAGMA user_version=2');
            }
        }
        catch (e) {
            // 迁移失败：保持旧库原样（user_version 未推进 → 下次启动从断点续迁；绝不 fallback 重建/清空）
            const msg = String(e?.message ?? e);
            throw new Error(`meta.db 迁移失败（user_version ${version}→${SCHEMA_VERSION}）：${msg}；` +
                `原库未推进版本、数据保持原样，迁移前备份：${path.basename(backupPath)}。` +
                `请勿删除 meta.db 与备份，排查后重启插件将从断点继续迁移。`);
        }
    }
    /** 启动恢复：running 操作改 interrupted、清 op_lock、清扫 tmp（含各目标目录的 .tmp/.restore-tmp，I-5）。 */
    recover() {
        const now = fmtTime();
        this.db.prepare(`UPDATE scan_run SET status='interrupted', finished_at=? WHERE status='running'`).run(now);
        this.db.prepare(`UPDATE backup_run SET status='interrupted', finished_at=? WHERE status='running'`).run(now);
        this.db.prepare(`UPDATE restore_run SET status='interrupted', finished_at=? WHERE status='running'`).run(now);
        this.db.exec('DELETE FROM op_lock');
        try {
            for (const name of fs.readdirSync(this.tmpDir)) {
                fs.rmSync(path.join(this.tmpDir, name), { recursive: true, force: true });
            }
        }
        catch {
            /* ignore */
        }
        // I-5：崩溃残留的暂存目录散布在各备份目标目录与恢复目标目录，启动时（无任何运行中操作）一并清扫
        const dirs = new Set();
        try {
            for (const r of this.db.prepare('SELECT DISTINCT target_dir FROM task').all())
                dirs.add(r.target_dir);
            for (const r of this.db.prepare('SELECT DISTINCT file_path FROM backup_file').all()) {
                // file_path = <target_dir>\<stem-hash>\<YYYY-MM>\<file>
                dirs.add(path.dirname(path.dirname(path.dirname(r.file_path))));
            }
            for (const r of this.db.prepare('SELECT DISTINCT target_path FROM restore_run').all())
                dirs.add(path.dirname(r.target_path));
        }
        catch {
            /* ignore */
        }
        for (const d of dirs) {
            for (const name of ['.tmp', '.restore-tmp']) {
                try {
                    fs.rmSync(path.join(d, name), { recursive: true, force: true });
                }
                catch {
                    /* ignore */
                }
            }
        }
    }
    close() {
        this.db.close();
    }
    // ---- setting ----
    getSetting(key, fallback) {
        const row = this.db.prepare('SELECT value_json FROM setting WHERE key=?').get(key);
        if (!row)
            return fallback;
        try {
            return { ...fallback, ...JSON.parse(row.value_json) };
        }
        catch {
            return fallback;
        }
    }
    setSetting(key, value) {
        const json = JSON.stringify(value);
        const now = fmtTime();
        this.db
            .prepare('INSERT INTO setting(key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at')
            .run(key, json, now);
    }
    scanConfig() {
        return this.getSetting('scan_config', DEFAULT_SCAN_CONFIG);
    }
    settings() {
        const s = this.getSetting('plugin_settings', DEFAULT_SETTINGS);
        return {
            ...s,
            default_options: { ...DEFAULT_OPTIONS, ...s.default_options },
            default_retention: { ...DEFAULT_RETENTION, ...s.default_retention },
        };
    }
    // ---- event_log ----
    log(level, scope, message, refId, context) {
        const ts = fmtTime();
        this.db
            .prepare('INSERT INTO event_log(ts,level,scope,ref_id,message,context_json) VALUES(?,?,?,?,?,?)')
            .run(ts, level, scope, refId ?? null, message, context === undefined ? null : JSON.stringify(context));
        try {
            const line = `${ts} [${level}] [${scope}]${refId ? ` [${refId}]` : ''} ${message}\n`;
            fs.appendFileSync(path.join(this.logsDir, `${ts.slice(0, 10)}.log`), line);
        }
        catch {
            /* ignore */
        }
    }
    pruneLogs(retentionDays) {
        if (!retentionDays || retentionDays <= 0)
            return;
        const cutoff = Date.now() - retentionDays * 86400000;
        try {
            for (const name of fs.readdirSync(this.logsDir)) {
                if (!name.endsWith('.log'))
                    continue;
                const day = name.slice(0, 10);
                const t = Date.parse(`${day}T00:00:00`);
                if (!Number.isNaN(t) && t < cutoff)
                    fs.rmSync(path.join(this.logsDir, name), { force: true });
            }
        }
        catch {
            /* ignore */
        }
        // S-8：event_log 同口径清理（ts 为本地 'YYYY-MM-DD HH:mm:ss'，字典序即时间序）
        try {
            this.db.prepare('DELETE FROM event_log WHERE ts < ?').run(fmtTime(new Date(cutoff)));
        }
        catch {
            /* ignore */
        }
    }
    // ---- op_lock ----
    acquireLock(scope, runId) {
        const existing = this.db.prepare('SELECT run_id FROM op_lock WHERE scope=?').get(scope);
        if (existing)
            return false;
        this.db.prepare('INSERT INTO op_lock(scope,run_id,acquired_at) VALUES(?,?,?)').run(scope, runId, fmtTime());
        return true;
    }
    releaseLock(scope) {
        this.db.prepare('DELETE FROM op_lock WHERE scope=?').run(scope);
    }
    /** 仅当锁仍归本 run 持有时释放（I-3：绝不误删他人锁）。 */
    releaseLockIfHolder(scope, runId) {
        this.db.prepare('DELETE FROM op_lock WHERE scope=? AND run_id=?').run(scope, runId);
    }
    releaseLocksByRun(runId) {
        this.db.prepare('DELETE FROM op_lock WHERE run_id=?').run(runId);
    }
    lockHolder(scope) {
        const row = this.db.prepare('SELECT run_id FROM op_lock WHERE scope=?').get(scope);
        return row?.run_id;
    }
    newId(prefix) {
        return shortId(prefix);
    }
}
