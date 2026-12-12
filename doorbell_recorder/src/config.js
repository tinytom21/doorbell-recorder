// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import { clamp } from './util.js';

/**
 * @typedef {Object} Config
 * @property {string} dataDir          Private state (Ring sign-in token). /data in the add-on.
 * @property {string} recordingsDir    Where clips are written.
 * @property {number} port             Web page port.
 * @property {boolean} demo            Use a simulated camera instead of Ring.
 * @property {boolean} demoLogin       In demo mode, start at the sign-in screen.
 * @property {string} ringRefreshToken Optional token pasted into the settings instead of signing in on the page.
 * @property {boolean} recordMotion
 * @property {number} motionClipSeconds
 * @property {number} dingClipSeconds
 * @property {number} maxClipSeconds
 * @property {boolean} recordAudio
 * @property {number} snapshotMinutes  Minutes between snapshots for the timeline; 0 turns them off.
 * @property {boolean} sharpSnapshots  Take snapshots from live view at full size, not Ring's small ones (more battery).
 * @property {number} retentionDays
 * @property {number} maxStorageBytes
 * @property {number} minFreeBytes     Always leave this much free disk (protects Home Assistant itself).
 * @property {string[]} cameras        Camera names to record; empty means all.
 * @property {boolean} debug
 * @property {string} ffmpegPath
 * @property {string} ffprobePath
 * @property {string[]} allowedHosts   Extra host names the page may be opened on (see web.js hostAllowed).
 * @property {string} pagePin          If set, the history page asks for it (except inside Home Assistant).
 */

const DEFAULTS = {
  ring_refresh_token: '',
  record_motion: true,
  motion_clip_seconds: 45,
  ding_clip_seconds: 90,
  max_clip_seconds: 300,
  record_audio: true,
  snapshot_minutes: 60,
  sharp_snapshots: false,
  retention_days: 30,
  max_storage_gb: 20,
  page_pin: '',
  cameras: /** @type {string[]} */ ([]),
  debug: false,
};

/** @param {string | undefined} v */
const toBool = (v) => /^(1|true|yes|on)$/i.test(String(v ?? '').trim());

/**
 * Reads /data/options.json (written by Home Assistant from the add-on's
 * Configuration tab) and then environment variables, which win. Environment
 * variable names are the option names in upper case, e.g. RETENTION_DAYS=14.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Config}
 */
export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.DATA_DIR || '/data');
  const optionsFile = path.join(dataDir, 'options.json');
  /** @type {Record<string, any>} */
  let fileOpts = {};
  if (fs.existsSync(optionsFile)) {
    try {
      fileOpts = JSON.parse(fs.readFileSync(optionsFile, 'utf8'));
    } catch (e) {
      console.error(`Could not read ${optionsFile}: ${e instanceof Error ? e.message : e}`);
    }
  }
  const isAddon = Boolean(env.SUPERVISOR_TOKEN) || fs.existsSync(optionsFile);

  /**
   * @param {keyof typeof DEFAULTS} key
   */
  const raw = (key) => {
    const envVal = env[key.toUpperCase()];
    if (envVal !== undefined && envVal !== '') return envVal;
    return fileOpts[key] ?? DEFAULTS[key];
  };
  /** @param {keyof typeof DEFAULTS} key */
  const num = (key) => {
    const n = Number(raw(key));
    return Number.isFinite(n) ? n : Number(DEFAULTS[key]);
  };
  /** @param {keyof typeof DEFAULTS} key */
  const bool = (key) => {
    const v = raw(key);
    return typeof v === 'boolean' ? v : toBool(String(v));
  };

  let cameras = raw('cameras');
  if (typeof cameras === 'string') cameras = cameras.split(',');
  if (!Array.isArray(cameras)) cameras = [];
  cameras = cameras.map((c) => String(c).trim()).filter(Boolean);

  const motionClipSeconds = clamp(Math.round(num('motion_clip_seconds')), 10, 600);
  const dingClipSeconds = clamp(Math.round(num('ding_clip_seconds')), 10, 600);
  const maxClipSeconds = Math.max(
    clamp(Math.round(num('max_clip_seconds')), 30, 1800),
    motionClipSeconds,
    dingClipSeconds,
  );

  const demoValue = String(env.DEMO ?? '').trim().toLowerCase();

  return {
    dataDir,
    recordingsDir: path.resolve(
      env.RECORDINGS_DIR || (isAddon ? '/media/doorbell' : path.join(dataDir, 'recordings')),
    ),
    port: clamp(Number(env.PORT) || 8099, 1, 65535),
    demo: demoValue !== '' && demoValue !== '0' && demoValue !== 'false',
    demoLogin: demoValue === 'login',
    ringRefreshToken: String(raw('ring_refresh_token') || '').trim(),
    recordMotion: bool('record_motion'),
    motionClipSeconds,
    dingClipSeconds,
    maxClipSeconds,
    recordAudio: bool('record_audio'),
    sharpSnapshots: bool('sharp_snapshots'),
    snapshotMinutes: num('snapshot_minutes') <= 0 ? 0 : clamp(Math.round(num('snapshot_minutes')), 10, 1440),
    retentionDays: clamp(Math.round(num('retention_days')), 1, 3650),
    maxStorageBytes: clamp(num('max_storage_gb'), 0.5, 100000) * 1024 ** 3,
    minFreeBytes: clamp(Number(env.MIN_FREE_GB ?? 2), 0, 1000) * 1024 ** 3,
    cameras,
    debug: bool('debug'),
    ffmpegPath: env.FFMPEG_PATH || 'ffmpeg',
    ffprobePath: env.FFPROBE_PATH || 'ffprobe',
    pagePin: String(raw('page_pin') ?? '').trim(),
    allowedHosts: String(env.ALLOWED_HOSTS || '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  };
}
