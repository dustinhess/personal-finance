import { csvCell } from '../csv.js';
import type { DataMode, FinanceTransaction } from '../server/types.js';

export async function transactionCsv(
  mode: DataMode,
  read: (offset: number) => Promise<Record<string, unknown>>,
) {
  const lines = ['Date,Merchant,Description,Account,Category,Amount,Status,Excluded,Note,Parent Category,Parent Amount'];
  const seen = new Set<string>();
  let total: number | undefined;
  let revision: string | undefined;
  do {
    const result = await read(seen.size);
    if (typeof result.revision !== 'string' || (revision !== undefined && revision !== result.revision) ||
        result.mode !== mode || !Array.isArray(result.transactions) ||
        typeof result.totalCount !== 'number' || !Number.isSafeInteger(result.totalCount) ||
        (total !== undefined && total !== result.totalCount)) {
      throw new Error('Transaction data changed or was unavailable. Retry the export.');
    }
    revision = result.revision;
    total = result.totalCount;
    const rows = result.transactions as FinanceTransaction[];
    if (seen.size + rows.length > total || (!rows.length && seen.size < total)) {
      throw new Error('Incomplete transaction page. Retry the export.');
    }
    for (const t of rows) {
      if (!t.transactionId || seen.has(t.transactionId)) {
        throw new Error('Transaction list changed. Retry the export.');
      }
      seen.add(t.transactionId);
      lines.push([
        csvCell(t.date), csvCell(t.merchantName), csvCell(t.name),
        csvCell(`${t.institutionName} - ${t.accountName}`), csvCell(t.matchedCategory ?? t.category),
        csvCell(t.categoryAmount ?? t.amount, 2), t.pending ? 'Pending' : 'Posted',
        t.excludeFromSpending ? 'Yes' : 'No', csvCell(t.note),
        t.categoryAmount != null ? csvCell(t.category) : '',
        csvCell(t.categoryAmount != null ? t.amount : null, 2),
      ].join(','));
    }
  } while (seen.size < total);
  return { csv: lines.join('\r\n'), count: seen.size };
}

/** Today's local calendar date (YYYY-MM-DD). toISOString() is UTC and turns into tomorrow in the evening. */
export function localDateStamp(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Downloads text as a CSV file. The object URL outlives the click so the download can start. */
export function downloadCsv(csv: string, fileName: string): void {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
