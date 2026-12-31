/**
 * App-only MCP tools for the Reports tab (see reports.ts).
 * Tool names stay <= 26 chars (AGENTS.md namespaced-ID limit).
 */

import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { FinanceStore } from './store.js';
import type { DataMode } from './types.js';
import {
  buildMonthlyReport,
  buildYearEndReport,
  reportToCsv,
  reportToHtml,
  type FinanceReport,
} from './reports.js';

const APP_ONLY_META = { ui: { visibility: ['app'] } };

const REPORT_INPUT = {
  kind: z.enum(['monthly', 'year']),
  month: z
    .string()
    .regex(/^(19[7-9]\d|2[01]\d\d)-(0[1-9]|1[0-2])$/, 'Expected month in YYYY-MM format, 1970 or later')
    .optional(),
  year: z.number().int().min(1970).max(2200).optional(),
  expectedMode: z.enum(['live', 'demo']).optional(),
};

function buildReport(
  store: FinanceStore,
  mode: DataMode,
  args: { kind: 'monthly' | 'year'; month?: string; year?: number },
): FinanceReport {
  return args.kind === 'monthly'
    ? buildMonthlyReport(store, mode, args.month)
    : buildYearEndReport(store, mode, args.year);
}

function reportMode(store: FinanceStore, expectedMode?: DataMode): DataMode {
  const mode = store.getDataMode();
  if (expectedMode && mode !== expectedMode) {
    throw new Error('The data mode changed. Refresh the dashboard and try again.');
  }
  return mode;
}

const MAX_RESULT_BYTES = 900_000;
// Even an escaped UTF-16 code unit takes at most six bytes in the JSON envelope.
const PART_LENGTH = 140_000;

function saveReport(dir: string, base: string, format: string, content: string): string {
  for (let i = 0; i < 100; i++) {
    const target = path.join(dir, `${base}${i ? ` (${i})` : ''}.${format}`);
    try {
      fs.writeFileSync(target, content, {encoding:'utf8', mode:0o600, flag:'wx'});
      return target;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  throw new Error('Too many exported reports with the same name. Clean up old exports and try again.');
}

function saveReportWithFallback(store: FinanceStore, base: string, format: string, content: string): string {
  try {
    return saveReport(path.join(os.homedir(), 'Downloads'), base, format, content);
  } catch {
    const dir = path.join(store.dataDir, 'reports');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return saveReport(dir, base, format, content);
  }
}

export function registerReportTools(
  server: McpServer,
  store: FinanceStore,
  options?: { allowDiskSave?: boolean },
): void {
  const allowDiskSave = options?.allowDiskSave !== false;
  // Retain one immutable snapshot per active read so syncs cannot mix report versions.
  const snapshots = new Map<string, {json: string; key: string; timer: ReturnType<typeof setTimeout>}>();
  function part(id: string, key: string, offset: number) {
    const snapshot = snapshots.get(id);
    if (!snapshot || snapshot.key !== key || offset >= snapshot.json.length) {
      throw new Error('Report expired or changed. Refresh to try again.');
    }
    const chunk = snapshot.json.slice(offset, offset + PART_LENGTH);
    const done = offset + chunk.length === snapshot.json.length;
    if (done) {
      clearTimeout(snapshot.timer);
      snapshots.delete(id);
    }
    return {
      content: [{type:'text' as const, text:'Report data'}],
      structuredContent: {ok:true, id, chunk, done},
    };
  }

  server.registerTool(
    'app_get_report',
    {
      title: 'Get Finance Report',
      description: 'Builds the monthly review or year-end summary shown in the Reports tab.',
      inputSchema: {
        ...REPORT_INPUT,
        continuation: z.object({id:z.string().uuid(), offset:z.number().int().positive()}).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({continuation, expectedMode, ...args}) => {
      const mode = reportMode(store, expectedMode);
      const key = JSON.stringify([mode, args.kind, args.month, args.year]);
      if (continuation) return part(continuation.id, key, continuation.offset);
      const report = buildReport(store, mode, args);
      const label = report.kind === 'monthly' ? report.label : String(report.year);
      const result = {
        content: [{ type: 'text' as const, text: `Built ${report.kind} report for ${label}.` }],
        structuredContent: { ok: true, report } as unknown as Record<string, unknown>,
      };
      const json = JSON.stringify(report);
      if (Buffer.byteLength(json) + 1024 < MAX_RESULT_BYTES) return result;
      const id = randomUUID();
      if (snapshots.size >= 4) {
        const oldestKey = snapshots.keys().next().value!;
        const oldest = snapshots.get(oldestKey);
        if (oldest) clearTimeout(oldest.timer);
        snapshots.delete(oldestKey);
      }
      const timer = setTimeout(() => snapshots.delete(id), 120_000);
      timer.unref();
      snapshots.set(id, {json, key, timer});
      return part(id, key, 0);
    },
  );

  server.registerTool(
    'app_export_report',
    {
      title: 'Export Finance Report',
      description:
        'Renders the monthly review or year-end summary as CSV or printable HTML, saves it to ~/Downloads (or the data folder) and returns the saved path.',
      inputSchema: { ...REPORT_INPUT, format: z.enum(['csv', 'html']) },
      _meta: APP_ONLY_META,
    },
    async ({ format, expectedMode, ...args }) => {
      const mode = reportMode(store, expectedMode);
      const report = buildReport(store, mode, args);
      const content = format === 'csv' ? reportToCsv(report) : reportToHtml(report);
      const demo = mode === 'demo' ? '-demo' : '';
      const base =
        report.kind === 'monthly' ? `finance-monthly-review-${report.month}` : `finance-year-end-${report.year}`;
      const fileName = `${base}${demo}.${format}`;
      const renderInline = () => {
        const inline = {
          content: [{type:'text' as const, text:`Rendered ${fileName} for download.`}],
          structuredContent: {ok:true, fileName, path:null, content},
        };
        if (Buffer.byteLength(JSON.stringify(inline)) > MAX_RESULT_BYTES) {
          throw new Error('The report is too large for browser download. Narrow the range and try again.');
        }
        return inline;
      };
      if (!allowDiskSave) {
        return renderInline();
      }
      try {
        const savedPath = saveReportWithFallback(store, base + demo, format, content);
        return {
          content: [{type:'text' as const, text:`Saved report to ${savedPath}.`}],
          structuredContent: {ok:true, fileName:path.basename(savedPath), path:savedPath},
        };
      } catch (err) {
        console.error('[personal-finance] Report export write failed:', err);
        // Only send file contents when the browser is the sole remaining save option.
        try {
          return renderInline();
        } catch {
          throw new Error('Could not save the report and it is too large for browser download. Check the export folder.');
        }
      }
    },
  );
}
