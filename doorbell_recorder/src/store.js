// @ts-check
import fsp from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { log, errMsg } from './log.js';

export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const ID_RE = /^\d{8}-\d{6}-[a-z0-9-]{1,40}$/;

/**
 * @typedef {Object} Marker
 * @property {'ding' | 'motion'} kind
 * @property {number} at            When Ring says it happened (ms).
 * @property {number} receivedAt    When the alert reached us (ms).
 * @property {string | null} dingId
 * @property {string | null} detection
 */

/**
 * One saved event: a doorbell press or motion, with its video if we got one.
 * Stored as <day>/<id>.json next to <id>.mp4 and <id>.jpg.
 * @typedef {Object} EventMeta
 * @property {string} id
 * @property {string} day
 * @property {number} cameraId
 * @property {string} cameraName
 * @property {'ding' | 'motion'} kind       'ding' if the doorbell was pressed at any point in the clip.
 * @property {number} eventAt
 * @property {Marker[]} markers
 * @property {'recording' | 'processing' | 'complete' | 'failed'} status
 * @property {number | null} requestedAt    When we asked Ring for video.
 * @property {number | null} [firstPacketAt] When the first video packet arrived.
 * @property {number | null} firstFrameAt   When the first full picture arrived (where the video starts).
 * @property {number | null} endedAt
 * @property {number | null} duration       Seconds of video saved.
 * @property {number} size                  Bytes on disk (video + thumbnail).
 * @property {string | null} video
 * @property {string | null} thumb
 * @property {number | null} width
 * @property {number | null} height
 * @property {boolean | null} hasAudio
 * @property {boolean} starred              Kept: never deleted automatically.
 * @property {string | null} error
 * @property {import('./rtp-recorder.js').StreamStats | null} [stream]  How the video's packets arrived from Ring.
 */

/**
 * @param {any} m
 * @returns {EventMeta}
 */
function normalize(m) {
  return {
    id: String(m.id),
    day: String(m.day),
    cameraId: Number(m.cameraId) || 0,
    cameraName: String(m.cameraName || 'Camera'),
    kind: m.kind === 'ding' ? 'ding' : 'motion',
    eventAt: Number(m.eventAt) || 0,
    markers: Array.isArray(m.markers) ? m.markers : [],
    status: ['recording', 'processing', 'complete', 'failed'].includes(m.status) ? m.status : 'failed',
    requestedAt: m.requestedAt ?? null,
    firstPacketAt: m.firstPacketAt ?? null,
    firstFrameAt: m.firstFrameAt ?? null,
    endedAt: m.endedAt ?? null,
    duration: m.duration ?? null,
    size: Number(m.size) || 0,
    video: m.video ?? null,
    thumb: m.thumb ?? null,
    width: m.width ?? null,
    height: m.height ?? null,
    hasAudio: m.hasAudio ?? null,
    starred: Boolean(m.starred),
    error: m.error ?? null,
    stream: m.stream && typeof m.stream === 'object' ? m.stream : null,
  };
}

export class EventStore extends EventEmitter {
  /** @param {string} root */
  constructor(root) {
    super();
    this.root = root;
    /** @type {Map<string, EventMeta>} */
    this.events = new Map();
    /** @type {Map<string, Promise<void>>} */
    this.writes = new Map();
  }

  async init() {
    await fsp.mkdir(this.root, { recursive: true });
    const entries = await fsp.readdir(this.root, { withFileTypes: true });
    let count = 0;
    for (const dir of entries) {
      if (!dir.isDirectory() || !DAY_RE.test(dir.name)) continue;
      const files = await fsp.readdir(path.join(this.root, dir.name));
      for (const f of files) {
        if (!f.endsWith('.json') || f.startsWith('.')) continue;
        try {
          const meta = normalize(JSON.parse(await fsp.readFile(path.join(this.root, dir.name, f), 'utf8')));
          if (ID_RE.test(meta.id) && meta.day === dir.name) {
            this.events.set(meta.id, meta);
            count++;
          }
        } catch (e) {
          log.warn(`Skipping unreadable event file ${dir.name}/${f}: ${errMsg(e)}`);
        }
      }
    }
    log.info(`Loaded ${count} saved event(s) from ${this.root}`);
  }

  /**
   * @param {{ day: string }} meta
   * @param {string} file
   */
  pathFor(meta, file) {
    return path.join(this.root, meta.day, file);
  }

  /**
   * @param {string} stamp
   * @param {string} cameraSlug
   */
  newId(stamp, cameraSlug) {
    let id = `${stamp}-${cameraSlug}`;
    for (let i = 2; this.events.has(id); i++) id = `${stamp}-${cameraSlug}-${i}`;
    return id;
  }

