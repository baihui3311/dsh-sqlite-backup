import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fmtTime, normalizePath, err } from './util.js';
const S = {
    str: (d) => ({ type: 'string', ...(d ? { description: d } : {}) }),
    num: (d) => ({ type: 'number', ...(d ? { description: d } : {}) }),
    bool: (d) => ({ type: 'boolean', ...(d ? { description: d } : {}) }),
    arr: (items, d) => ({ type: 'array', items, ...(d ? { description: d } : {}) }),
    obj: (properties, d) => ({ type: 'object', properties, ...(d ? { description: d } : {}) }),
};
function obj(properties, required = []) {
    return { type: 'object', properties, required, additionalProperties: false };
}
function requireStr(args, key) {
    const v = args[key];
    if (typeof v !== 'string' || v.trim() === '')
        throw err('bad_args', `参数 ${key} 必须为非空字符串`);
    return v;
}
function pageArgs(args) {
    const page = Math.max(1, Number(args.page ?? 1) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(args.page_size ?? 50) || 50));
    return { page, pageSize, offset: (page - 1) * pageSize };
}
const SYSTEM_WRITE_BLACKLIST = ['c:\\windows', 'c:\\program files', 'c:\\program files (x86)', 'c:\\programdata'];
/** S-1：经最近存在的祖先展开 8.3 短名/符号链接（realpathSync.native），目标可不存在。 */
function canonicalizeExisting(p) {
    let cur = path.resolve(p);
    const tail = [];
    for (;;) {
        try {
            return path.join(fsSync.realpathSync.native(cur), ...tail.reverse());
        }
        catch {
            const parent = path.dirname(cur);
            if (parent === cur)
                return p;
            tail.push(path.basename(cur));
            cur = parent;
        }
    }
}
function assertSafeRestoreTarget(target, meta) {
    if (!path.isAbsolute(target))
        throw err('bad_args', '恢复目标必须为绝对路径');
    // S-1：normalizePath 已剥 \\?\ 前缀与组件尾点；UNC/设备命名空间一律拒绝（恢复限本机盘符路径）
    const norms = [normalizePath(target), normalizePath(canonicalizeExisting(target))];
    for (const norm of norms) {
        if (norm.startsWith('\\\\'))
            throw err('forbidden_target', '恢复目标限本机盘符路径，禁止 UNC/设备路径');
        if (norm === normalizePath(meta.metaPath))
            throw err('forbidden_target', '恢复目标禁止指向 meta.db 自身');
        if (norm.startsWith(normalizePath(meta.home) + '\\'))
            throw err('forbidden_target', '恢复目标禁止指向插件元数据目录');
        for (const b of SYSTEM_WRITE_BLACKLIST) {
            if (norm === b || norm.startsWith(b + '\\'))
                throw err('forbidden_target', `恢复目标禁止指向系统关键目录: ${target}`);
        }
    }
    return target;
}
function validateSchedule(s) {
    if (!s || typeof s !== 'object')
        throw err('bad_args', 'schedule 必须为对象');
    const sch = s;
    if (!['daily', 'weekly', 'every', 'cron'].includes(sch.kind))
        throw err('bad_args', 'schedule.kind 必须为 daily/weekly/every/cron');
    if (sch.kind === 'daily' || sch.kind === 'weekly') {
        if (!sch.time || !/^\d{2}:\d{2}(:\d{2})?$/.test(sch.time))
            throw err('bad_args', 'daily/weekly 需 time=HH:mm 或 HH:mm:ss');
        const [h, m, sec] = sch.time.split(':').map(Number);
        if (h > 23 || m > 59 || (sec ?? 0) > 59)
            throw err('bad_args', 'time 超出范围（HH<24, mm/ss<60）');
        if (!sch.time_zone)
            throw err('bad_args', 'daily/weekly 需 time_zone（IANA）');
    }
    if (sch.kind === 'weekly') {
        if (!Array.isArray(sch.weekdays) ||
            sch.weekdays.length === 0 ||
            sch.weekdays.some((d) => !Number.isInteger(d) || d < 1 || d > 7) ||
            new Set(sch.weekdays).size !== sch.weekdays.length) {
            throw err('bad_args', 'weekly 需 weekdays（ISO 周一=1..周日=7，非空且不重复）');
        }
    }
    if (sch.kind === 'every') {
        if (typeof sch.every_seconds !== 'number' || !Number.isSafeInteger(sch.every_seconds) || sch.every_seconds < 60)
            throw err('bad_args', 'every 需 every_seconds ≥ 60（整数）');
    }
    if (sch.kind === 'cron') {
        if (!sch.expression || sch.expression.trim().split(/\s+/).length !== 5)
            throw err('bad_args', 'cron 需五字段 Vixie 表达式');
        if (!sch.time_zone)
            throw err('bad_args', 'cron 需 time_zone（IANA）');
    }
    return sch;
}
/** S-7：options/retention 枚举与数值白名单校验，非法即 bad_args（防审计字段失真）。 */
function validateOptions(o) {
    if (o === undefined || o === null)
        return;
    if (typeof o !== 'object')
        throw err('bad_args', 'options 必须为对象');
    const opt = o;
    const enums = [
        ['method', ['backup_api', 'vacuum_into']],
        ['compression', ['none', 'gzip']],
        ['verify', ['quick', 'full', 'off']],
    ];
    for (const [k, allowed] of enums) {
        if (opt[k] !== undefined && !allowed.includes(String(opt[k])))
            throw err('bad_args', `options.${k} 必须为 ${allowed.join('/')} 之一`);
    }
    for (const k of ['max_retries', 'retry_backoff_seconds']) {
        const v = opt[k];
        if (v !== undefined && (typeof v !== 'number' || v < 0))
            throw err('bad_args', `options.${k} 必须为 ≥0 的数值`);
    }
}
function validateRetention(o) {
    if (o === undefined || o === null)
        return;
    if (typeof o !== 'object')
        throw err('bad_args', 'retention 必须为对象');
    for (const k of ['keep_count', 'keep_days']) {
        const v = o[k];
        if (v !== undefined && (typeof v !== 'number' || v < 0 || !Number.isInteger(v)))
            throw err('bad_args', `retention.${k} 必须为 ≥0 的整数`);
    }
}
function scheduleSummary(s) {
    switch (s.kind) {
        case 'daily':
            return `每天 ${s.time}（${s.time_zone}）`;
        case 'weekly':
            return `每周 ${(s.weekdays ?? []).join(',')} ${s.time}（${s.time_zone}）`;
        case 'every':
            return `每 ${s.every_seconds} 秒`;
        case 'cron':
            return `cron ${s.expression}（${s.time_zone}）`;
    }
}
function toHms(time) {
    return /^\d{2}:\d{2}$/.test(time) ? `${time}:00` : time;
}
/** I-1：与宿主 schedule_create 入参逐字段对齐——平铺 title/prompt + 恰一个选择器键
 *  （after_seconds/at/every_seconds/daily/weekly/cron 白名单，无 kind/schedule 包装；
 *  DailyInput/WeeklyInput.time 为 HH:mm:ss；weekly.weekdays 为 ISO 周一=1..周日=7）。
 *  模型可把本对象原样作为 schedule_create 的 arguments。 */
