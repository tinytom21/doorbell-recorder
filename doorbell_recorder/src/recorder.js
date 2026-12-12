// @ts-check
import fsp from 'node:fs/promises';
import path from 'node:path';
import { firstValueFrom } from 'rxjs';
import { log, errMsg } from './log.js';
import * as media from './media.js';
import { RtpRecorder } from './rtp-recorder.js';
import { localParts, slugify, sleep, clamp } from './util.js';

/** @typedef {import('./store.js').EventStore} EventStore */
/** @typedef {import('./store.js').EventMeta} EventMeta */
/** @typedef {import('./store.js').Marker} Marker */
/** @typedef {import('./config.js').Config} Config */

export const DING_CATEGORY = 'com.ring.pn.live-event.ding';
export const MOTION_CATEGORY = 'com.ring.pn.live-event.motion';

/**
 * The parts of ring-client-api's RingCamera that the recorder uses. The demo
 * camera implements the same surface.
 * @typedef {Object} CameraLike
 * @property {number} id
 * @property {string} name
 * @property {import('rxjs').Observable<any>} onNewNotification
 * @property {() => Promise<SessionLike>} startLiveCall
 */

/**
 * The parts of ring-client-api's StreamingSession that the recorder uses.
 * @typedef {Object} SessionLike
 * @property {import('rxjs').Observable<any>} onVideoRtp
 * @property {import('rxjs').Observable<any>} onAudioRtp
 * @property {import('rxjs').Observable<void>} onCallEnded
 * @property {() => void} requestKeyFrame
 * @property {() => void} stop
 */

/** Why a clip has no video when the recorder was stopped (restart, update, settings change) before video arrived. */
const STOPPED_EARLY = 'The recorder was restarting, so this video was not saved';

/** Temporary file a clip is written to while recording. */
export const partFileName = (/** @type {string} */ id) => `${id}.part.ts`;

/**
 * @param {any} n
 * @returns {'ding' | 'motion' | null}
 */
export function classifyNotification(n) {
  const category = n?.android_config?.category;
  if (category === DING_CATEGORY) return 'ding';
  if (category === MOTION_CATEGORY) return 'motion';
  return null;
}

/**
 * When Ring says the event happened, falling back to when we heard about it.
 * @param {any} n
 * @param {number} receivedAt
 */
export function eventTimeOf(n, receivedAt) {
  let at = Date.parse(n?.data?.event?.ding?.created_at ?? '');
  if (!Number.isFinite(at)) {
    const t = Number(n?.analytics?.triggered_at);
    at = t > 1e12 ? t : t > 1e9 ? t * 1000 : Number.NaN;
  }
  // Ignore anything implausible (clock problems, old replayed alerts).
  if (!Number.isFinite(at) || Math.abs(at - receivedAt) > 5 * 60_000) return receivedAt;
  return at;
}

/**
 * Turns the camera's alerts into saved clips: one clip per burst of
 * activity, extended while more alerts arrive, up to max_clip_seconds.
 */
export class CameraRecorder {
  /**
   * @param {{ camera: CameraLike, store: EventStore, config: Config,
   *           timing?: { noVideoTimeoutMs?: number, retryDelayMs?: number },
   *           onClipDone?: (meta: EventMeta) => void, onClipStart?: () => void }} opts
   */
  constructor({ camera, store, config, timing = {}, onClipDone, onClipStart }) {
    this.camera = camera;
    this.store = store;
    this.config = config;
    this.noVideoTimeoutMs = timing.noVideoTimeoutMs ?? 25_000;
    this.retryDelayMs = timing.retryDelayMs ?? 1_500;
    this.onClipDone = onClipDone;
    /** Called just before a clip asks for live view (a snapshot in progress gives way). */
    this.onClipStart = onClipStart;
    /** @type {Clip | null} */
    this.active = null;
    /** @type {Set<Clip>} */
    this.running = new Set();
    /** @type {Map<string, number>} */
    this.seen = new Map();
    /** @type {number | null} */
    this.lastEventAt = null;
    /** @type {string | null} Warning shown on the status line, e.g. end-to-end encryption. */
    this.warning = null;
    /** @type {import('rxjs').Subscription | null} */
    this.sub = null;
  }

  attach() {
    this.sub = this.camera.onNewNotification.subscribe((n) => {
      try {
        this.handleNotification(n);
      } catch (e) {
        log.error(`${this.camera.name}: could not handle alert: ${errMsg(e)}`);
      }
    });
    return this;
  }

