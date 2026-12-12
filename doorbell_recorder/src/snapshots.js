// @ts-check
/**
 * Regular snapshots from each camera, for the timeline: Ring's own Snapshot
 * Capture needs a subscription, so the recorder takes its own.
 *
 * Stored as <recordings>/snapshots/<YYYY-MM-DD>/<epoch ms>-<camera id>.jpg.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { log, errMsg } from './log.js';
import * as media from './media.js';
import { RtpRecorder } from './rtp-recorder.js';
import { startLiveCallWithTimeout } from './recorder.js';
import { DAY_RE } from './store.js';
import { localParts, sleep } from './util.js';

export const SNAP_FILE_RE = /^(\d{12,14})-(\d{1,15})\.jpg$/;

/**
 * @typedef {Object} Snapshot
 * @property {number} at        When it was taken (ms).
 * @property {number} cameraId
 * @property {string} day       Local day folder, YYYY-MM-DD.
 * @property {string} file
 * @property {number} size      Bytes.
 */

/** @param {Buffer} b */
export const isJpeg = (b) => Buffer.isBuffer(b) && b.length > 500 && b[0] === 0xff && b[1] === 0xd8;

export class SnapshotStore extends EventEmitter {
  /** @param {string} recordingsDir */
  constructor(recordingsDir) {
    super();
    this.root = path.join(recordingsDir, 'snapshots');
    /** @type {Snapshot[]} Oldest first. */
    this.items = [];
  }

  async init() {
    await fsp.mkdir(this.root, { recursive: true });
    for (const dir of await fsp.readdir(this.root, { withFileTypes: true })) {
      if (!dir.isDirectory() || !DAY_RE.test(dir.name)) continue;
      for (const file of await fsp.readdir(path.join(this.root, dir.name))) {
        const m = SNAP_FILE_RE.exec(file);
        if (!m) continue;
        const size = await media.fileSize(path.join(this.root, dir.name, file));
        if (size > 0) this.items.push({ at: Number(m[1]), cameraId: Number(m[2]), day: dir.name, file, size });
      }
    }
    this.items.sort((a, b) => a.at - b.at);
    if (this.items.length) log.info(`Loaded ${this.items.length} snapshot(s)`);
    // Leftovers from a live view cut short by a restart.
    for (const f of await fsp.readdir(this.root)) {
      if (f.startsWith('.')) await fsp.rm(path.join(this.root, f), { force: true }).catch(() => {});
    }
  }

  /** @param {Snapshot} s */
  pathFor(s) {
    return path.join(this.root, s.day, s.file);
  }

  /**
   * Saves a picture.
   * @param {number} cameraId
   * @param {number} at
   * @param {Buffer} jpeg
   */
  async add(cameraId, at, jpeg) {
    at = Math.round(at);
    const { day } = localParts(at);
    let file = `${at}-${cameraId}.jpg`;
    while (this.items.some((s) => s.file === file)) file = `${++at}-${cameraId}.jpg`;
    const dir = path.join(this.root, day);
    await fsp.mkdir(dir, { recursive: true });
    const tmp = path.join(dir, `.${file}.tmp`);
    await fsp.writeFile(tmp, jpeg);
    await fsp.rename(tmp, path.join(dir, file));
    /** @type {Snapshot} */
    const snap = { at, cameraId, day, file, size: jpeg.length };
    let i = this.items.length;
    while (i > 0 && this.items[i - 1].at > at) i--;
    this.items.splice(i, 0, snap);
    this.emit('add', snap);
    return snap;
  }

  /**
   * @param {{ from?: number, to?: number }} [range]
   */
  list({ from = 0, to = Number.POSITIVE_INFINITY } = {}) {
    return this.items.filter((s) => s.at >= from && s.at <= to);
  }

  /**
   * @param {string} day
   * @param {string} file
   */
  find(day, file) {
    return this.items.find((s) => s.day === day && s.file === file) || null;
  }

  usage() {
    let bytes = 0;
    for (const s of this.items) bytes += s.size;
    return { count: this.items.length, bytes };
  }

  /** @param {Snapshot} s */
  async remove(s) {
    const i = this.items.indexOf(s);
    if (i >= 0) this.items.splice(i, 1);
    await fsp.rm(this.pathFor(s), { force: true });
    if (!this.items.some((x) => x.day === s.day)) await fsp.rmdir(path.join(this.root, s.day)).catch(() => {});
  }