function hostScheduleRequest(taskId, name, s) {
    const title = `SQLite 备份 · ${name}（${taskId}）`.slice(0, 120);
    const prompt = `执行 SQLite 备份任务 ${taskId}：调用 mcp__sqlite_backup__run_backup_now，参数 task_id=${taskId}，完成后向用户简报结果`;
    const req = { title, prompt };
    if (s.kind === 'daily') {
        req.daily = { time: toHms(s.time), time_zone: s.time_zone };
    }
    else if (s.kind === 'weekly') {
        req.weekly = { time: toHms(s.time), time_zone: s.time_zone, weekdays: s.weekdays };
    }
    else if (s.kind === 'every') {
        req.every_seconds = s.every_seconds;
    }
    else {
        req.cron = { expression: s.expression, time_zone: s.time_zone };
    }
    return req;
}
function effectiveStatus(row) {
    return row.missing_since_scan_id ? 'missing' : row.header_status;
}
/** 构造 20 个 MCP 工具（v3.1 起扫描组 5→6，新增 scan_cancel）。 */
export function createTools(meta, ops) {
    const tools = [];
    // ===== 扫描组 =====
    tools.push({
        name: 'scan_config',
        description: '读取/设置扫描配置（根目录、排除清单、deep_scan、可移动盘/网络盘开关）。根目录缺省=全部本地固定盘。',
        inputSchema: obj({
            action: { type: 'string', enum: ['get', 'set'] },
            roots: S.arr(S.str()),
            excludes: S.arr(S.str()),
            deep_scan: S.bool(),
            include_removable: S.bool(),
            include_network: S.bool(),
        }, ['action']),
        handler: (args) => {
            const action = requireStr(args, 'action');
            if (action === 'set') {
                const cur = meta.scanConfig();
                const next = {
                    roots: Array.isArray(args.roots) ? args.roots : cur.roots,
                    excludes: Array.isArray(args.excludes) ? args.excludes : cur.excludes,
                    deep_scan: typeof args.deep_scan === 'boolean' ? args.deep_scan : cur.deep_scan,
                    include_removable: typeof args.include_removable === 'boolean' ? args.include_removable : cur.include_removable,
                    include_network: typeof args.include_network === 'boolean' ? args.include_network : cur.include_network,
                };
                meta.setSetting('scan_config', next);
                return { ok: true, config: next };
            }
            return { ok: true, config: meta.scanConfig() };
        },
    });
    tools.push({
        name: 'scan_start',
        description: '启动后台扫描（异步，秒回 scan_id）。同一时刻仅一个扫描，重复启动返回进行中 scan_id。用 scan_status 轮询。',
        inputSchema: obj({ mode: { type: 'string', enum: ['incremental', 'full'] }, roots: S.arr(S.str(), '单次覆盖根目录') }),
        handler: (args) => {
            const mode = args.mode ?? 'incremental';
            const roots = Array.isArray(args.roots) ? args.roots : undefined;
            return { ok: true, ...ops.startScan(mode, roots) };
        },
    });
    tools.push({
        name: 'scan_status',
        description: '查询扫描进度与终态（running/completed/failed/interrupted/canceled）。canceled=用户主动取消（部分结果保留，summary 为部分统计、不含 missing）。',
        inputSchema: obj({ scan_id: S.str() }, ['scan_id']),
        handler: (args) => {
            const r = ops.scanStatus(requireStr(args, 'scan_id'));
            if (!r)
                throw err('scan_not_found', 'scan_id 不存在');
            return { ok: true, ...r };
        },
    });
    tools.push({
        name: 'scan_cancel',
        description: '请求取消进行中的扫描（协作式，秒回 cancel_requested:true；已入库部分结果保留、不标 missing）。已是终态则幂等返回 cancel_requested:false + 终态。仅由显式调用触发——页面关闭/请求断连不取消扫描。',
        inputSchema: obj({ scan_id: S.str() }, ['scan_id']),
        handler: (args) => ops.scanCancel(requireStr(args, 'scan_id')),
    });
    tools.push({
        name: 'list_databases',
        description: '读扫描缓存列出数据库（不触发磁盘遍历），支持筛选与分页，供勾选建任务。',
        inputSchema: obj({
            query: S.str('路径/名称子串'),
            status: { type: 'string', enum: ['ok', 'encrypted', 'corrupt', 'missing'] },
            has_wal: S.bool(),
            min_size: S.num(),
            page: S.num(),
            page_size: S.num(),
        }),
        handler: (args) => {
            const { pageSize, offset } = pageArgs(args);
            const where = [];
            const params = [];
            if (args.query) {
                where.push('(path LIKE ? OR name LIKE ?)');
                params.push(`%${args.query}%`, `%${args.query}%`);
            }
            if (args.status) {
                if (args.status === 'missing')
                    where.push('missing_since_scan_id IS NOT NULL');
                else {
                    where.push('missing_since_scan_id IS NULL AND header_status=?');
                    params.push(args.status);
                }
            }
            if (typeof args.has_wal === 'boolean') {
                where.push('has_wal=?');
                params.push(args.has_wal ? 1 : 0);
            }
            if (typeof args.min_size === 'number') {
                where.push('size>=?');
                params.push(args.min_size);
            }
            const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
            const total = meta.db.prepare(`SELECT COUNT(*) c FROM database ${clause}`).get(...params).c;
            const rows = meta.db.prepare(`SELECT * FROM database ${clause} ORDER BY last_seen_at DESC LIMIT ? OFFSET ?`).all(...params, pageSize, offset);
            const items = rows.map((r) => {
                const refs = meta.db.prepare('SELECT COUNT(*) c FROM task_item WHERE db_id=?').get(r.db_id).c;
                return {
                    db_id: r.db_id,
                    path: r.path,
                    name: r.name,
                    size: r.size,
                    mtime: r.mtime_ns,
                    status: effectiveStatus(r),
                    has_wal: Boolean(r.has_wal),
                    last_seen_at: r.last_seen_at,
                    in_tasks: refs,
                };
            });
            return { ok: true, total, items };
        },
    });
    tools.push({
        name: 'database_info',
        description: '只读打开取数据库 PRAGMA 元信息/schema 概要/任务引用/最近备份。加密/损坏库返回标记与证据，不强读。',
        inputSchema: obj({ db_id: S.str() }, ['db_id']),
        handler: async (args) => {
            const dbId = requireStr(args, 'db_id');
            const r = meta.db.prepare('SELECT * FROM database WHERE db_id=?').get(dbId);
            if (!r)
                throw err('db_not_found', 'db_id 不存在');
            const status = effectiveStatus(r);
            const taskRefs = meta.db.prepare('SELECT task_id FROM task_item WHERE db_id=?').all(dbId).map((x) => x.task_id);
            const lastBackup = meta.db.prepare("SELECT backup_id, created_at, verify_status FROM backup_file WHERE db_id=? AND pruned_at IS NULL ORDER BY created_at DESC LIMIT 1").get(dbId);
            const out = {
                ok: true,
                path: r.path,
                size: r.size,
                mtime: r.mtime_ns,
                page_size: r.page_size,
                journal_mode: r.journal_mode,
                has_wal: Boolean(r.has_wal),
                has_shm: Boolean(r.has_shm),
                status,
                task_refs: taskRefs,
                last_backup: lastBackup ?? null,
            };
            if (status === 'ok' && fsSync.existsSync(r.path)) {
                // I-6：quick_check/schema 读取在 Worker 内执行，主线程协议面不阻塞
                const info = await ops.dbInfo(r.path);
                if (info.probe) {
                    out.encoding = info.probe.encoding;
                    out.page_size = info.probe.page_size;
                    out.journal_mode = info.probe.journal_mode;
                    out.schema_summary = info.schema;
                }
            }
            else if (status === 'encrypted') {
                out.evidence = '扩展名命中但 magic 不符（疑似 SQLCipher 等加密格式），不备份';
            }
            else if (status === 'corrupt') {
                out.evidence = 'magic 命中但只读打开/PRAGMA 失败（损坏），不备份';
            }
            else if (status === 'missing') {
                out.evidence = `自扫描 ${r.missing_since_scan_id} 起未在磁盘见到`;
            }
            return out;
        },
    });
    // ===== 任务组 =====
    tools.push({
        name: 'create_task',
        description: '创建备份任务（只写定义与周期）。出参 host_schedule_request 已对齐宿主 schedule_create 入参（平铺 title/prompt+单一选择器键），模型可原样传入建立定时义务，拿到 ScheduleId 后用 update_task 回填绑定。加密/损坏/丢失库拒绝纳入。',
        inputSchema: obj({
            name: S.str(),
            db_ids: S.arr(S.str()),
            target_dir: S.str(),
            schedule: S.obj({ kind: S.str() }),
            options: S.obj({ method: S.str(), compression: S.str(), verify: S.str(), max_retries: S.num(), retry_backoff_seconds: S.num() }),
            retention: S.obj({ keep_count: S.num(), keep_days: S.num() }),
            enabled: S.bool(),
        }, ['name', 'db_ids', 'target_dir', 'schedule']),
        handler: (args) => {
            const name = requireStr(args, 'name');
            const dbIds = args.db_ids;
            if (!Array.isArray(dbIds) || dbIds.length === 0)
                throw err('bad_args', 'db_ids 至少 1 个');
            const targetDir = requireStr(args, 'target_dir');
            const schedule = validateSchedule(args.schedule);
            validateOptions(args.options);
            validateRetention(args.retention);
            // 校验库状态：拒绝加密/损坏/丢失
            const rejected = [];
            const valid = [];
            for (const dbId of dbIds) {
                const r = meta.db.prepare('SELECT * FROM database WHERE db_id=?').get(dbId);
                if (!r) {
                    rejected.push({ db_id: dbId, reason: '不存在' });
                    continue;
                }
                const st = effectiveStatus(r);
                if (st !== 'ok')
                    rejected.push({ db_id: dbId, reason: `状态 ${st}，不可备份` });
                else
                    valid.push(dbId);
            }
            if (valid.length === 0)
                throw err('no_valid_db', `无可纳入的库：${rejected.map((x) => `${x.db_id}(${x.reason})`).join('; ')}`);
            const settings = meta.settings();
            const options = { ...settings.default_options, ...(args.options ?? {}) };
            const retention = { ...settings.default_retention, ...(args.retention ?? {}) };
            const enabled = args.enabled === undefined ? true : Boolean(args.enabled);
            const taskId = meta.newId('task');
            const now = fmtTime();
            meta.db
                .prepare('INSERT INTO task(task_id,name,target_dir,schedule_json,host_schedule_id,options_json,retention_json,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
                .run(taskId, name, targetDir, JSON.stringify(schedule), null, JSON.stringify(options), JSON.stringify(retention), enabled ? 1 : 0, now, now);
            for (const dbId of valid)
                meta.db.prepare('INSERT OR IGNORE INTO task_item(task_id,db_id) VALUES(?,?)').run(taskId, dbId);
            const task = taskRow(meta, taskId);
            return { ok: true, task, rejected, host_schedule_request: hostScheduleRequest(taskId, name, schedule) };
        },
    });
    tools.push({
        name: 'list_tasks',
        description: '列出插件备份任务（周期摘要/绑定状态/最近结果/下次触发提示）。',
        inputSchema: obj({ include_disabled: S.bool(), page: S.num() }),
        handler: (args) => {
            const { pageSize, offset } = pageArgs(args);
            const clause = args.include_disabled ? '' : 'WHERE enabled=1';
            const rows = meta.db.prepare(`SELECT * FROM task ${clause} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(pageSize, offset);
            const items = rows.map((r) => taskSummary(meta, r));
            return { ok: true, items };
        },
    });
    tools.push({
        name: 'task_info',
        description: '任务完整定义 + 近 10 次 run + 备份统计 + 宿主绑定状态。绑定缺失（enabled 且 host_schedule_id 空）给出「定时未生效」警告。',
        inputSchema: obj({ task_id: S.str() }, ['task_id']),
        handler: (args) => {
            const taskId = requireStr(args, 'task_id');
            const r = meta.db.prepare('SELECT * FROM task WHERE task_id=?').get(taskId);
            if (!r)
                throw err('task_not_found', 'task_id 不存在');
            const recentRuns = meta.db.prepare('SELECT run_id,trigger,status,started_at,finished_at,ok_count,fail_count,error_brief FROM backup_run WHERE task_id=? ORDER BY started_at DESC LIMIT 10').all(taskId);
            const stats = meta.db.prepare("SELECT COUNT(*) c, COALESCE(SUM(size),0) bytes, MAX(created_at) last_ok FROM backup_file bf JOIN backup_run br ON bf.run_id=br.run_id WHERE br.task_id=? AND bf.pruned_at IS NULL AND bf.verify_status IN ('quick_ok','full_ok')").get(taskId);
            const dbIds = meta.db.prepare('SELECT db_id FROM task_item WHERE task_id=?').all(taskId).map((x) => x.db_id);
            const warning = r.enabled && !r.host_schedule_id ? '定时未生效：host_schedule_id 为空，请调宿主 schedule_create 后用 update_task 回填绑定' : undefined;
            return { ok: true, task: taskRow(meta, taskId), db_ids: dbIds, recent_runs: recentRuns, backup_stats: { count: stats.c, bytes: stats.bytes, last_success_at: stats.last_ok }, host_schedule_id: r.host_schedule_id, warning };
        },
    });
    tools.push({
        name: 'update_task',
        description: '更新任务字段。改周期时附宿主 schedule_update 模板（提示先 schedule_list 取完整 expected 记录）；host_schedule_id 用于回填绑定；停用提示同步删/停宿主任务。',
        inputSchema: obj({
            task_id: S.str(),
            name: S.str(),
            db_ids: S.arr(S.str()),
            target_dir: S.str(),
            schedule: S.obj({ kind: S.str() }),
            options: S.obj({}),
            retention: S.obj({}),
            enabled: S.bool(),
            host_schedule_id: S.str(),
        }, ['task_id']),
        handler: (args) => {
            const taskId = requireStr(args, 'task_id');
            const r = meta.db.prepare('SELECT * FROM task WHERE task_id=?').get(taskId);
            if (!r)
                throw err('task_not_found', 'task_id 不存在');
            validateOptions(args.options);
            validateRetention(args.retention);
            const sets = [];
            const params = [];
            let scheduleChanged = false;
            let newSchedule = null;
            if (typeof args.name === 'string') {
                sets.push('name=?');
                params.push(args.name);
            }
            if (typeof args.target_dir === 'string') {
                sets.push('target_dir=?');
                params.push(args.target_dir);
            }
            if (args.schedule) {
                newSchedule = validateSchedule(args.schedule);
                sets.push('schedule_json=?');
                params.push(JSON.stringify(newSchedule));
                scheduleChanged = true;
            }
            if (args.options) {
                const cur = JSON.parse(r.options_json);
                sets.push('options_json=?');
                params.push(JSON.stringify({ ...cur, ...args.options }));
            }
            if (args.retention) {
                const cur = JSON.parse(r.retention_json);
                sets.push('retention_json=?');
                params.push(JSON.stringify({ ...cur, ...args.retention }));
            }
            if (typeof args.enabled === 'boolean') {
                sets.push('enabled=?');
                params.push(args.enabled ? 1 : 0);
            }
            if (typeof args.host_schedule_id === 'string') {
                sets.push('host_schedule_id=?');
                params.push(args.host_schedule_id);
            }
            if (Array.isArray(args.db_ids)) {
                meta.db.prepare('DELETE FROM task_item WHERE task_id=?').run(taskId);
                for (const dbId of args.db_ids)
                    meta.db.prepare('INSERT OR IGNORE INTO task_item(task_id,db_id) VALUES(?,?)').run(taskId, dbId);
            }
            if (sets.length) {
                sets.push('updated_at=?');
                params.push(fmtTime(), taskId);
                meta.db.prepare(`UPDATE task SET ${sets.join(',')} WHERE task_id=?`).run(...params);
            }
            const out = { ok: true, task: taskRow(meta, taskId) };
            if (scheduleChanged && newSchedule) {
                out.host_schedule_action = {
                    action: 'schedule_update',
                    note: '宿主侧需先 schedule_list 取完整 expected 记录做比对更新',
                    host_schedule_id: r.host_schedule_id,
                    request: hostScheduleRequest(taskId, args.name ?? r.name, newSchedule),
                };
            }
            if (args.enabled === false && r.host_schedule_id) {
                out.hint = '任务已停用，请调宿主 schedule_delete 或停用对应宿主定时任务';
            }
            return out;
        },
    });
    tools.push({
        name: 'delete_task',
        description: '删除任务定义（不删历史与备份文件）。hint 提醒模型调宿主 schedule_delete 清除定时义务。',
        inputSchema: obj({ task_id: S.str() }, ['task_id']),
        handler: (args) => {
            const taskId = requireStr(args, 'task_id');
            const r = meta.db.prepare('SELECT * FROM task WHERE task_id=?').get(taskId);
            if (!r)
                throw err('task_not_found', 'task_id 不存在');
            meta.db.prepare('DELETE FROM task_item WHERE task_id=?').run(taskId);
            meta.db.prepare('DELETE FROM task WHERE task_id=?').run(taskId);
            return { ok: true, deleted: true, host_schedule_id: r.host_schedule_id, hint: r.host_schedule_id ? '请调宿主 schedule_delete 清除定时义务（需原 Session 绑定，由模型在当前会话完成）' : '无宿主绑定，无需额外清理' };
        },
    });
    // ===== 执行组 =====
    tools.push({
        name: 'run_backup_now',
        description: '立即执行备份（异步秒回 run_id）。按 task_id 执行，或临时 db_ids+target_dir+options（不留任务定义仍记历史）。同一任务并发触发返回进行中 run_id。用 run_status 轮询。',
        inputSchema: obj({
            task_id: S.str(),
            db_ids: S.arr(S.str()),
            target_dir: S.str(),
            options: S.obj({}),
            trigger: { type: 'string', enum: ['manual', 'schedule'] },
        }),
        handler: (args) => {
            const trigger = args.trigger ?? 'manual';
            validateOptions(args.options);
            if (typeof args.task_id === 'string' && args.task_id) {
                return { ok: true, ...ops.startBackup(args.task_id, null, trigger) };
            }
            const dbIds = args.db_ids;
            if (!Array.isArray(dbIds) || dbIds.length === 0 || typeof args.target_dir !== 'string')
                throw err('bad_args', '临时执行需 db_ids（≥1）与 target_dir');
            return { ok: true, ...ops.startBackup(null, { db_ids: dbIds, target_dir: args.target_dir, options: args.options }, trigger) };
        },
    });
    tools.push({
        name: 'run_status',
        description: '查询备份 run 进度与终态（running/completed/partial/failed/interrupted），逐库 phase 流水。',
        inputSchema: obj({ run_id: S.str() }, ['run_id']),
        handler: (args) => {
            const r = ops.runStatus(requireStr(args, 'run_id'));
            if (!r)
                throw err('run_not_found', 'run_id 不存在');
            return { ok: true, ...r };
        },
    });
    tools.push({
        name: 'list_history',
        description: '备份历史（run 级），失败告警的权威数据源。支持筛选与分页。',
        inputSchema: obj({ task_id: S.str(), db_id: S.str(), status: S.str(), trigger: S.str(), since: S.str(), until: S.str(), page: S.num() }),
        handler: (args) => {
            const { pageSize, offset } = pageArgs(args);
            const where = [];
            const params = [];
            if (args.task_id) {
                where.push('br.task_id=?');
                params.push(args.task_id);
            }
            if (args.db_id) {
                where.push('EXISTS(SELECT 1 FROM backup_file bf WHERE bf.run_id=br.run_id AND bf.db_id=?)');
                params.push(args.db_id);
            }
            if (args.status) {
                where.push('br.status=?');
                params.push(args.status);
            }
            if (args.trigger) {
                where.push('br.trigger=?');
                params.push(args.trigger);
            }
            if (args.since) {
                where.push('br.started_at>=?');
                params.push(args.since);
            }
            if (args.until) {
                where.push('br.started_at<=?');
                params.push(args.until);
            }
            const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
            const total = meta.db.prepare(`SELECT COUNT(*) c FROM backup_run br ${clause}`).get(...params).c;
            const rows = meta.db.prepare(`SELECT br.*, t.name task_name FROM backup_run br LEFT JOIN task t ON br.task_id=t.task_id ${clause} ORDER BY br.started_at DESC LIMIT ? OFFSET ?`).all(...params, pageSize, offset);
            const items = rows.map((r) => ({ run_id: r.run_id, task_name: r.task_name, trigger: r.trigger, started_at: r.started_at, finished_at: r.finished_at, status: r.status, ok_count: r.ok_count, fail_count: r.fail_count, error_brief: r.error_brief }));
            return { ok: true, total, items };
        },
    });
    tools.push({
        name: 'list_backups',
        description: '备份文件清单（file 级）。reconcile=true 核对磁盘存在性，标记被外部删除的文件。',
        inputSchema: obj({ db_id: S.str(), task_id: S.str(), page: S.num(), reconcile: S.bool() }),
        handler: (args) => {
            const { pageSize, offset } = pageArgs(args);
            const where = ['bf.pruned_at IS NULL'];
            const params = [];
            if (args.db_id) {
                where.push('bf.db_id=?');
                params.push(args.db_id);
            }
            if (args.task_id) {
                where.push('br.task_id=?');
                params.push(args.task_id);
            }
            const clause = `WHERE ${where.join(' AND ')}`;
            const total = meta.db.prepare(`SELECT COUNT(*) c FROM backup_file bf JOIN backup_run br ON bf.run_id=br.run_id ${clause}`).get(...params).c;
            const rows = meta.db.prepare(`SELECT bf.* FROM backup_file bf JOIN backup_run br ON bf.run_id=br.run_id ${clause} ORDER BY bf.created_at DESC LIMIT ? OFFSET ?`).all(...params, pageSize, offset);
            const reconcile = Boolean(args.reconcile);
            const items = rows.map((r) => {
                const item = { backup_id: r.backup_id, db_id: r.db_id, source_path: r.source_path, file_path: r.file_path, size: r.size, compressed: r.compressed, sha256: r.sha256, verify_status: r.verify_status, created_at: r.created_at, run_id: r.run_id };
                if (reconcile)
                    item.exists_on_disk = fsSync.existsSync(r.file_path);
                return item;
            });
            return { ok: true, total, items };
        },
    });
    tools.push({
        name: 'verify_backup',
        description: '对备份文件做哈希比对 + quick_check/integrity_check（压缩包先解压到临时目录），结果回写 backup_file。注意：数 GB 级备份的 full 校验可能逼近宿主 60s 调用超时，超大库建议 quick。',
        inputSchema: obj({ backup_id: S.str(), level: { type: 'string', enum: ['quick', 'full'] } }, ['backup_id']),
        handler: async (args) => {
            const level = args.level ?? 'quick';
            return { ok: true, ...(await ops.verify(requireStr(args, 'backup_id'), level)) };
        },
    });
    // ===== 保留与恢复组 =====
    tools.push({
        name: 'prune_backups',
        description: '按保留策略计算/执行清理。只删 backup_file 登记且校验成功的文件；保底至少留最新 1 份成功备份。dry_run 默认 true。',
        inputSchema: obj({ task_id: S.str(), dry_run: S.bool() }, ['task_id']),
        handler: (args) => {
            const taskId = requireStr(args, 'task_id');
            const dryRun = args.dry_run === undefined ? true : Boolean(args.dry_run);
            return { ok: true, ...ops.prune(taskId, dryRun) };
        },
    });
    tools.push({
        name: 'restore_backup',
        description: '两段式恢复。无 token=计划阶段（校验备份+探测占用+留底计划+一次性 token，10 分钟 TTL 绑定目标快照；哈希不符拒绝发 token）；带 token=执行阶段（秒回 restore_id，执行前再复核备份哈希）。确认必须经宿主 ask_user_question。注意：数 GB 级备份的计划阶段可能逼近宿主 60s 调用超时。',
        inputSchema: obj({ backup_id: S.str(), target: S.str('original 或新绝对路径'), confirm_token: S.str() }, ['backup_id', 'target']),
        handler: async (args) => {
            const backupId = requireStr(args, 'backup_id');
            const targetRaw = requireStr(args, 'target');
            const bf = meta.db.prepare('SELECT * FROM backup_file WHERE backup_id=?').get(backupId);
            if (!bf)
                throw err('backup_not_found', 'backup_id 不存在');
            let targetPath;
            if (targetRaw === 'original') {
                const db = meta.db.prepare('SELECT path FROM database WHERE db_id=?').get(bf.db_id);
                if (!db)
                    throw err('original_unknown', '无法解析 original 目标（源库记录缺失），请指定绝对路径');
                targetPath = db.path;
            }
            else {
                targetPath = targetRaw;
            }
            assertSafeRestoreTarget(targetPath, meta);
            if (typeof args.confirm_token === 'string' && args.confirm_token) {
                return { ok: true, ...ops.startRestoreExecute(backupId, targetPath, args.confirm_token) };
            }
            return { ok: true, ...(await ops.plan(backupId, targetPath)) };
        },
    });
    tools.push({
        name: 'restore_status',
        description: '恢复进度与终态（running/completed/failed/interrupted；phase verify/safety/stage/swap/done）。失败报告留底位置与现场状态。',
        inputSchema: obj({ restore_id: S.str() }, ['restore_id']),
        handler: (args) => {
            const r = ops.restoreStatus(requireStr(args, 'restore_id'));
            if (!r)
                throw err('restore_not_found', 'restore_id 不存在');
            return { ok: true, ...r };
        },
    });
    // ===== 设置组 =====
    tools.push({
        name: 'plugin_settings',
        description: '读取/设置插件全局设置（并发、默认选项、默认保留、日志保留天数）。元数据目录位置只读（由 SQLITE_BACKUP_HOME 决定）。',
        inputSchema: obj({
            action: { type: 'string', enum: ['get', 'set'] },
            max_concurrent_db_backups: S.num(),
            default_options: S.obj({}),
            default_retention: S.obj({}),
            log_retention_days: S.num(),
        }, ['action']),
        handler: (args) => {
            const action = requireStr(args, 'action');
            if (action === 'set') {
                validateOptions(args.default_options);
                validateRetention(args.default_retention);
                const cur = meta.settings();
                const next = {
                    max_concurrent_db_backups: typeof args.max_concurrent_db_backups === 'number' ? Math.max(1, args.max_concurrent_db_backups) : cur.max_concurrent_db_backups,
                    default_options: { ...cur.default_options, ...(args.default_options ?? {}) },
                    default_retention: { ...cur.default_retention, ...(args.default_retention ?? {}) },
                    log_retention_days: typeof args.log_retention_days === 'number' ? args.log_retention_days : cur.log_retention_days,
                };
                meta.setSetting('plugin_settings', next);
                meta.pruneLogs(next.log_retention_days);
                return { ok: true, settings: next, ...metaInfo(meta) };
            }
            return { ok: true, settings: meta.settings(), ...metaInfo(meta) };
        },
    });
    return tools;
}
/** W4（v1.5 缺陷，§15.4 批准顺带修）：version 随包版本读 package.json（dist/tools.js → 包根），不再硬编码。 */
const PKG_VERSION = (() => {
    try {
        const p = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
        return String(JSON.parse(fsSync.readFileSync(p, 'utf8')).version ?? '0.0.0');
    }
    catch {
        return '0.0.0';
    }
})();
function metaInfo(meta) {
    const v = meta.db.prepare('PRAGMA user_version').get();
    return { meta_db_path: meta.metaPath, safety_dir: meta.safetyDir, logs_dir: meta.logsDir, version: PKG_VERSION, schema_version: Number(v?.user_version ?? 0) };
}
function taskRow(meta, taskId) {
    const r = meta.db.prepare('SELECT * FROM task WHERE task_id=?').get(taskId);
    const schedule = JSON.parse(r.schedule_json);
    return {
        task_id: r.task_id,
        name: r.name,
        target_dir: r.target_dir,
        schedule,
        schedule_summary: scheduleSummary(schedule),
        host_schedule_id: r.host_schedule_id,
        options: JSON.parse(r.options_json),
        retention: JSON.parse(r.retention_json),
        enabled: Boolean(r.enabled),
        created_at: r.created_at,
        updated_at: r.updated_at,
    };
}
function taskSummary(meta, r) {
    const schedule = JSON.parse(r.schedule_json);
    const dbCount = meta.db.prepare('SELECT COUNT(*) c FROM task_item WHERE task_id=?').get(r.task_id).c;
    const lastRun = meta.db.prepare('SELECT status FROM backup_run WHERE task_id=? ORDER BY started_at DESC LIMIT 1').get(r.task_id);
    return {
        task_id: r.task_id,
        name: r.name,
        db_count: dbCount,
        target_dir: r.target_dir,
        schedule_kind: schedule.kind,
        schedule_summary: scheduleSummary(schedule),
        host_schedule_id: r.host_schedule_id,
        enabled: Boolean(r.enabled),
        last_run_status: lastRun?.status ?? null,
        next_backup_hint: r.enabled && !r.host_schedule_id ? '定时未绑定（需宿主 schedule_create）' : '以宿主任务页为准',
    };
}