  /**
   * Writes the event's JSON atomically. Writes for the same event are queued.
   * @param {EventMeta} meta
   */
  save(meta) {
    this.events.set(meta.id, meta);
    const snapshot = JSON.stringify(meta, null, 2);
    const prev = this.writes.get(meta.id) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        if (this.events.get(meta.id) !== meta) return; // deleted meanwhile
        const dir = path.join(this.root, meta.day);
        await fsp.mkdir(dir, { recursive: true });
        const tmp = path.join(dir, `.${meta.id}.json.tmp`);
        await fsp.writeFile(tmp, snapshot);
        await fsp.rename(tmp, path.join(dir, `${meta.id}.json`));
      });
    this.writes.set(meta.id, next);
    next
      .finally(() => {
        if (this.writes.get(meta.id) === next) this.writes.delete(meta.id);
      })
      .catch(() => {});
    this.emit('change', meta);
    return next;
  }

  /** @param {string} id */
  get(id) {
    return this.events.get(id);
  }

  /**
   * Newest first.
   * @param {{ before?: number, kind?: string, limit?: number }} [opts]
   */
  list({ before = Number.POSITIVE_INFINITY, kind = 'all', limit = 50 } = {}) {
    const matches = [...this.events.values()].filter((e) => {
      if (!(e.eventAt < before)) return false;
      if (kind === 'starred') return e.starred;
      if (kind === 'ding' || kind === 'motion') return e.kind === kind;
      return true;
    });
    matches.sort((a, b) => b.eventAt - a.eventAt || (a.id < b.id ? 1 : -1));
    return { events: matches.slice(0, limit), more: matches.length > limit };
  }

  /** @returns {EventMeta[]} */
  incomplete() {
    return [...this.events.values()].filter((m) => m.status === 'recording' || m.status === 'processing');
  }

  /**
   * @param {string} id
   * @param {boolean} starred
   */
  async setStarred(id, starred) {
    const meta = this.events.get(id);
    if (!meta) return null;
    meta.starred = Boolean(starred);
    await this.save(meta);
    return meta;
  }

  /** @param {string} id */
  async remove(id) {
    const meta = this.events.get(id);
    if (!meta) return false;
    if (meta.status === 'recording' || meta.status === 'processing') {
      throw Object.assign(new Error('This video is still being recorded. Try again in a minute.'), { status: 409 });
    }
    this.events.delete(id);
    await (this.writes.get(id) || Promise.resolve()).catch(() => {});
    const dir = path.join(this.root, meta.day);
    for (const f of [`${id}.mp4`, `${id}.ts`, `${id}.jpg`, `${id}.part.ts`, `${id}.json`, `.${id}.json.tmp`]) {
      await fsp.rm(path.join(dir, f), { force: true });
    }
    await fsp.rmdir(dir).catch(() => {}); // only succeeds once the day is empty
    this.emit('remove', meta);
    return true;
  }

  usage() {
    let bytes = 0;
    let kept = 0;
    for (const m of this.events.values()) {
      bytes += m.size || 0;
      if (m.starred) kept++;
    }
    return { events: this.events.size, kept, bytes };
  }

  async freeBytes() {
    try {
      const s = await fsp.statfs(this.root);
      return s.bavail * s.bsize;
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }

  /**
   * Deletes events older than the retention period, then the oldest events
   * while over the storage limit or short of free disk. Kept (starred)
   * events are never deleted automatically.
   * @param {{ retentionDays: number, maxBytes: number, minFreeBytes: number }} opts
   */
  async cleanup({ retentionDays, maxBytes, minFreeBytes }) {
    const cutoff = Date.now() - retentionDays * 86_400_000;
    const removable = [...this.events.values()]
      .filter((m) => !m.starred && (m.status === 'complete' || m.status === 'failed'))
      .sort((a, b) => a.eventAt - b.eventAt);
    let removed = 0;
    let freed = 0;
    for (const m of removable) {
      if (m.eventAt >= cutoff) break;
      freed += m.size || 0;
      if (await this.remove(m.id)) removed++;
    }
    let { bytes } = this.usage();
    let free = await this.freeBytes();
    for (const m of removable) {
      if (bytes <= maxBytes && free >= minFreeBytes) break;
      if (!this.events.has(m.id)) continue;
      bytes -= m.size || 0;
      free += m.size || 0;
      freed += m.size || 0;
      if (await this.remove(m.id)) removed++;
    }
    if (removed) {
      log.info(`Cleanup: removed ${removed} old event(s), freeing ${(freed / 1024 ** 2).toFixed(0)} MB`);
    }
    if (bytes > maxBytes) {
      log.warn('Storage is over the limit, but everything left is marked Keep, so nothing more was deleted.');
    }
    if (free < minFreeBytes) {
      log.warn(
        `The disk is nearly full (${(free / 1024 ** 3).toFixed(1)} GB free) and there are no more unkept videos to delete. ` +
          'New recordings may fail until space is freed.',
      );
    }
    return removed;
  }
}
