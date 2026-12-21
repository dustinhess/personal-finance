import type { FinanceReport } from '../server/reports.js';
import type { DataMode } from '../server/types.js';

type Call = (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;

// Small reports arrive directly. Large reports use sequential parts of one server snapshot.
export async function readReport(
  call: Call,
  args: {kind: 'monthly' | 'year'; month?: string; year?: number; expectedMode?: DataMode},
  cancelled: () => boolean = () => false,
): Promise<FinanceReport> {
  let response = await call('app_get_report', args);
  let report = response.report as FinanceReport | undefined;
  if (typeof response.id === 'string') {
    const id = response.id;
    let json = '';
    for (;;) {
      if (cancelled()) throw new Error('Report request cancelled.');
      if (response.id !== id || typeof response.chunk !== 'string' || !response.chunk ||
          typeof response.done !== 'boolean') throw new Error('Incomplete report data. Try refreshing.');
      json += response.chunk;
      if (response.done) break;
      response = await call('app_get_report', {...args, continuation:{id, offset:json.length}});
    }
    report = JSON.parse(json);
  }
  if (!report || report.kind !== args.kind ||
      (report.kind === 'monthly' ? report.month !== args.month : report.year !== args.year)) {
    throw new Error('No matching report received. Try refreshing.');
  }
  return report;
}
