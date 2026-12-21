/** These categories are required by cash-flow reporting. */
export function canDeleteCategory(name: string): boolean {
  const key = name.trim().toLowerCase();
  return !!key && !['other', 'income', 'transfer'].includes(key);
}
