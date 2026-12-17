import path from 'node:path';
import os from 'node:os';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Meta } from './meta.js';
import { Ops } from './ops.js';
import { createTools } from './tools.js';
import { PRESET_INSTRUCTIONS } from './preset.js';
import { toErr } from './util.js';
import { watchParent } from './lifecycle.js';
function resolveHome() {
    if (process.env.SQLITE_BACKUP_HOME)
        return path.resolve(process.env.SQLITE_BACKUP_HOME);
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'dsh-sqlite-backup');
}
async function main() {
    const home = resolveHome();
    const meta = new Meta(home);
    meta.recover();
    meta.pruneLogs(meta.settings().log_retention_days);
    const workerUrl = new URL('./worker.js', import.meta.url);
    const ops = new Ops(meta, workerUrl);
    const tools = createTools(meta, ops);
    const byName = new Map(tools.map((t) => [t.name, t]));
    const server = new Server({ name: 'sqlite_backup', version: '0.1.0' }, { capabilities: { tools: {} }, instructions: PRESET_INSTRUCTIONS });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
        const name = req.params.name;
        const tool = byName.get(name);
        if (!tool) {
            return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: 'unknown_tool', message: `未知工具 ${name}` } }) }], isError: true };
        }
        try {
            const result = await tool.handler((req.params.arguments ?? {}));
            return { content: [{ type: 'text', text: JSON.stringify(result) }] };
        }
        catch (e) {
            const error = toErr(e);
            meta.log('error', 'system', `工具 ${name} 失败: ${error.message}`, undefined, error);
            return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error }) }], isError: true };
        }
    });
    const transport = new StdioServerTransport();
    await server.connect(transport);
    let stopping = false;
    const shutdown = () => {
        if (stopping)
            return;
        stopping = true;
        stopWatch();
        try {
            meta.close();
        }
        catch {
            /* ignore */
        }
        process.exit(0);
    };
    // 缺陷2：宿主被强杀（备份运行中）时 stdio onclose 可能不触发 → ppid 轮询兜底。
    // 触发时把 running 操作登记 interrupted、清 op_lock、清扫暂存（recover），随后退出；
    // Worker 线程随 process.exit 一并终止。空闲态退出行为不变（仍走 transport.onclose）。
    const stopWatch = watchParent({
        onDead: () => {
            if (stopping)
                return;
            try {
                meta.log('warn', 'system', '检测到父进程（宿主）已退出，server 随动终止：运行中操作登记 interrupted');
                meta.recover();
            }
            catch {
                /* ignore */
            }
            shutdown();
        },
    });
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    transport.onclose = shutdown;
}
void main().catch((e) => {
    process.stderr.write(`sqlite_backup server 启动失败: ${String(e?.stack ?? e)}\n`);
    process.exit(1);
});
