import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { normalizePath, readMagic, statMtimeNs } from '../util.js';
import { probeReadOnly } from './sqlite.js';
const execFileAsync = promisify(execFile);
const SQLITE_EXT = new Set(['.db', '.sqlite', '.sqlite3', '.db3']);
/** 检测本地固定盘（DriveType=3），按配置追加可移动(2)/网络(4)。失败回退 C:\ 并告警（S-6）。 */
export async function detectRoots(includeRemovable, includeNetwork, post, refId) {
    const types = ['3'];
    if (includeRemovable)
        types.push('2');
    if (includeNetwork)
        types.push('4');
    const filter = types.map((t) => `DriveType=${t}`).join(' OR ');
    try {
        const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_LogicalDisk -Filter "${filter}" | Select-Object -ExpandProperty DeviceID`], { timeout: 15000, windowsHide: true });
        const drives = stdout
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter((s) => /^[A-Za-z]:$/.test(s))
            .map((d) => `${d}\\`);
        if (drives.length > 0)
            return drives;
    }
    catch {
        /* fall through */
    }
    post?.({ type: 'log', level: 'warn', scope: 'scan', ref_id: refId, message: '盘符检测失败（PowerShell/WMI 不可用），扫描范围回退为仅 C:\\ 盘；可用 scan_config.roots 显式指定' });
    return ['C:\\'];
}
function isExcluded(dirPath, name, excludes) {
    const lowerName = name.toLowerCase();
    const full = normalizePath(dirPath);
    for (const ex of excludes) {
        const e = ex.trim();
        if (!e)
            continue;
        if (/^[a-zA-Z]:[\\/]/.test(e) || e.startsWith('\\\\')) {
            const ne = normalizePath(e);
            if (full === ne || full.startsWith(ne + '\\'))
                return true;
        }
        else if (lowerName === e.toLowerCase()) {
            return true;
        }
    }
    return false;
}
export async function runScan(payload, post, isCancelled) {
    const roots = payload.roots.length > 0
        ? payload.roots.map((r) => path.resolve(r))
        : await detectRoots(payload.include_removable, payload.include_network, post, payload.scan_id);
    let dirsVisited = 0;
    let filesChecked = 0;
    let candidatesFound = 0;
    let newCount = 0;
    let changedCount = 0;
    let encrypted = 0;
    let corrupt = 0;
    let batch = [];
    const flush = () => {
        if (batch.length > 0) {
            post({ type: 'records', kind: 'scan', items: batch });
            batch = [];
        }
    };
    const stack = [...roots];
    const partial = () => {
        flush();
        return { dirs_visited: dirsVisited, files_checked: filesChecked, candidates_found: candidatesFound, new: newCount, changed: changedCount, encrypted, corrupt, canceled: true };
    };
    while (stack.length > 0) {
        if (isCancelled?.())
            return partial();
        const dir = stack.pop();
        dirsVisited++;
        let entries;
        try {
            entries = await fs.readdir(dir, { withFileTypes: true });
        }
        catch (e) {
            post({ type: 'log', level: 'warn', scope: 'scan', ref_id: payload.scan_id, message: `无法读取目录 ${dir}: ${String(e?.message ?? e)}` });
            continue;
        }
        if (dirsVisited % 50 === 0) {
            post({ type: 'progress', kind: 'scan', id: payload.scan_id, progress: { dirs_visited: dirsVisited, files_checked: filesChecked, candidates_found: candidatesFound } });
        }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            let isSymlink = false;
            try {
                isSymlink = entry.isSymbolicLink();
            }
            catch {
                isSymlink = false;
            }
            if (isSymlink)
                continue; // 防环：跳过符号链接/reparse
            if (entry.isDirectory()) {
                if (isExcluded(full, entry.name, payload.excludes))
                    continue;
                stack.push(full);
                continue;
            }
            if (!entry.isFile())
                continue;
            filesChecked++;
            if (filesChecked % 50 === 0 && isCancelled?.())
                return partial();
            const ext = path.extname(entry.name).toLowerCase();
            let st;
            try {
                // bigint:true 才有纳秒 mtimeNs（I-2：同毫秒同大小的变更靠 ns 区分）
                st = await fs.stat(full, { bigint: true });
            }
            catch {
                continue;
            }
            const size = Number(st.size);
            const isExtCandidate = SQLITE_EXT.has(ext);
            const noExt = ext === '';
            let shouldCheck = false;
            if (isExtCandidate)
                shouldCheck = true;
            else if (noExt && size >= 512)
                shouldCheck = true;
            else if (payload.deep_scan)
                shouldCheck = true;
            if (!shouldCheck)
                continue;
            let magic;
            try {
                magic = await readMagic(full);
            }
            catch {
                continue;
            }
            const norm = normalizePath(full);
            const mtimeNs = statMtimeNs(st);
            const cached = payload.cache[norm];
            const hasWal = await exists(full + '-wal');
            const hasShm = await exists(full + '-shm');
            if (!magic.isSqlite) {
                // 扩展名命中但 magic 不符 → encrypted（疑似，含 SQLCipher 随机头）
                if (isExtCandidate) {
                    candidatesFound++;
                    encrypted++;
                    const unchanged = payload.mode === 'incremental' && cached && cached.size === size && cached.mtime_ns === mtimeNs;
                    if (!unchanged)
                        newCount += cached ? 0 : 1;
                    batch.push({ path: norm, name: entry.name, size, mtime_ns: mtimeNs, header_status: 'encrypted', has_wal: hasWal, has_shm: hasShm, page_size: null, journal_mode: null, unchanged: Boolean(unchanged) });
                    if (batch.length >= 200)
                        flush();
                }
                continue;
            }
            // magic 命中
            candidatesFound++;
            const unchanged = payload.mode === 'incremental' && cached && cached.size === size && cached.mtime_ns === mtimeNs;
            if (unchanged) {
                batch.push({ path: norm, name: entry.name, size, mtime_ns: mtimeNs, header_status: 'ok', has_wal: hasWal, has_shm: hasShm, page_size: null, journal_mode: null, unchanged: true });
                if (batch.length >= 200)
                    flush();
                continue;
            }
            if (cached)
                changedCount++;
            else
                newCount++;
            const probe = probeReadOnly(full);
            const status = probe ? 'ok' : 'corrupt';
            if (status === 'corrupt')
                corrupt++;
            batch.push({ path: norm, name: entry.name, size, mtime_ns: mtimeNs, header_status: status, has_wal: hasWal, has_shm: hasShm, page_size: probe?.page_size ?? null, journal_mode: probe?.journal_mode ?? null, unchanged: false });
            if (batch.length >= 200)
                flush();
        }
    }
    flush();
    return { dirs_visited: dirsVisited, files_checked: filesChecked, candidates_found: candidatesFound, new: newCount, changed: changedCount, encrypted, corrupt };
}
async function exists(p) {
    try {
        await fs.access(p);
        return true;
    }
    catch {
        return false;
    }
}
