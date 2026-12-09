// @ts-check
/**
 * Writes the camera's RTP packets (as handed out by ring-client-api's
 * StreamingSession) to a file using our own ffmpeg process.
 *
 * Why not StreamingSession.startTranscoding()? Testing showed two problems
 * with it: (1) when the stream stops, its ffmpeg never exits (one SIGTERM is
 * not enough without RTCP, which the library doesn't pass on), leaving a
 * stuck process after every clip; (2) recording straight to MP4 can write
 * nothing at all for dark or still scenes, i.e. a doorstep at night.
 *
 * Here:
 * - Packets are kept from the very first one, so nothing is lost while ffmpeg
 *   starts.
 * - They're put back in order, with time for packets Ring re-sends after a
 *   loss to arrive (ReorderBuffer). If one never comes, the camera is asked
 *   for a fresh full picture straight away, so the damage is brief.
 * - They reach ffmpeg over a local TCP connection (RtspFeed), which can't drop
 *   anything if ffmpeg falls behind for a moment. Over UDP the burst at the
 *   start of each clip overflowed the socket and broke up the picture.
 * - Video is copied untouched, audio is converted to AAC, and the output is
 *   MPEG-TS flushed packet by packet, so whatever has arrived is on disk even
 *   after a crash or power cut. It's turned into MP4 afterwards.
 */
import { spawn } from 'node:child_process';
import { RtspFeed } from './rtsp-feed.js';
import { log } from './log.js';
import { sleep } from './util.js';

/**
 * @typedef {{ header: { payloadType: number, sequenceNumber: number }, payload: Buffer, serialize: () => Buffer }} RtpLike
 */

/**
 * @typedef {Object} StreamStats
 * @property {number} packets          Video packets received.
 * @property {number} reordered        Arrived out of order but in time (many are copies re-sent after a loss).
 * @property {number} lost             Never arrived, or arrived too late to use.
 * @property {number} late             Arrived after being given up on.
 * @property {number} keyframeRequests Fresh full pictures asked for because of a loss.
 */

/**
 * Waits for a promise, but no longer than ms.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @returns {Promise<T | null>} null if it took longer.
 */
function within(promise, ms) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return /** @type {Promise<T | null>} */ (Promise.race([promise, timeout])).finally(() => clearTimeout(timer));
}

/**
 * Does this H.264 RTP payload start a keyframe (IDR or SPS)?
 * @param {Buffer | undefined} payload
 */
export function isH264KeyframeStart(payload) {
  if (!payload || payload.length < 2) return false;
  const type = payload[0] & 0x1f;
  if (type === 5 || type === 7) return true;
  if (type === 24) {
    // STAP-A: several NAL units, each with a 2-byte length.
    let i = 1;
    while (i + 2 < payload.length) {
      const size = payload.readUInt16BE(i);
      const t = payload[i + 2] & 0x1f;
      if (t === 5 || t === 7) return true;
      i += 2 + size;
    }
    return false;
  }
  if (type === 28) {
    // FU-A: fragment of one NAL unit; the start fragment carries its type.
    return (payload[1] & 0x80) !== 0 && (payload[1] & 0x1f) === 5;
  }
  return false;
}

/**
 * Puts RTP packets back in sequence order and gives missing ones time to turn
 * up. When a video packet is lost on the way, the WebRTC layer asks Ring to
 * send it again, and the copy arrives a little later, out of order. ffmpeg
 * only waits 0.1 s for a missing packet, often too short for a copy from
 * Ring's servers, so on its own it gave up and the picture broke up.
 *
 * Packets come out in order. A gap still open `waitMs` after the packet that
 * follows it arrived is given up on: counted as lost and reported to onLoss.
 * Anything for it that turns up later is dropped.
 */
