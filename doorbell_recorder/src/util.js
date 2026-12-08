// @ts-check

/** @param {number} n */
const pad = (n) => String(n).padStart(2, '0');

/**
 * Local-time day folder name and file stamp for a moment in time.
 * @param {number} ms
 */
export function localParts(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const mo = pad(d.getMonth() + 1);
  const da = pad(d.getDate());
  return {
    day: `${y}-${mo}-${da}`,
    stamp: `${y}${mo}${da}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`,
  };
}

/** @param {string} name */
export function slugify(name) {
  const s = String(name || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30)
    .replace(/-+$/g, '');
  return s || 'camera';
}

/** @param {number} ms */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {number} value
 * @param {number} min
 * @param {number} max
 */
export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
