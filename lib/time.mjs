/** "1:02:03", "02:03" or "02:03.5" to seconds. Returns null when it isn't a time. */
export function parseTime(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (!/^\d+(:\d{1,2}){1,2}(\.\d+)?$/.test(String(value ?? '').trim())) return null;
  return String(value).trim().split(':').reduce((total, part) => total * 60 + Number(part), 0);
}

export const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);