export class ReorderBuffer {
  /**
   * @param {{
   *   waitMs: number,
   *   onPacket: (packet: RtpLike) => void,
   *   onLoss?: (count: number) => void,
   *   maxJump?: number,
   * }} opts
   */
  constructor({ waitMs, onPacket, onLoss, maxJump = 3000 }) {
    this.waitMs = waitMs;
    this.onPacket = onPacket;
    this.onLoss = onLoss;
    this.maxJump = maxJump;
    /** @type {Map<number, { packet: RtpLike, at: number }>} Waiting packets, by sequence number counted on past 65535. */
    this.held = new Map();
    /** @type {number | null} The next sequence number to hand on (counted on past 65535). */
    this.next = null;
    this.highest = -Infinity;
    /** @type {Set<number>} Recently given-up sequence numbers. */
    this.skipped = new Set();
    /** @type {NodeJS.Timeout | undefined} */
    this.timer = undefined;
    /** @type {number | null} The gap the timer is for. */
    this.timerFor = null;
    this.stats = { received: 0, reordered: 0, lost: 0, late: 0, duplicates: 0 };
  }

  /** @param {RtpLike} packet */
  push(packet) {
    this.stats.received++;
    const seq = packet.header.sequenceNumber;
    if (this.next === null) this.next = seq;
    // How far ahead of the next expected packet this one is, allowing for the wrap at 65536.
    const ahead = ((seq - (this.next & 0xffff) + 0x8000) & 0xffff) - 0x8000;
    if (ahead >= this.maxJump || ahead < -this.maxJump) {
      // Too far off to be a gap or a late copy: the numbering started again.
      this.flush();
      this.skipped.clear();
      this.next = seq;
      this.highest = -Infinity;
      this.push(packet);
      this.stats.received--;
      return;
    }
    const n = this.next + ahead;
    if (ahead < 0 || this.held.has(n)) {
      if (this.skipped.has(n)) this.stats.late++;
      else this.stats.duplicates++;
      return;
    }
    if (n < this.highest) this.stats.reordered++;
    else this.highest = n;
    this.held.set(n, { packet, at: Date.now() });
    this.drain();
  }

  drain() {
    while (this.next !== null) {
      const entry = this.held.get(this.next);
      if (!entry) break;
      this.held.delete(this.next);
      this.next++;
      this.onPacket(entry.packet);
    }
    if (!this.held.size) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.timerFor = null;
    } else if (this.timerFor !== this.next) {
      // Waiting for a missing packet: give it waitMs from when the first packet after it arrived.
      clearTimeout(this.timer);
      const first = this.firstHeld();
      const since = /** @type {{ at: number }} */ (this.held.get(first)).at;
      this.timerFor = this.next;
      this.timer = setTimeout(() => this.giveUp(), Math.max(0, since + this.waitMs - Date.now()));
    }
  }

  giveUp() {
    this.timer = undefined;
    this.timerFor = null;
    if (this.next === null || !this.held.size) return;
    const first = this.firstHeld();
    const missing = first - this.next;
    this.skip(first);
    this.drain();
    if (missing > 0) this.onLoss?.(missing);
  }

  /**
   * Gives up on everything before `to`.
   * @param {number} to
   */
  skip(to) {
    if (this.next === null) return;
    for (let n = this.next; n < to; n++) this.skipped.add(n);
    this.stats.lost += Math.max(0, to - this.next);
    this.next = to;
    if (this.skipped.size > 5000) {
      for (const n of this.skipped) if (n < this.next - 3000) this.skipped.delete(n);
    }
  }

  firstHeld() {
    let first = Infinity;
    for (const n of this.held.keys()) if (n < first) first = n;
    return first;
  }

  /** Hands on everything waiting, in order, without waiting for missing packets. */
  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.timerFor = null;
    while (this.held.size) {
      this.skip(this.firstHeld());
      while (this.next !== null && this.held.has(this.next)) {
        const entry = /** @type {{ packet: RtpLike }} */ (this.held.get(this.next));
        this.held.delete(this.next);
        this.next++;
        this.onPacket(entry.packet);
      }
    }
  }
}

