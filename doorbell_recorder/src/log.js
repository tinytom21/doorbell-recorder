// @ts-check
/** Small timestamped logger. Times are local (the container's TZ). */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
let threshold = LEVELS.info;

/** @param {boolean} on */
export function setDebug(on) {
  threshold = on ? LEVELS.debug : LEVELS.info;
}

/** @param {number} n */
const pad = (n) => String(n).padStart(2, '0');

/** @param {Date} d */
function stamp(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * @param {keyof typeof LEVELS} level
 * @param {unknown[]} args
 */
function out(level, args) {
  if (LEVELS[level] < threshold) return;
  const prefix = `${stamp(new Date())} [${level.toUpperCase()}]`;
  const write = level === 'warn' || level === 'error' ? console.error : console.log;
  write(prefix, ...args);
}

export const log = {
  /** @param {...unknown} a */ debug: (...a) => out('debug', a),
  /** @param {...unknown} a */ info: (...a) => out('info', a),
  /** @param {...unknown} a */ warn: (...a) => out('warn', a),
  /** @param {...unknown} a */ error: (...a) => out('error', a),
};

/** @param {unknown} e */
export function errMsg(e) {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}