  /**
   * @param {any} n  A Ring push notification (PushNotificationDingV2).
   * @param {number} [receivedAt]
   */
  handleNotification(n, receivedAt = Date.now()) {
    const kind = classifyNotification(n);
    if (!kind) return;
    const name = this.camera.name;

    if (n?.data?.device?.e2ee_enabled === true) {
      this.warning =
        'End-to-end encryption is turned on for this camera in the Ring app, which stops anything else from receiving its video. Turn it off to record.';
    }

    const rawId = n?.data?.event?.ding?.id;
    const dingId = rawId == null ? null : String(rawId);
    if (dingId) {
      if (this.seen.has(dingId)) {
        log.debug(`${name}: ignoring repeated alert ${dingId}`);
        return;
      }
      this.seen.set(dingId, receivedAt);
      for (const [id, t] of this.seen) if (receivedAt - t > 15 * 60_000) this.seen.delete(id);
    }

    if (kind === 'motion' && !this.config.recordMotion) {
      log.info(`${name}: motion (not recorded: motion recording is turned off)`);
      return;
    }

    const at = eventTimeOf(n, receivedAt);
    const ding = n?.data?.event?.ding ?? {};
    /** @type {Marker} */
    const marker = {
      kind,
      at,
      receivedAt,
      dingId,
      detection: ding.detection_type || ding.subtype || null,
    };
    this.lastEventAt = at;
    log.info(
      `${name}: ${kind === 'ding' ? 'doorbell pressed' : 'motion detected'}` +
        ` (alert arrived ${((receivedAt - at) / 1000).toFixed(1)}s after the event)`,
    );

    if (this.active && this.active.acceptsMarkers) {
      this.active.addMarker(marker);
      return;
    }
    this.onClipStart?.();
    const clip = new Clip(this, marker);
    this.active = clip;
    this.running.add(clip);
    clip
      .run()
      .catch((e) => log.error(`${name}: recording failed: ${errMsg(e)}`))
      .finally(() => {
        if (this.active === clip) this.active = null;
        this.running.delete(clip);
        this.onClipDone?.(clip.meta);
      });
  }

  get isRecording() {
    return Boolean(this.active);
  }

  /** Stops any recording and waits (up to timeoutMs) for clips to be saved. */
  async shutdown(timeoutMs = 15_000) {
    this.sub?.unsubscribe();
    this.sub = null;
    for (const clip of this.running) clip.stop('shutdown');
    const all = Promise.all([...this.running].map((c) => c.done));
    await Promise.race([all, sleep(timeoutMs)]);
  }
}

class Clip {
  /**
   * @param {CameraRecorder} rec
   * @param {Marker} marker
   */
  constructor(rec, marker) {
    this.rec = rec;
    const { day, stamp } = localParts(marker.at);
    /** @type {EventMeta} */
    this.meta = {
      id: rec.store.newId(stamp, slugify(rec.camera.name)),
      day,
      cameraId: rec.camera.id,
      cameraName: rec.camera.name,
      kind: marker.kind,
      eventAt: marker.at,
      markers: [marker],
      status: 'recording',
      requestedAt: null,
      firstPacketAt: null,
      firstFrameAt: null,
      endedAt: null,
      duration: null,
      size: 0,
      video: null,
      thumb: null,
      width: null,
      height: null,
      hasAudio: null,
      starred: false,
      error: null,
      stream: null,
    };
    /** @type {'starting' | 'recording' | 'finishing'} */
    this.state = 'starting';
    this.wantEnd = 0;
    this.cancelled = false;
    /** @type {SessionLike | null} */
    this.session = null;
    /** @type {Promise<void>} */
    this.done = Promise.resolve();
  }

  get acceptsMarkers() {
    return this.state === 'starting' || this.state === 'recording';
  }

  /** @param {'ding' | 'motion'} kind */
  clipMs(kind) {
    const c = this.rec.config;
    return (kind === 'ding' ? c.dingClipSeconds : c.motionClipSeconds) * 1000;
  }

  /**
   * @param {number} base
   * @param {'ding' | 'motion'} kind
   */
  extend(base, kind) {
    this.wantEnd = Math.max(this.wantEnd, base + this.clipMs(kind));
  }

  get endAt() {
    const first = this.meta.firstFrameAt;
    if (!first) return Number.POSITIVE_INFINITY;
    return Math.min(this.wantEnd, first + this.rec.config.maxClipSeconds * 1000);
  }

  /** @param {Marker} marker */
  addMarker(marker) {
    this.meta.markers.push(marker);
    if (marker.kind === 'ding') this.meta.kind = 'ding';
    if (this.meta.firstFrameAt) this.extend(Date.now(), marker.kind);
    this.rec.store.save(this.meta).catch(() => {});
  }

