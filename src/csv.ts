// Keep user/provider strings inert even when a spreadsheet trims leading whitespace.
// Only actual numbers bypass the text guard (including negative amounts and returns).
export function csvCell(value: unknown, digits?: number): string {
  if (value == null) return '';
  if (typeof value === 'number') return digits == null ? String(value) : value.toFixed(digits);
  const text = String(value);
  // Some spreadsheets also split cells at semicolons, tabs or line breaks, even inside this cell.
  // A quote in between does not help: splitting there, the spreadsheet unquotes the piece.
  const body = text.replace(/([;|\t\r\n][\s"]*)(?=[=+@\-＝＋－＠])/gu, "$1'");
  const safe = /^\s*[=+@\-\t\r\n＝＋－＠]/u.test(text) ? "'" + body : body;
  return /[",\n\r]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe;
}
