// Keep user/provider strings inert even when a spreadsheet trims leading whitespace.
// Only actual numbers bypass the text guard (including negative amounts and returns).
export function csvCell(value: unknown, digits?: number): string {
  if (value == null) return '';
  if (typeof value === 'number') return digits == null ? String(value) : value.toFixed(digits);
  const text = String(value);
  const safe = /^\s*[=+@\-\t\r\n＝＋－＠]/u.test(text) ? "'" + text : text;
  return /[",\n\r]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe;
}
