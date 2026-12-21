import type { FinanceTransaction } from './types.js';

// Interactive pages have a fixed size. Export requests advance by the number
// actually received, so oversized export batches can safely return fewer rows.
export function boundedTransactionPage(
  transactions: FinanceTransaction[],
  metadata: Record<string, unknown>,
  label: string,
  exporting: boolean,
  maxBytes: number,
) {
  let rows = transactions;
  for (;;) {
    const result = {
      content: [{ type: 'text' as const, text: label }],
      structuredContent: { ...metadata, transactions: rows },
    };
    if (Buffer.byteLength(JSON.stringify(result)) <= maxBytes) return result;
    if (!exporting || rows.length <= 1) {
      return {
        isError: true,
        content: [{ type: 'text' as const, text: exporting
          ? 'A transaction exceeds the MCP response size limit. Export stopped.'
          : 'Transaction page exceeds the MCP response size limit. Narrow the filters.' }],
      };
    }
    rows = rows.slice(0, Math.floor(rows.length / 2));
  }
}
