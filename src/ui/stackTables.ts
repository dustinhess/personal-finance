/**
 * Phone layout for wide tables: every cell of a `table.pf-stack` gets its column's header as
 * `data-label`, which the narrow-screen CSS shows beside the value.
 */
export function labelStackTables(root: ParentNode): void {
  for (const table of root.querySelectorAll('table.pf-stack')) {
    const headers = [...table.querySelectorAll(':scope > thead th')].map((th) => th.textContent?.trim() ?? '');
    for (const row of table.querySelectorAll<HTMLTableRowElement>(':scope > tbody > tr')) {
      let column = 0;
      for (const cell of row.cells) {
        const label = cell.colSpan > 1 ? '' : headers[column] ?? '';
        if (cell.getAttribute('data-label') !== label) cell.setAttribute('data-label', label);
        column += cell.colSpan;
      }
    }
  }
}

export function watchStackTables(root: HTMLElement): void {
  new MutationObserver(() => labelStackTables(root)).observe(root, { childList: true, subtree: true });
}