export class RtpRecorder {
  /**
   * @param {{
   *   session: { onVideoRtp: import('rxjs').Observable<any>, onAudioRtp?: import('rxjs').Observable<any>, requestKeyFrame?: () => void },
   *   file: string,
   *   recordAudio: boolean,
   *   ffmpegPath?: string,
   *   label?: string,
   *   onFirstKeyframe?: (at: number, firstPacketAt: number) => void,
   *   videoWaitMs?: number,
   *   audioWaitMs?: number,
   * }} opts
   */
  constructor({ session, file, recordAudio, ffmpegPath = 'ffmpeg', label = 'camera', onFirstKeyframe, videoWaitMs = 500, audioWaitMs = 150 }) {
    this.session = session;
    this.file = file;
    this.recordAudio = recordAudio;
    this.ffmpegPath = ffmpegPath;
    this.label = label;
    this.onFirstKeyframe = onFirstKeyframe;
    /** @type {{ kind: 'video' | 'audio', packet: RtpLike }[]} Packets waiting for ffmpeg to start. */
    this.queue = [];
    this.queueLimit = 5000;
    /** @type {number | null} */
    this.firstPacketAt = null;
    /** @type {number | null} */
    this.firstKeyframeAt = null;
    /** @type {number | null} */
    this.videoPt = null;
    /** @type {number | null} */
    this.audioPt = null;
    this.reorder = {
      video: new ReorderBuffer({ waitMs: videoWaitMs, onPacket: (p) => this.forward('video', p), onLoss: () => this.repairPicture() }),
      audio: new ReorderBuffer({ waitMs: audioWaitMs, onPacket: (p) => this.forward('audio', p) }),
    };
    /** @type {RtspFeed | null} */
    this.feed = null;
    /** @type {import('node:child_process').ChildProcess | null} */
    this.ff = null;
    this.stopped = false;
    this.stderrTail = '';
    this.keyframeRequests = 0;
    this.lastRepairAt = 0;
    /** @type {import('rxjs').Subscription[]} */
    this.subs = [];
    /** @type {Promise<void> | null} */
    this.startPromise = null;
    /** @type {Promise<number | null>} */
    this.exited = Promise.resolve(null);
    /** @type {NodeJS.Timeout | undefined} */
    this.keyframeTimer = undefined;
  }

  /** Start listening for packets. Call straight after the live call is created. */
  begin() {
    this.subs.push(this.session.onVideoRtp.subscribe((p) => this.onPacket('video', p)));
    if (this.recordAudio && this.session.onAudioRtp) {
      this.subs.push(this.session.onAudioRtp.subscribe((p) => this.onPacket('audio', p)));
    }
    return this;
  }

  get gotVideo() {
    return this.firstKeyframeAt !== null;
  }

  /** @returns {StreamStats} */
  get stats() {
    const v = this.reorder.video.stats;
    return { packets: v.received, reordered: v.reordered, lost: v.lost, late: v.late, keyframeRequests: this.keyframeRequests };
  }

  /**
   * @param {'video' | 'audio'} kind
   * @param {RtpLike} packet
   */
  onPacket(kind, packet) {
    if (this.stopped) return;
    const now = Date.now();
    if (kind === 'video') {
      if (this.videoPt === null) {
        this.videoPt = packet.header.payloadType;
        this.firstPacketAt = now;
        // Make sure the camera starts with a full picture, and ask again if it doesn't.
        this.session.requestKeyFrame?.();
        this.keyframeTimer = setInterval(() => {
          if (this.firstKeyframeAt === null && !this.stopped) this.session.requestKeyFrame?.();
          else clearInterval(this.keyframeTimer);
        }, 1500);
        this.startPromise = this.startFfmpeg().catch((e) => {
          log.warn(`${this.label}: could not start the video writer: ${e instanceof Error ? e.message : e}`);
        });
      }
      if (this.firstKeyframeAt === null && isH264KeyframeStart(packet.payload)) {
        this.firstKeyframeAt = now;
        this.onFirstKeyframe?.(now, this.firstPacketAt ?? now);
      }
    } else if (this.audioPt === null) {
      this.audioPt = packet.header.payloadType;
    }
    this.reorder[kind].push(packet);
  }

  /**
   * Takes packets in order from the reorder buffers.
   * @param {'video' | 'audio'} kind
   * @param {RtpLike} packet
   */
  forward(kind, packet) {
    if (this.feed) this.feed.send(kind === 'video' ? 0 : 1, packet.serialize());
    else if (this.queue.length < this.queueLimit) this.queue.push({ kind, packet });
  }

