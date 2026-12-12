// @ts-check
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import { sleep } from './util.js';

let ffmpegPath = 'ffmpeg';
let ffprobePath = 'ffprobe';

/**
 * @param {string} ffmpeg
 * @param {string} ffprobe
 */
export function setMediaTools(ffmpeg, ffprobe) {
  ffmpegPath = ffmpeg;
  ffprobePath = ffprobe;
}

/**
 * Runs a command and collects its output. Never rejects.
 * @param {string} cmd
 * @param {string[]} args
 * @param {number} [timeoutMs]
 * @param {{ binary?: boolean }} [opts]  binary: also collect stdout as bytes, in `buf`.
 * @returns {Promise<{ code: number, out: string, err: string, buf?: Buffer }>}
 */
export function run(cmd, args, timeoutMs = 60_000, { binary = false } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    /** @type {Buffer[]} */
    const chunks = [];
    let bytes = 0;
    let done = false;
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => {
      if (binary) {
        if (bytes < 50_000_000) chunks.push(d);
        bytes += d.length;
      } else if (out.length < 1_000_000) out += d;
    });
    child.stderr.on('data', (d) => {
      if (err.length < 20_000) err += d;
    });
    const finish = (/** @type {number} */ code, /** @type {string} */ extraErr = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out, err: err + extraErr, ...(binary ? { buf: Buffer.concat(chunks) } : {}) });
    };
    child.on('error', (e) => finish(-1, String(e)));
    child.on('close', (code) => finish(code ?? -1));
  });
}

/** @param {string} file */
export async function fileSize(file) {
  try {
    return (await fsp.stat(file)).size;
  } catch {
    return 0;
  }
}

/**
 * Waits until a file stops growing (the recording ffmpeg has finished writing).
 * @param {string} file
 * @param {{ settleMs?: number, maxMs?: number, pollMs?: number }} [opts]
 */
export async function waitForStableFile(file, { settleMs = 1200, maxMs = 15_000, pollMs = 250 } = {}) {
  const start = Date.now();
  let last = -1;
  let lastChange = Date.now();
  for (;;) {
    const size = await fileSize(file);
    if (size !== last) {
      last = size;
      lastChange = Date.now();
    } else if (Date.now() - lastChange >= settleMs) {
      return size;
    }
    if (Date.now() - start >= maxMs) return size;
    await sleep(pollMs);
  }
}

/**
 * Rewrites a fragmented recording as an ordinary MP4 with the index at the
 * front, so phones can start playing and seeking straight away.
 * @param {string} input
 * @param {string} output
 */
export async function remuxFaststart(input, output) {
  const r = await run(
    ffmpegPath,
    [
      '-hide_banner', '-v', 'error', '-y',
      '-fflags', '+discardcorrupt', '-i', input,
      '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy',
      '-movflags', '+faststart', '-f', 'mp4', output,
    ],
    180_000,
  );
  if (r.code !== 0 || (await fileSize(output)) === 0) {
    await fsp.rm(output, { force: true });
    return { ok: false, err: r.err.trim() };
  }
  return { ok: true, err: '' };
}

/**
 * @param {string} file
 * @returns {Promise<{ duration: number | null, video: { width: number, height: number, codec: string } | null, hasAudio: boolean }>}
 */
export async function probe(file) {
  const r = await run(
    ffprobePath,
    ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height', '-of', 'json', file],
    30_000,
  );
  try {
    const j = JSON.parse(r.out);
    /** @type {any[]} */
    const streams = j.streams || [];
    const v = streams.find((s) => s.codec_type === 'video');
    const duration = Number(j.format?.duration);
    return {
      duration: Number.isFinite(duration) && duration > 0 ? duration : null,
      video: v ? { width: Number(v.width) || 0, height: Number(v.height) || 0, codec: String(v.codec_name) } : null,
      hasAudio: streams.some((s) => s.codec_type === 'audio'),
    };
  } catch {
    return { duration: null, video: null, hasAudio: false };
  }
}

/**
 * Saves one picture from a video as a JPEG.
 * @param {string} video
 * @param {string} out
 * @param {number} atSeconds
 * @param {{ width?: number, quality?: number }} [opts]  Width at most (never enlarged), and JPEG quality (2 best, 31 worst).
 */
export async function makeThumbnail(video, out, atSeconds, { width = 640, quality = 5 } = {}) {
  const args = (/** @type {number} */ at) => [
    '-hide_banner', '-v', 'error', '-y',
    '-ss', at.toFixed(2), '-i', video,
    '-frames:v', '1', '-vf', `scale='min(${width},iw)':-2`, '-q:v', String(quality), out,
  ];
  let r = await run(ffmpegPath, args(atSeconds), 30_000);
  if (r.code !== 0 || (await fileSize(out)) === 0) {
    r = await run(ffmpegPath, args(0), 30_000);
  }
  return r.code === 0 && (await fileSize(out)) > 0;
}
