/**
 * "Sat, Jan 2" for a YYYY-MM-DD date. The year is added only when the date is more than about
 * six months away, where the weekday and month alone could be read as the wrong year.
 */
export function friendlyDate(isoDate: string | null | undefined, now: Date = new Date()): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate ?? '');
  if (!match) return isoDate ?? '';
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const far = Math.abs(date.getTime() - now.getTime()) > 183 * 86_400_000;
  return date.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(far ? { year: 'numeric' as const } : {}),
  });
}