  /**
   * Deletes snapshots older than the keep period, then the oldest while
   * they take more than maxBytes.
   * @param {{ retentionDays: number, maxBytes: number }} opts
   */
  async cleanup({ retentionDays, maxBytes }) {
    const cutoff = Date.now() - retentionDays * 86_400_000;
    let removed = 0;
    let { bytes } = this.usage();
    while (this.items.length && (this.items[0].at < cutoff || bytes > maxBytes)) {
      bytes -= this.items[0].size;
      await this.remove(this.items[0]);
      removed++;
    }
    if (removed) log.debug(`Cleanup: removed ${removed} old snapshot(s)`);
    return removed;
  }
}

/**
 * The parts of a camera the snapshot taker uses. getNextSnapshot is
 * ring-client-api's request for a fresh picture (app-snaps.ring.com).
 * @typedef {import('./recorder.js').CameraLike & {
 *   getNextSnapshot?: (o: { afterMs?: number, maxWaitMs?: number, force?: boolean }) => Promise<Buffer & { timeMillis?: number }>,
 * }} SnapCamera
 */

/**
 * Takes a snapshot every few minutes (on the hour, by default). First it asks
 * Ring for a fresh picture; if Ring won't give one (it may want a
 * subscription), it takes one from a few seconds of live view instead.
 */
export class SnapshotTaker {
  /**
   * @param {{
   *   camera: SnapCamera,
   *   snapshots: SnapshotStore,
   *   config: import('./config.js').Config,
   *   isBusy?: () => boolean,
   *   timing?: { liveTimeoutMs?: number, busyRetryMs?: number },
   * }} opts
   */
  constructor({ camera, snapshots, config, isBusy = () => false, timing = {} }) {
    this.camera = camera;
    this.snapshots = snapshots;
    this.config = config;
    this.isBusy = isBusy;
    this.liveTimeoutMs = timing.liveTimeoutMs ?? 25_000;
    this.busyRetryMs = timing.busyRetryMs ?? 3 * 60_000;
    /** @type {'ring' | 'live'} Which way works for this camera. */
    this.method = typeof camera.getNextSnapshot === 'function' && !config.sharpSnapshots ? 'ring' : 'live';
    this.ringFailures = 0;
    /** @type {NodeJS.Timeout | undefined} */
    this.timer = undefined;
    this.taking = false;
    this.stopped = false;
    /** @type {import('./recorder.js').SessionLike | null} */
    this.session = null;
    this.aborted = false;
    /** @type {number | null} */
    this.lastAt = null;
    /** @type {string | null} */
    this.lastError = null;
  }

  get intervalMs() {
    return this.config.snapshotMinutes * 60_000;
  }

  /** The next time on the interval's grid: on the hour for 60 minutes, at :00 and :30 for 30. */
  nextDue(now = Date.now()) {
    const step = this.intervalMs;
    const offset = new Date(now).getTimezoneOffset() * 60_000;
    return Math.floor((now - offset) / step) * step + step + offset;
  }

  start() {
    if (!this.config.snapshotMinutes) return this;
    this.schedule(this.nextDue());
    return this;
  }

  /** @param {number} at */
  schedule(at) {
    clearTimeout(this.timer);
    if (this.stopped) return;
    this.timer = setTimeout(() => this.due(), Math.max(0, at - Date.now()));
  }

  async due() {
    const next = this.nextDue();
    if (this.isBusy()) {
      // A video is being recorded; try again shortly, unless the next one is nearly due.
      const retry = Date.now() + this.busyRetryMs;
      this.schedule(retry < next - this.busyRetryMs ? retry : next);
      return;
    }
    await this.take().catch(() => {});
    this.schedule(this.nextDue());
  }

