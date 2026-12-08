// @ts-check
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';

/** @param {Record<string, string>} [env] */
export async function tempConfig(env = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'doorbell-test-'));
  const config = loadConfig({
    DATA_DIR: path.join(dir, 'data'),
    RECORDINGS_DIR: path.join(dir, 'recordings'),
    MIN_FREE_GB: '0',
    ...env,
  });
  return { dir, config };
}

/**
 * @param {() => boolean | Promise<boolean>} check
 * @param {number} timeoutMs
 * @param {string} what
 */
export async function waitFor(check, timeoutMs, what) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/**
 * PIDs of ffmpeg processes whose command line mentions the given path.
 * @param {string} needle
 */
export function ffmpegProcessesFor(needle) {
  const found = [];
  for (const pid of fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      if (cmd[0] && cmd[0].endsWith('ffmpeg') && cmd.some((a) => a.includes(needle))) found.push(Number(pid));
    } catch {
      // process ended
    }
  }
  return found;
}