  /**
   * @param {number} now            When the first full picture (keyframe) arrived.
   * @param {number} firstPacketAt  When the first video packet arrived.
   */
  onFirstVideo(now, firstPacketAt) {
    this.meta.firstPacketAt = firstPacketAt;
    this.meta.firstFrameAt = now;
    this.state = 'recording';
    for (const m of this.meta.markers) this.extend(now, m.kind);
    // Where the time went, so a slow start can be traced: Ring's alert reaching
    // us, then the live view starting, then the first full picture.
    const requested = this.meta.requestedAt ?? firstPacketAt;
    const s = (/** @type {number} */ ms) => `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
    log.info(
      `${this.rec.camera.name}: recording (video started ${s(now - this.meta.eventAt)} after the event: ` +
        `alert ${s(requested - this.meta.eventAt)}, live view ${s(firstPacketAt - requested)}, ` +
        `first full picture ${s(now - firstPacketAt)})`,
    );
    this.rec.store.save(this.meta).catch(() => {});
  }

  /** @param {string} reason */
  stop(reason) {
    this.cancelled = true;
    log.debug(`${this.rec.camera.name}: stopping clip (${reason})`);
    this.session?.stop();
  }

  run() {
    this.done = this.runInner();
    return this.done;
  }

  async runInner() {
    const { store, camera } = this.rec;
    // Ask Ring for video straight away; the event's file is written meanwhile.
    store.save(this.meta).catch(() => {});
    const part = store.pathFor(this.meta, partFileName(this.meta.id));
    for (let attempt = 1; attempt <= 2 && !this.cancelled; attempt++) {
      try {
        await this.recordOnce(part);
        this.meta.error = null;
        break;
      } catch (e) {
        const msg = errMsg(e);
        this.meta.error = msg;
        log.warn(`${camera.name}: could not get video (attempt ${attempt} of 2): ${msg}`);
        if (attempt === 2 || this.cancelled) break;
        await sleep(this.rec.retryDelayMs);
      }
    }
    this.state = 'finishing';
    if (this.rec.active === this) this.rec.active = null;
    await finalizeClip(store, this.meta, part);
  }

  /** @param {string} part */
  async recordOnce(part) {
    const { camera, config } = this.rec;
    this.meta.requestedAt ??= Date.now();
    const session = await startLiveCallWithTimeout(camera, this.rec.noVideoTimeoutMs);
    this.session = session;
    if (this.cancelled) {
      session.stop();
      throw new Error(STOPPED_EARLY);
    }
    const writer = new RtpRecorder({
      session,
      file: part,
      recordAudio: config.recordAudio,
      ffmpegPath: config.ffmpegPath,
      label: camera.name,
      onFirstKeyframe: (at, firstPacketAt) => this.onFirstVideo(at, firstPacketAt),
    }).begin();
    const started = Date.now();
    let timedOut = false;
    await new Promise((resolve) => {
      const finish = () => {
        clearInterval(timer);
        resolve(undefined);
      };
      const timer = setInterval(() => {
        const now = Date.now();
        if (this.cancelled) finish();
        else if (!writer.gotVideo && now - started > this.rec.noVideoTimeoutMs) {
          timedOut = true;
          finish();
        } else if (writer.gotVideo && now >= this.endAt) finish();
      }, 200);
      firstValueFrom(session.onCallEnded).then(finish, finish);
    });
    // Stop listening first, then end the live view at once (it uses the
    // doorbell's battery) while ffmpeg finishes the file.
    const stopping = writer.stop();
    session.stop();
    this.session = null;
    const result = await stopping;
    if (result.stderr) log.debug(`${camera.name}: video writer said: ${result.stderr}`);
    const { stats } = result;
    log.debug(
      `${camera.name}: video packets ${stats.packets}, out of order ${stats.reordered}, ` +
        `lost ${stats.lost}, too late ${stats.late}, stray ${stats.strays ?? 0}, ` +
        `numbering restarts ${stats.restarts ?? 0}, fresh pictures asked for ${stats.keyframeRequests}`,
    );
    if (writer.gotVideo) {
      this.meta.stream = stats;
      if (stats.lost > 0) {
        log.info(
          `${camera.name}: ${stats.lost} of ${stats.packets} video packets never arrived from Ring, ` +
            'so the picture may break up for a moment (often weak Wi-Fi at the door)',
        );
      }
    }
    if (!writer.gotVideo) {
      if (this.cancelled) throw new Error(STOPPED_EARLY);
      throw new Error(
        timedOut
          ? `No video from the camera after ${Math.round(this.rec.noVideoTimeoutMs / 1000)}s`
          : 'The stream ended before any video arrived',
      );
    }
  }
}

/**
 * Asks Ring for a live stream, giving up after timeoutMs. A stream that turns
 * up after we gave up is closed straight away.
 * @param {CameraLike} camera
 * @param {number} timeoutMs
 * @returns {Promise<SessionLike>}
 */
export function startLiveCallWithTimeout(camera, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      reject(new Error(`Ring did not start a video stream within ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    camera.startLiveCall().then(
      (session) => {
        clearTimeout(timer);
        if (settled) session.stop();
        else resolve(session);
        settled = true;
      },
      (e) => {
        clearTimeout(timer);
        if (!settled) reject(e);
        settled = true;
      },
    );
  });
}