  /**
   * Takes one snapshot now.
   * @returns {Promise<import('./snapshots.js').Snapshot | null>}
   */
  async take() {
    if (this.taking || this.stopped) return null;
    this.taking = true;
    this.aborted = false;
    const name = this.camera.name;
    try {
      /** @type {{ at: number, jpeg: Buffer } | null} */
      let shot = null;
      let source = "Ring's";
      if (this.method === 'ring') {
        try {
          shot = await this.fromRing();
          this.ringFailures = 0;
        } catch (e) {
          this.ringFailures++;
          log.debug(`${name}: Ring's snapshot didn't work (${errMsg(e)})`);
          if (this.ringFailures >= 2) {
            this.method = 'live';
            log.info(`${name}: Ring isn't giving out snapshots, so they'll be taken from a few seconds of live view instead`);
          }
        }
      }
      if (!shot && !this.aborted && !this.isBusy()) {
        source = 'from live view';
        shot = await this.fromLiveView();
      }
      if (!shot) return null;
      const snap = await this.snapshots.add(this.camera.id, shot.at, shot.jpeg);
      this.lastAt = snap.at;
      this.lastError = null;
      log.debug(`${name}: snapshot saved (${Math.round(snap.size / 1024)} KB, ${source})`);
      return snap;
    } catch (e) {
      this.lastError = errMsg(e);
      if (!this.aborted) log.warn(`${name}: couldn't take a snapshot: ${this.lastError}`);
      return null;
    } finally {
      this.taking = false;
      this.session = null;
    }
  }

  async fromRing() {
    const get = /** @type {NonNullable<SnapCamera['getNextSnapshot']>} */ (this.camera.getNextSnapshot).bind(this.camera);
    const asked = Date.now();
    const jpeg = await withTimeout(get({ afterMs: asked - 30_000, maxWaitMs: 20_000, force: true }), 25_000, 'Ring took too long');
    if (!isJpeg(jpeg)) throw new Error('no picture came back');
    const taken = Number(jpeg.timeMillis);
    // Ring hands back its latest picture if it can't take a new one: don't save an old one as new.
    if (Number.isFinite(taken) && taken > 0 && taken < asked - 2 * 60_000) {
      throw new Error(`the picture was ${Math.round((asked - taken) / 60_000)} minutes old`);
    }
    const at = Number.isFinite(taken) && taken > 0 && Math.abs(taken - Date.now()) < 10 * 60_000 ? taken : Date.now();
    return { at, jpeg: Buffer.from(jpeg) };
  }

  async fromLiveView() {
    const name = this.camera.name;
    const tmp = path.join(this.snapshots.root, `.live-${this.camera.id}.ts`);
    const still = path.join(this.snapshots.root, `.live-${this.camera.id}.jpg`);
    await fsp.mkdir(this.snapshots.root, { recursive: true });
    const session = await startLiveCallWithTimeout(this.camera, this.liveTimeoutMs);
    this.session = session;
    if (this.aborted || this.stopped) {
      session.stop();
      return null;
    }
    /** @type {number | null} */
    let keyAt = null;
    const writer = new RtpRecorder({
      session,
      file: tmp,
      recordAudio: false,
      ffmpegPath: this.config.ffmpegPath,
      label: `${name} snapshot`,
      onFirstKeyframe: (at) => {
        keyAt = at;
      },
    }).begin();
    const started = Date.now();
    let ended = false;
    const endSub = session.onCallEnded.subscribe(() => {
      ended = true;
    });
    // A second of video after the first full picture, so the exposure has settled.
    while (!ended && !this.aborted && !this.stopped) {
      const now = Date.now();
      if (keyAt !== null && now - keyAt >= 1500) break;
      if (keyAt === null && now - started > this.liveTimeoutMs) break;
      await sleep(100);
    }
    endSub.unsubscribe();
    const stopping = writer.stop();
    session.stop();
    this.session = null;
    await stopping;
    try {
      // Stopped for a video: that live view is needed for the video now.
      if (this.aborted || this.stopped) return null;
      if (keyAt === null) {
        throw new Error(ended ? 'the live view ended before any video arrived' : 'no video from the live view');
      }
      if (!(await media.makeThumbnail(tmp, still, 1.2, { width: 1280, quality: 3 }))) {
        throw new Error("couldn't take a picture from the video");
      }
      return { at: /** @type {number} */ (keyAt) + 1200, jpeg: await fsp.readFile(still) };
    } finally {
      await fsp.rm(tmp, { force: true });
      await fsp.rm(still, { force: true });
    }
  }

  /** A video is about to be recorded: get out of its way. */
  abort() {
    if (!this.taking) return;
    this.aborted = true;
    this.session?.stop();
    this.session = null;
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.abort();
  }
}

/**
 * @template T
 * @param {Promise<T>} p
 * @param {number} ms
 * @param {string} message
 * @returns {Promise<T>}
 */
function withTimeout(p, ms, message) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(message)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}
