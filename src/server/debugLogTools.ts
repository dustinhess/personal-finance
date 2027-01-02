/**
 * App-only MCP tools for the System Alerts tab's "Debug & Logs" view (see debugLog.ts).
 * Tool names stay <= 26 chars (AGENTS.md namespaced-ID limit).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { FinanceStore } from './store.js';
import {
  formatEntriesAsJsonl,
  formatEntriesAsText,
  LOG_CATEGORIES,
  LOG_LEVELS,
  type DebugLog,
  type DebugLogEntry,
} from './debugLog.js';

const APP_ONLY_META = { ui: { visibility: ['app'] } };
export const DEBUG_LOGGING_SETTING = 'debug_logging_enabled';
/** Keep results well under the 1 MiB CallToolResult cap. */
const MAX_RESULT_BYTES = 800_000;

const FILTER_INPUT = {
  levels: z.array(z.enum(LOG_LEVELS as [string, ...string[]])).max(4).optional(),
  categories: z.array(z.enum(LOG_CATEGORIES as [string, ...string[]])).max(4).optional(),
  search: z.string().max(200).optional(),
};

type FilterArgs = { levels?: string[]; categories?: string[]; search?: string };

function toQuery(args: FilterArgs) {
  return {
    levels: args.levels as DebugLogEntry['level'][] | undefined,
    categories: args.categories as DebugLogEntry['category'][] | undefined,
    search: args.search,
  };
}

/** ~/Downloads when it exists, otherwise <dataDir>/logs/exports. */
function exportDir(store: FinanceStore): string {
  const downloads = path.join(os.homedir(), 'Downloads');
  try {
    if (fs.statSync(downloads).isDirectory()) return downloads;
  } catch {
    // fall through
  }
  const dir = path.join(store.dataDir, 'logs', 'exports');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function registerDebugLogTools(
  server: McpServer,
  store: FinanceStore,
  log: DebugLog,
  options?: { allowDiskSave?: boolean },
): void {
  const allowDiskSave = options?.allowDiskSave !== false;
  const statusPayload = () => ({
    enabled: log.isEnabled(),
    stats: log.stats(),
    ...(allowDiskSave ? { logFile: log.logFilePath } : {}),
    serverStartedAt: log.startedAt,
  });

  server.registerTool(
    'app_get_debug_logs',
    {
      title: 'Get Debug Logs',
      description: 'Returns recent redacted server log entries (tool calls, HTTP calls, sync, errors), newest first.',
      inputSchema: { ...FILTER_INPUT, limit: z.number().int().min(1).max(1000).optional() },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const { entries, matched } = log.query({ ...toQuery(args), limit: args.limit ?? 300 });
      const buildResult = (list: typeof entries) => ({
        content: [{ type: 'text' as const, text: `${list.length} of ${matched} matching log entries.` }],
        structuredContent: { ok: true, ...statusPayload(), matched, entries: list } as unknown as Record<
          string,
          unknown
        >,
      });
      let shown = entries;
      let result = buildResult(shown);
      while (shown.length > 0 && Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_RESULT_BYTES) {
        shown = shown.slice(0, Math.floor(shown.length / 2));
        result = buildResult(shown);
      }
      return result;
    },
  );

  server.registerTool(
    'app_set_debug_logging',
    {
      title: 'Set Debug Logging',
      description: 'Turns verbose debug logging (every tool and HTTP call) on or off. Errors are always logged.',
      inputSchema: { enabled: z.boolean() },
      _meta: APP_ONLY_META,
    },
    async ({ enabled }) => {
      store.setSetting(DEBUG_LOGGING_SETTING, enabled ? 'true' : 'false');
      log.setEnabled(enabled);
      return {
        content: [{ type: 'text', text: `Debug logging ${enabled ? 'enabled' : 'disabled'}.` }],
        structuredContent: { ok: true, ...statusPayload() } as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_clear_debug_logs',
    {
      title: 'Clear Debug Logs',
      description: 'Deletes all stored debug log entries (memory and log file).',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      log.clear();
      log.record('info', 'system', 'Debug log cleared');
      return {
        content: [{ type: 'text', text: 'Debug log cleared.' }],
        structuredContent: { ok: true, ...statusPayload() } as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_export_debug_logs',
    {
      title: 'Export Debug Logs',
      description:
        'Saves the (filtered, redacted) debug log as JSONL or plain text to ~/Downloads (or the data folder) and returns its text.',
      inputSchema: { ...FILTER_INPUT, format: z.enum(['jsonl', 'txt']) },
      _meta: APP_ONLY_META,
    },
    async ({ format, ...filters }) => {
      const { entries } = log.query({ ...toQuery(filters), limit: 100_000 });
      const chronological = [...entries].reverse();
      const header = [
        `# Personal Finance debug log export`,
        `# exported ${new Date().toISOString()}, ${chronological.length} entries`,
        `# Secrets (tokens, access URLs, passwords) and full account numbers are redacted.`,
      ];
      const content =
        format === 'jsonl'
          ? formatEntriesAsJsonl(chronological)
          : `${header.join('\n')}\n\n${formatEntriesAsText(chronological)}\n`;
      const ext = format === 'jsonl' ? 'jsonl' : 'txt';
      const baseName = `personal-finance-debug-log-${stamp()}`;
      let fileName = `${baseName}.${ext}`;
      let savedPath: string | null = null;
      if (allowDiskSave) {
        try {
          const dir = exportDir(store);
          for (let attempt = 0; attempt < 20; attempt++) {
            const candidateName = attempt === 0 ? `${baseName}.${ext}` : `${baseName}-${attempt}.${ext}`;
            const candidatePath = path.join(dir, candidateName);
            try {
              fs.writeFileSync(candidatePath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
              fileName = candidateName;
              savedPath = candidatePath;
              break;
            } catch (writeErr) {
              if ((writeErr as NodeJS.ErrnoException).code === 'EEXIST') continue;
              throw writeErr;
            }
          }
        } catch (err) {
          savedPath = null;
          console.error('[personal-finance] Debug log export write failed:', (err as Error).message);
        }
      }
      const makeResult = (inlineContent: string | null) => ({
        content: [
          { type: 'text' as const, text: savedPath ? `Saved debug log to ${savedPath}.` : `Rendered ${fileName}.` },
        ],
        structuredContent: {
          ok: true,
          fileName,
          path: savedPath,
          entryCount: chronological.length,
          content: inlineContent,
        } as unknown as Record<string, unknown>,
      });
      const withContent = makeResult(content);
      if (Buffer.byteLength(JSON.stringify(withContent), 'utf8') <= MAX_RESULT_BYTES) {
        return withContent;
      }
      if (!allowDiskSave) {
        throw new Error('The debug log export is too large for browser download. Narrow the filters and try again.');
      }
      return makeResult(null);
    },
  );
}