/**
 * Turns the fragmented recording into the final MP4 and thumbnail, and marks
 * the event complete (or failed, with the reason). Also used at start-up to
 * rescue clips interrupted by a restart.
 * @param {EventStore} store
 * @param {EventMeta} meta
 * @param {string} part
 * @param {{ recovered?: boolean }} [opts]
 */
export async function finalizeClip(store, meta, part, { recovered = false } = {}) {
  meta.status = 'processing';
  meta.endedAt ??= Date.now();
  await store.save(meta);

  const finalPath = store.pathFor(meta, `${meta.id}.mp4`);
  const rawPath = store.pathFor(meta, `${meta.id}.ts`);
  const thumbPath = store.pathFor(meta, `${meta.id}.jpg`);
  const partSize = recovered ? await media.fileSize(part) : await media.waitForStableFile(part, { settleMs: 500 });

  let videoPath = finalPath;
  /** @type {string | null} */
  let note = null;
  if (partSize >= 1024) {
    const remux = await media.remuxFaststart(part, finalPath);
    if (remux.ok) {
      await fsp.rm(part, { force: true });
    } else {
      // Keep the raw recording rather than lose the clip.
      log.warn(`${meta.cameraName}: could not convert the video for phones (${remux.err || 'unknown error'}); keeping the raw recording`);
      await fsp.rename(part, rawPath);
      videoPath = rawPath;
      note = "This video couldn't be prepared for playing on a phone. Download it to watch it on a computer.";
    }
  } else {
    await fsp.rm(part, { force: true });
    if ((await media.fileSize(finalPath)) === 0 && (await media.fileSize(rawPath)) > 0) videoPath = rawPath;
  }

  const info = (await media.fileSize(videoPath)) > 0 ? await media.probe(videoPath) : null;
  if (!info || !info.video || !info.duration) {
    await fsp.rm(videoPath, { force: true });
    meta.status = 'failed';
    meta.error ??= recovered
      ? 'The recorder restarted during this event'
      : 'No video was received from the camera';
    meta.size = 0;
    meta.video = null;
    meta.thumb = null;
    await store.save(meta);
    log.warn(`${meta.cameraName}: event saved without video (${meta.error})`);
    return meta;
  }

  // Thumbnail: the moment the doorbell was pressed if that's in the video, otherwise early on.
  const firstDing = meta.markers.find((m) => m.kind === 'ding');
  let thumbAt = 0.8;
  if (firstDing && meta.firstFrameAt && firstDing.at > meta.firstFrameAt) {
    thumbAt = (firstDing.at - meta.firstFrameAt) / 1000 + 0.8;
  }
  thumbAt = clamp(thumbAt, 0, Math.max(0, info.duration - 0.3));
  const thumbOk = await media.makeThumbnail(videoPath, thumbPath, thumbAt);

  meta.video = path.basename(videoPath);
  meta.thumb = thumbOk ? path.basename(thumbPath) : null;
  meta.duration = Math.round(info.duration * 10) / 10;
  meta.width = info.video.width || null;
  meta.height = info.video.height || null;
  meta.hasAudio = info.hasAudio;
  meta.size = (await media.fileSize(videoPath)) + (thumbOk ? await media.fileSize(thumbPath) : 0);
  meta.status = 'complete';
  if (note) meta.error = note;
  else if (!recovered) meta.error = null;
  await store.save(meta);
  log.info(
    `${meta.cameraName}: saved ${meta.duration}s ${meta.kind === 'ding' ? 'doorbell' : 'motion'} clip` +
      ` (${(meta.size / 1024 ** 2).toFixed(1)} MB)`,
  );
  return meta;
}

/**
 * Finishes or marks failed any events left half-done by a restart.
 * @param {EventStore} store
 */
export async function recoverIncomplete(store) {
  for (const meta of store.incomplete()) {
    log.info(`Recovering interrupted event ${meta.id}`);
    try {
      await finalizeClip(store, meta, store.pathFor(meta, partFileName(meta.id)), { recovered: true });
    } catch (e) {
      meta.status = 'failed';
      meta.error = `Could not recover after a restart: ${errMsg(e)}`;
      await store.save(meta).catch(() => {});
    }
  }
}
