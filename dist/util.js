import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip, createGunzip } from 'node:zlib';
/** 生成插件发放的稳定短 id：前缀 + 8 位十六进制。 */
export function shortId(prefix) {
    return `${prefix}_${randomBytes(4).toString('hex')}`;
}
/** 规范化绝对路径：去 \\?\ 设备前缀 + 组件尾点/尾空格归一 + resolve 绝对化 + 分隔符归一 + 大小写归一（Windows）。
 *  这些形态在 Win32 下与常规路径等价（S-1：防黑名单前缀比对被绕过）。 */
export function normalizePath(p) {
    let s = p.trim().replace(/\//g, '\\');
    if (s.startsWith('\\\\?\\')) {
        s = s.slice(4);
        if (s.toUpperCase().startsWith('UNC\\'))
            s = '\\' + s.slice(4);
    }
    // Win32 会剥掉路径组件末尾的点/空格（保留首组件与 '.'/'..' 导航组件）
    s = s
        .split('\\')
        .map((c, i) => (i === 0 || c === '.' || c === '..' ? c : c.replace(/[. ]+$/g, '')))
        .join('\\');
    const abs = path.resolve(s);
    return abs.replace(/\//g, '\\').toLowerCase();
}
/** 路径消歧哈希：sha256(规范化路径) 前 8 位。 */
export function pathHash(normalized) {
    return createHash('sha256').update(normalized).digest('hex').slice(0, 8);
}
function pad(n) {
    return n < 10 ? `0${n}` : String(n);
}
/** 本地时区时间戳 YYYY-MM-DD HH:mm:ss。 */
export function fmtTime(d = new Date()) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
/** 备份目录用的本地月份 YYYY-MM。 */
export function fmtMonth(d = new Date()) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}
/** 备份文件名时间戳 YYYY-MM-DD_HHmmss（本地时区）。 */
export function fmtStamp(d = new Date()) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
/** 流式计算文件 sha256（64 位十六进制）。 */
export async function sha256File(file) {
    const hash = createHash('sha256');
    await pipeline(createReadStream(file), hash);
    return hash.digest('hex');
}
/** gzip 压缩单文件（node:zlib 内置）。 */
export async function gzipFile(src, dest) {
    await pipeline(createReadStream(src), createGzip(), createWriteStream(dest));
}
/** gzip 解压单文件。 */
export async function gunzipFile(src, dest) {
    await pipeline(createReadStream(src), createGunzip(), createWriteStream(dest));
}
/** 备份命名组件消毒：去非法字符与控制字符。 */
export function sanitizeComponent(name) {
    return name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim() || 'db';
}
/** 去掉 SQLite 扩展名得到 stem。 */
export function dbStem(filePath) {
    const base = path.basename(filePath);
    return base.replace(/\.(db|sqlite|sqlite3|db3)$/i, '');
}
/** 构造结构化错误对象。 */
export function err(code, message) {
    return { code, message };
}
/** 判断是否瞬态错误（可重试）：SQLITE_BUSY/locked/共享冲突/临时 IO。 */
export function isTransient(e) {
    const msg = String(e?.message ?? e).toUpperCase();
    const code = e?.code ?? '';
    return (msg.includes('SQLITE_BUSY') ||
        msg.includes('DATABASE IS LOCKED') ||
        msg.includes('DATABASE TABLE IS LOCKED') ||
        code === 'EBUSY' ||
        code === 'EPERM' ||
        msg.includes('SHARING VIOLATION'));
}
/** 错误转结构化对象。 */
export function toErr(e, fallbackCode = 'internal_error') {
    if (e && typeof e === 'object' && 'code' in e && 'message' in e) {
        return { code: String(e.code), message: String(e.message) };
    }
    const code = e?.code;
    return { code: code ? String(code) : fallbackCode, message: String(e?.message ?? e) };
}
export async function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}
/** 确保目录存在（递归）。 */
export async function ensureDir(dir) {
    await fs.mkdir(dir, { recursive: true });
}
/** 安全删除文件（不存在时忽略）。 */
export async function removeFile(file) {
    try {
        await fs.unlink(file);
    }
    catch (e) {
        if (e?.code !== 'ENOENT')
            throw e;
    }
}
/** 目标盘剩余空间是否 ≥ 需求字节。statfs 不可用时返回 true（不阻断）。 */
export async function hasFreeSpace(dir, needed) {
    try {
        const st = await fs.statfs(dir);
        return Number(st.bavail) * Number(st.bsize) >= needed;
    }
    catch {
        return true;
    }
}
/** 取 stat 的纳秒 mtime 字符串。注意：mtimeNs 仅在 stat(path, { bigint: true }) 时提供（I-2），
 *  普通 stat 只有毫秒精度 mtimeMs，此处兜底换算会塌缩精度——调用方必须传 bigint:true。 */
export function statMtimeNs(st) {
    if (typeof st.mtimeNs === 'bigint')
        return String(st.mtimeNs);
    return String(BigInt(Math.round(Number(st.mtimeMs) * 1e6)));
}
/** SQLite magic 头（前 16 字节）。 */
export const SQLITE_MAGIC = 'SQLite format 3\u0000';
/** 读取文件前 100 字节判断是否 SQLite magic。 */
export async function readMagic(file) {
    let fh;
    try {
        fh = await fs.open(file, 'r');
        const buf = Buffer.alloc(100);
        const { bytesRead } = await fh.read(buf, 0, 100, 0);
        if (bytesRead < 16)
            return { isSqlite: false, header: buf.subarray(0, bytesRead) };
        const magic = buf.subarray(0, 16).toString('latin1');
        return { isSqlite: magic === SQLITE_MAGIC, header: buf };
    }
    finally {
        await fh?.close();
    }
}