  /** A video packet was lost for good: ask for a fresh full picture so the damage is brief. */
  repairPicture() {
    const now = Date.now();
    if (now - this.lastRepairAt < 1000) return;
    this.lastRepairAt = now;
    this.keyframeRequests++;
    this.session.requestKeyFrame?.();
  }

  async startFfmpeg() {
    // Give audio a moment to show up so we know whether to include it.
    if (this.recordAudio && this.session.onAudioRtp) {
      for (let i = 0; i < 15 && this.audioPt === null && !this.stopped; i++) {
        await sleep(100);
      }
    }
    if (this.stopped) return;
    const withAudio = this.recordAudio && this.audioPt !== null;
    const sdp = [
      'v=0',
      'o=- 0 0 IN IP4 127.0.0.1',
      's=Doorbell',
      'c=IN IP4 127.0.0.1',
      't=0 0',
      `m=video 0 RTP/AVP ${this.videoPt}`,
      `a=rtpmap:${this.videoPt} H264/90000`,
      `a=fmtp:${this.videoPt} packetization-mode=1`,
      'a=control:trackID=0',
    ];
    if (withAudio) {
      const pt = /** @type {number} */ (this.audioPt);
      sdp.push(`m=audio 0 RTP/AVP ${pt}`);
      if (pt === 0) sdp.push('a=rtpmap:0 PCMU/8000');
      else if (pt === 8) sdp.push('a=rtpmap:8 PCMA/8000');
      else sdp.push(`a=rtpmap:${pt} opus/48000/2`);
      sdp.push('a=control:trackID=1');
    }
    const feed = new RtspFeed({ sdp: `${sdp.join('\r\n')}\r\n`, tracks: withAudio ? 2 : 1 });
    const url = await feed.listen();

    const args = [
      '-hide_banner', '-nostdin', '-nostats', '-loglevel', 'warning',
      '-rtsp_transport', 'tcp',
      '-i', url,
      '-map', '0:v:0', '-c:v', 'copy',
      ...(withAudio ? ['-map', '0:a:0', '-c:a', 'aac', '-ac', '1', '-ar', '48000', '-b:a', '64k'] : ['-an']),
      '-f', 'mpegts', '-flush_packets', '1', '-max_interleave_delta', '1000000',
      '-y', this.file,
    ];
    const ff = spawn(this.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    this.ff = ff;
    this.exited = new Promise((resolve) => {
      ff.once('exit', (code) => resolve(code));
      ff.once('error', () => resolve(-1));
    });
    ff.stderr?.on('data', (d) => {
      this.stderrTail = (this.stderrTail + d).slice(-2000);
    });
    // Hand over everything received so far, in order. The feed holds it until
    // ffmpeg has connected and asked for the stream.
    this.feed = feed;
    const queued = this.queue;
    this.queue = [];
    for (const { kind, packet } of queued) this.forward(kind, packet);
  }

  /**
   * Stops recording and waits for ffmpeg to finish the file and exit.
   * @returns {Promise<{ exitCode: number | null, stderr: string, stats: StreamStats }>}
   */
  async stop() {
    if (!this.stopped) {
      this.stopped = true;
      clearInterval(this.keyframeTimer);
      for (const s of this.subs) s.unsubscribe();
      this.subs = [];
      await this.startPromise;
      // Pass on whatever was still waiting for a missing packet, then end the
      // stream: ffmpeg writes out the rest and exits by itself.
      this.reorder.video.flush();
      this.reorder.audio.flush();
      this.feed?.end();
      const ff = this.ff;
      const running = () => ff !== null && ff.exitCode === null && ff.signalCode === null;
      if (running()) {
        await within(this.exited, 8000);
        if (running()) {
          ff?.kill('SIGTERM');
          await within(this.exited, 3000);
        }
        if (running()) {
          log.warn(`${this.label}: video writer did not stop; forcing it`);
          ff?.kill('SIGKILL');
        }
      }
      this.feed?.destroy();
    }
    const exitCode = await within(this.exited, 2000);
    return { exitCode, stderr: this.stderrTail.trim(), stats: this.stats };
  }
}
