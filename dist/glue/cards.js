// 纯函数富渲染卡片：把 MCP 工具结果 JSON 投影为人类可读文本卡。
// 经 tools/post-execute 的 content 替换呈现，不改变程序化 value。
function fmtBytes(n) {
    if (!Number.isFinite(n))
        return '-';
    if (n < 1024)
        return `${n} B`;
    if (n < 1048576)
        return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1073741824)
        return `${(n / 1048576).toFixed(1)} MB`;
    return `${(n / 1073741824).toFixed(2)} GB`;
}
const STATUS_LABEL = {
    ok: '正常',
    encrypted: '加密',
    corrupt: '损坏',
    missing: '丢失',
    running: '运行中',
    completed: '完成',
    partial: '部分成功',
    failed: '失败',
    interrupted: '中断',
};
function label(s) {
    return STATUS_LABEL[s] ?? s;
}
/** 返回卡片文本；无法识别时返回 null（交回宿主通用渲染）。 */
export function formatCard(tool, data) {
    if (!data || data.ok === false)
        return null;
    switch (tool) {
        case 'scan_status': {
            const p = (data.progress ?? {});
            const lines = [`📡 扫描 ${label(String(data.status))}`, `目录 ${p.dirs_visited ?? 0} · 文件 ${p.files_checked ?? 0} · 候选 ${p.candidates_found ?? 0}`];
            const s = data.summary;
            if (s)
                lines.push(`新增 ${s.new ?? 0} · 变更 ${s.changed ?? 0} · 丢失 ${s.missing ?? 0}`);
            return lines.join('\n');
        }
        case 'list_databases': {
            const items = (data.items ?? []);
            const head = `🗃 数据库（共 ${data.total}，本页 ${items.length}）`;
            const rows = items.slice(0, 20).map((r) => `· [${label(String(r.status))}] ${r.name}  ${fmtBytes(Number(r.size))}${r.has_wal ? ' · WAL' : ''}  (${r.db_id})`);
            return [head, ...rows].join('\n');
        }
        case 'list_tasks': {
            const items = (data.items ?? []);
            const head = `📋 备份任务（${items.length}）`;
            const rows = items.map((r) => {
                const warn = r.enabled && !r.host_schedule_id ? ' ⚠ 定时未绑定' : '';
                return `· ${r.name} (${r.task_id}) — ${r.schedule_summary} · ${r.db_count} 库${warn}`;
            });
            return [head, ...rows].join('\n');
        }
        case 'task_info': {
            const t = (data.task ?? {});
            const stats = (data.backup_stats ?? {});
            const lines = [`📋 任务 ${t.name}`, `周期：${t.schedule_summary}`, `目标：${t.target_dir}`, `备份：${stats.count ?? 0} 份 / ${fmtBytes(Number(stats.bytes ?? 0))}`];
            if (data.warning)
                lines.push(`⚠ ${data.warning}`);
            return lines.join('\n');
        }
        case 'run_status': {
            const items = (data.items ?? []);
            const s = (data.summary ?? {});
            const head = `💾 备份 ${label(String(data.status))}（成功 ${s.ok_count ?? 0} / 失败 ${s.fail_count ?? 0}）`;
            const rows = items.map((r) => `· ${r.db_id}: ${r.phase}${r.error ? ` ✗ ${r.error.message}` : ''}`);
            return [head, ...rows].join('\n');
        }
        case 'list_history': {
            const items = (data.items ?? []);
            const head = `🕓 备份历史（共 ${data.total}）`;
            const rows = items.slice(0, 15).map((r) => `· ${r.started_at} [${label(String(r.status))}] ${r.task_name ?? '临时'} ✓${r.ok_count} ✗${r.fail_count}${r.error_brief ? ` — ${r.error_brief}` : ''}`);
            return [head, ...rows].join('\n');
        }
        case 'list_backups': {
            const items = (data.items ?? []);
            const head = `📦 备份文件（共 ${data.total}）`;
            const rows = items.slice(0, 15).map((r) => `· ${r.created_at} ${fmtBytes(Number(r.size))} ${r.compressed} [${r.verify_status}]${r.exists_on_disk === false ? ' ⚠ 磁盘缺失' : ''} (${r.backup_id})`);
            return [head, ...rows].join('\n');
        }
        case 'restore_backup': {
            if (data.plan) {
                const p = data.plan;
                const bv = (p.backup_verify ?? {});
                const lines = [
                    '🛟 恢复计划（需经 ask_user_question 确认）',
                    `备份校验：sha256 ${bv.sha256_ok ? '✓' : '✗'} · 完整性 ${bv.integrity}`,
                    `目标：${p.target_path}${p.target_exists ? '（存在，将覆盖）' : '（新建）'}`,
                    `占用：${p.target_in_use ? '⚠ 被占用，执行将拒绝' : '空闲'}`,
                    `留底：${p.safety_copy_path ?? '无（目标原不存在）'}`,
                ];
                // S-4：补全校验错误明细与伴生替换提示，供人完整了解计划
                const errors = (bv.errors ?? []);
                if (errors.length)
                    lines.push(`校验错误：${errors.slice(0, 5).join('; ')}${errors.length > 5 ? ` …共 ${errors.length} 条` : ''}`);
                if (p.will_replace_wal_shm)
                    lines.push('将一并清理目标旧 -wal/-shm/-journal 伴生文件');
                lines.push(`token 有效期至 ${data.expires_at}`);
                return lines.join('\n');
            }
            if (data.restore_id)
                return `🛟 恢复执行中 restore_id=${data.restore_id}（用 restore_status 轮询）`;
            return null;
        }
        case 'restore_status': {
            const lines = [`🛟 恢复 ${label(String(data.status))} · 阶段 ${data.phase}`];
            if (data.safety_copy_path)
                lines.push(`留底：${data.safety_copy_path}`);
            if (data.error)
                lines.push(`✗ ${data.error}`);
            return lines.join('\n');
        }
        case 'plugin_settings': {
            const s = (data.settings ?? {});
            const opt = (s.default_options ?? {});
            const ret = (s.default_retention ?? {});
            return [
                '⚙ 插件设置',
                `并发 ${s.max_concurrent_db_backups} · 压缩 ${opt.compression} · 校验 ${opt.verify} · 重试 ${opt.max_retries}`,
                `保留 keep_count=${ret.keep_count ?? '-'} keep_days=${ret.keep_days ?? '-'} · 日志 ${s.log_retention_days} 天`,
                `元数据：${data.meta_db_path}`,
            ].join('\n');
        }
        default:
            return null;
    }
}
