import type { Country } from '../lib/types';

export type Range = '7' | '30' | '90' | 'all';
/** Date window plus place, shared by the Market View lists. */
export type Filters = { range: Range; from: string; to: string; region: string; country: string };
/** Does an item's date fall within the chosen window? `future` windows look ahead (deadlines). */
export function inWindow(dateIso: string | null | undefined, f: Filters, future = false): boolean {
  if (f.from || f.to) {
    if (!dateIso) return false;
    const d = dateIso.slice(0, 10);
    if (f.from && d < f.from) return false;
    if (f.to && d > f.to) return false;
    return true;
  }
  if (f.range === 'all') return true;
  if (!dateIso) return false;
  const n = Number(f.range);
  const t = +new Date(dateIso);
  const now = Date.now();
  return future ? t >= now - 86400000 && t <= now + n * 86400000 : t >= now - n * 86400000;
}

export function matchesPlace(isoList: string[] | undefined, f: Filters, countries: Country[]): boolean {
  const list = isoList || [];
  if (f.country) return list.includes(f.country) || list.includes('GLOBAL');
  if (f.region) {
    if (list.includes('GLOBAL')) return true;
    const set = new Set(countries.filter((c) => c.region === f.region).map((c) => c.iso3));
    return list.some((i) => set.has(i));
  }
  return true;
}
