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
 * - Stray packets with unrelated numbers are dropped, and when Ring restarts
 *   its numbering the new numbering is followed, with what ffmpeg sees
 *   renumbered so it carries on smoothly.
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
 * @typedef {{
 *   header: { payloadType: number, sequenceNumber: number, timestamp?: number, ssrc?: number, extensions?: unknown[] },
 *   payload: Buffer,
 *   serialize: () => Buffer,
 * }} RtpLike
 */

/**
 * @typedef {Object} StreamStats
 * @property {number} packets          Video packets received.
 * @property {number} reordered        Arrived out of order but in time (many are copies re-sent after a loss).
 * @property {number} lost             Never arrived, or arrived too late to use.
 * @property {number} late             Arrived after being given up on.
 * @property {number} [strays]         Didn't belong to the stream (numbers unrelated to it), so dropped.
 * @property {number} [restarts]       Times Ring restarted the packet numbering.
 * @property {number} keyframeRequests Fresh full pictures asked for because of a loss or restart.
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
 * How far sequence number a is ahead of b (negative if behind), allowing for
 * the wrap at 65536.
 * @param {number} a
 * @param {number} b
 */
export function seqDiff(a, b) {
  return ((((a - b) & 0xffff) + 0x8000) & 0xffff) - 0x8000;
}

/**
 * @typedef {{ packet: RtpLike, at: number, expected?: number | null }} Arrival A packet and when it arrived (and, if set aside, the number the stream expected then).
 * @typedef {{ ssrc: number | undefined, first: number, last: number, lastAt: number, packets: Arrival[] }} Run
 *   Set-aside packets whose numbers follow on from each other.
 */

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
 *
 * Ring doesn't always number its packets neatly. Just after a doorbell press
 * it has sent a scatter of packets with unrelated numbers, and restarted its
 * numbering part-way through. So a packet that doesn't follow on from the
 * stream is set aside, not trusted. If more packets follow on from it, it's
 * real:
 * - still ahead within the stream's numbering: the stream lost a long run of
 *   packets, and the gap is handled like any other;
 * - anywhere else: the numbering restarted. Once the old numbering has gone
 *   quiet, the new one is followed from its first packet (onRestart).
 * Set-aside packets that nothing follows on from are strays, and are dropped.
 */
export class ReorderBuffer {
  /**
   * @param {{
   *   waitMs: number,
   *   onPacket: (packet: RtpLike, at: number) => void,
   *   onLoss?: (count: number) => void,
   *   onRestart?: (from: number, to: number) => void,
   *   onStray?: (packet: RtpLike, expected: number) => void,
   *   maxJump?: number,
   *   near?: number,
   *   confirm?: number,
   *   quietMs?: number,
   * }} opts
   */
  constructor({ waitMs, onPacket, onLoss, onRestart, onStray, maxJump = 3000, near = 64, confirm = 3, quietMs = 300 }) {
    this.waitMs = waitMs;
    this.onPacket = onPacket;
    this.onLoss = onLoss;
    this.onRestart = onRestart;
    this.onStray = onStray;
    /** Packets up to this far behind are late copies or duplicates; further off, possibly a new numbering. */
    this.maxJump = maxJump;
    /** Packets up to this far ahead belong to the stream without question. */
    this.near = near;
    /** Set-aside packets that follow on from each other needed before they're believed. */
    this.confirm = confirm;
    /** How long the old numbering must have been silent before a new one is followed. */
    this.quietMs = quietMs;
    /** @type {Map<number, Arrival>} Waiting packets, by sequence number counted on past 65535. */
    this.held = new Map();
    /** @type {number | null} The next sequence number to hand on (counted on past 65535). */
    this.next = null;
    /** @type {number | undefined} The source (SSRC) of the stream being followed. */
    this.ssrc = undefined;
    this.highest = -Infinity;
    /** @type {Set<number>} Recently given-up sequence numbers. */
    this.skipped = new Set();
    /** @type {Run[]} */
    this.runs = [];
    /** When a packet of the stream being followed last arrived. */
    this.lastSeenAt = -Infinity;
    /** When the newest packet handed on arrived. */
    this.lastReleaseAt = -Infinity;
    /** @type {NodeJS.Timeout | undefined} */
    this.timer = undefined;
    /** @type {number | null} The gap the timer is for. */
    this.timerFor = null;
    this.stats = { received: 0, reordered: 0, lost: 0, late: 0, duplicates: 0, strays: 0, restarts: 0 };
  }

  /**
   * @param {RtpLike} packet
   * @param {number} [at] When it arrived.
   */
  push(packet, at = Date.now()) {
    this.stats.received++;
    const seq = packet.header.sequenceNumber;
    if (this.next !== null && packet.header.ssrc === this.ssrc) {
      const ahead = seqDiff(seq, this.next & 0xffff);
      const n = this.next + ahead;
      if (ahead < 0 && ahead >= -this.maxJump) {
        // Behind: a duplicate, or a copy that came after we gave up on it.
        if (this.skipped.has(n)) this.stats.late++;
        else this.stats.duplicates++;
        return;
      }
      if (ahead >= 0 && (ahead <= this.near || this.besideHeld(n))) {
        this.lastSeenAt = at;
        this.hold(packet, n, at);
        this.drain();
        return;
      }
    }
    // Not part of the stream, or there's no stream yet: even the very first
    // packets aren't trusted until a few follow on from each other.
    this.setAside(packet, seq, at);
  }

  /** @param {number} n */
  besideHeld(n) {
    return this.held.has(n - 1) || this.held.has(n + 1) || this.held.has(n - 2) || this.held.has(n + 2);
  }

  /**
   * @param {RtpLike} packet
   * @param {number} n Its sequence number, counted on past 65535.
   * @param {number} at
   */
  hold(packet, n, at) {
    if (this.held.has(n)) {
      this.stats.duplicates++;
      return;
    }
    if (n < this.highest) this.stats.reordered++;
    else this.highest = n;
    this.held.set(n, { packet, at });
  }

  /**
   * Keeps a packet that doesn't follow on from the stream until it's clear
   * whether it starts something or is a stray.
   * @param {RtpLike} packet
   * @param {number} seq
   * @param {number} at
   */
  setAside(packet, seq, at) {
    this.stats.strays++;
    const { ssrc } = packet.header;
    for (const r of this.runs) if (at - r.lastAt > 2000) this.dropRun(r);
    this.runs = this.runs.filter((r) => at - r.lastAt <= 2000);
    let run = this.runs.find((r) => r.ssrc === ssrc && Math.abs(seqDiff(seq, r.last)) <= 5);
    if (!run) {
      run = { ssrc, first: seq, last: seq, lastAt: at, packets: [] };
      this.runs.push(run);
      if (this.runs.length > 16) {
        let quietest = 0;
        for (let i = 1; i < this.runs.length; i++) if (this.runs[i].lastAt < this.runs[quietest].lastAt) quietest = i;
        this.dropRun(this.runs.splice(quietest, 1)[0]);
      }
    } else if (run.packets.some((p) => p.packet.header.sequenceNumber === seq)) {
      return;
    }
    if (seqDiff(seq, run.last) > 0) run.last = seq;
    if (seqDiff(seq, run.first) < 0) run.first = seq;
    run.lastAt = at;
    run.packets.push({ packet, at, expected: this.next === null ? null : this.next & 0xffff });
    if (run.packets.length > 512) run.packets.shift();
    if (run.packets.length >= this.confirm) this.adopt(run, at);
  }

  /**
   * Enough set-aside packets follow on from each other to be real.
   * @param {Run} run
   * @param {number} at
   */
  adopt(run, at) {
    const first = this.next === null;
    const ahead = first ? 0 : seqDiff(run.first, /** @type {number} */ (this.next) & 0xffff);
    const sameStream = !first && run.ssrc === this.ssrc && ahead > 0 && ahead < this.maxJump;
    // A new numbering is only followed once the old one has stopped, so late
    // packets from either side can't make us switch back and forth.
    if (!first && !sameStream && at - this.lastSeenAt < this.quietMs) return;
    this.runs.splice(this.runs.indexOf(run), 1);
    this.stats.strays -= run.packets.length;
    const packets = [...run.packets].sort(
      (a, b) => seqDiff(a.packet.header.sequenceNumber, run.first) - seqDiff(b.packet.header.sequenceNumber, run.first),
    );
    if (!sameStream) {
      // Finish the old numbering (if any), then carry on from the start of the new one.
      this.flush();
      const from = this.next === null ? null : this.next & 0xffff;
      const to = packets[0].packet.header.sequenceNumber;
      this.next = to;
      this.ssrc = run.ssrc;
      this.highest = -Infinity;
      this.skipped.clear();
      this.runs = [];
      if (from !== null) {
        this.stats.restarts++;
        this.onRestart?.(from, to);
      }
    }
    // Otherwise it's more of the same stream after a long gap, which is waited
    // for and given up on like any other.
    this.lastSeenAt = at;
    const base = /** @type {number} */ (this.next);
    for (const { packet, at: arrived } of packets) {
      const d = seqDiff(packet.header.sequenceNumber, base & 0xffff);
      if (d >= 0) this.hold(packet, base + d, arrived);
    }
    this.drain();
  }

  drain() {
    while (this.next !== null) {
      const entry = this.held.get(this.next);
      if (!entry) break;
      this.held.delete(this.next);
      this.next++;
      this.release(entry);
    }
    if (!this.held.size) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.timerFor = null;
    } else if (this.timerFor !== this.next) {
      // Waiting for a missing packet: give it waitMs from when the first packet
      // after it arrived, or from the last one handed on if that's later (while
      // packets keep coming in order, nothing is missing yet).
      clearTimeout(this.timer);
      const first = this.firstHeld();
      const since = Math.max(/** @type {Arrival} */ (this.held.get(first)).at, this.lastReleaseAt);
      this.timerFor = this.next;
      this.timer = setTimeout(() => this.giveUp(), Math.max(0, since + this.waitMs - Date.now()));
    }
  }

  /** @param {Arrival} entry */
  release(entry) {
    if (entry.at > this.lastReleaseAt) this.lastReleaseAt = entry.at;
    this.onPacket(entry.packet, entry.at);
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
  /**
   * Set-aside packets that never turned out to belong: these are the strays.
   * (Packets that only arrived early are taken back into the stream, and not reported.)
   * @param {Run} run
   */
  dropRun(run) {
    for (const p of run.packets) if (p.expected != null) this.onStray?.(p.packet, p.expected);
  }

  flush() {
    for (const r of this.runs) this.dropRun(r);
    this.runs = [];
    clearTimeout(this.timer);
    this.timer = undefined;
    this.timerFor = null;
    while (this.held.size) {
      this.skip(this.firstHeld());
      while (this.next !== null && this.held.has(this.next)) {
        const entry = /** @type {Arrival} */ (this.held.get(this.next));
        this.held.delete(this.next);
        this.next++;
        this.release(entry);
      }
    }
  }
}

/**
 * @typedef {{ clock: number, seqOffset: number, tsOffset: number, lastSeq: number, lastIn: number | null, lastOut: number, lastAt: number, restarted: boolean }} OutState
 *   How one track's packets are renumbered and re-timed on the way to ffmpeg.
 */

/**
 * @param {number} clock RTP clock rate.
 * @returns {OutState}
 */
function outState(clock) {
  return { clock, seqOffset: 0, tsOffset: 0, lastSeq: -1, lastIn: null, lastOut: 0, lastAt: 0, restarted: false };
}

/**
 * Serializes a packet for ffmpeg with its numbering and clock carried on
 * smoothly across Ring's restarts. ffmpeg throws away the first packet after a
 * jump in numbering (at a restart, the one with the picture settings), and a
 * jump in the clock garbles the video's timing. Otherwise packets go through
 * unchanged.
 * @param {OutState} o
 * @param {RtpLike} packet
 * @param {number} at When it arrived.
 */
export function rewrite(o, packet, at) {
  const seq = packet.header.sequenceNumber;
  const ts = (packet.header.timestamp ?? 0) >>> 0;
  if (o.restarted && o.lastSeq >= 0) o.seqOffset = (o.lastSeq + 1 - seq) & 0xffff;
  if (o.lastIn !== null) {
    // Compare how far the camera's clock moved with how much time really passed.
    const moved = (ts - o.lastIn) | 0;
    const passed = Math.round(((at - o.lastAt) * o.clock) / 1000);
    const off = Math.abs(moved - passed);
    if ((o.restarted && (moved < 0 || off > o.clock)) || off > 5 * o.clock) {
      o.tsOffset = (o.lastOut + Math.max(1, passed) - ts) >>> 0;
    }
  }
  o.restarted = false;
  const outSeq = (seq + o.seqOffset) & 0xffff;
  const outTs = (ts + o.tsOffset) >>> 0;
  o.lastSeq = outSeq;
  o.lastIn = ts;
  o.lastOut = outTs;
  o.lastAt = at;
  const buf = packet.serialize();
  if (buf.length >= 12) {
    if (o.seqOffset) buf.writeUInt16BE(outSeq, 2);
    if (o.tsOffset) buf.writeUInt32BE(outTs, 4);
  }
  return buf;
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
    /** @type {{ track: number, buf: Buffer }[]} Packets waiting for ffmpeg to start. */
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
      video: new ReorderBuffer({
        waitMs: videoWaitMs,
        onPacket: (p, at) => this.forward('video', p, at),
        onLoss: () => this.repairPicture(),
        onRestart: (from, to) => this.restarted('video', from, to),
        onStray: (p, expected) => this.stray('video', p, expected),
      }),
      audio: new ReorderBuffer({
        waitMs: audioWaitMs,
        onPacket: (p, at) => this.forward('audio', p, at),
        onRestart: (from, to) => this.restarted('audio', from, to),
        onStray: (p, expected) => this.stray('audio', p, expected),
      }),
    };
    this.out = { video: outState(90000), audio: outState(48000) };
    /** Out-of-line packets described in the log so far (only the first few are). */
    this.strayNotes = 0;
    /** @type {RtspFeed | null} */
    this.feed = null;
    /** @type {import('node:child_process').ChildProcess | null} */
    this.ff = null;
    this.stopped = false;
    /** ffmpeg's messages: the start, and the latest. */
    this.stderrHead = '';
    this.stderrTail = '';
    this.stderrLength = 0;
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
    return {
      packets: v.received,
      reordered: v.reordered,
      lost: v.lost,
      late: v.late,
      strays: v.strays,
      restarts: v.restarts,
      keyframeRequests: this.keyframeRequests,
    };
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
    } else if (this.audioPt === null) {
      this.audioPt = packet.header.payloadType;
      this.out.audio.clock = this.audioPt === 0 || this.audioPt === 8 ? 8000 : 48000;
    }
    this.reorder[kind].push(packet, now);
  }

  /**
   * Takes packets in order from the reorder buffers.
   * @param {'video' | 'audio'} kind
   * @param {RtpLike} packet
   * @param {number} at When it arrived.
   */
  forward(kind, packet, at) {
    if (kind === 'video' && this.firstKeyframeAt === null && isH264KeyframeStart(packet.payload)) {
      this.firstKeyframeAt = at;
      this.onFirstKeyframe?.(at, this.firstPacketAt ?? at);
    }
    const buf = rewrite(this.out[kind], packet, at);
    const track = kind === 'video' ? 0 : 1;
    if (this.feed) this.feed.send(track, buf);
    else if (this.queue.length < this.queueLimit) this.queue.push({ track, buf });
  }

  /**
   * Ring restarted its packet numbering; the reorder buffer now follows the new one.
   * @param {'video' | 'audio'} kind
   * @param {number} from The number that was expected next.
   * @param {number} to Where the new numbering starts.
   */
  restarted(kind, from, to) {
    this.out[kind].restarted = true;
    log.debug(`${this.label}: Ring restarted the ${kind} packet numbering (expected ${from}, now ${to})`);
    if (kind === 'video') this.repairPicture();
  }

  /**
   * Describes the first few packets that didn't follow on from the stream, to
   * help work out where they come from.
   * @param {'video' | 'audio'} kind
   * @param {RtpLike} packet
   * @param {number} expected
   */
  stray(kind, packet, expected) {
    if (this.strayNotes >= 12) return;
    this.strayNotes++;
    const h = packet.header;
    const o = this.out[kind];
    const ssrc = this.reorder[kind].ssrc;
    const source = h.ssrc === ssrc ? 'same source' : `source ${h.ssrc} (stream ${ssrc})`;
    const clock =
      h.timestamp === undefined || o.lastIn === null
        ? ''
        : `, clock ${(((h.timestamp - o.lastIn) | 0) / o.clock).toFixed(2)}s from the stream`;
    const nal = kind === 'video' && packet.payload.length ? `, NAL type ${packet.payload[0] & 0x1f}` : '';
    log.debug(
      `${this.label}: ${kind} packet out of line: number ${h.sequenceNumber} (expected about ${expected}), ` +
        `payload type ${h.payloadType}, ${source}${clock}, ${h.extensions?.length ?? 0} header extension(s), ` +
        `${packet.payload.length} bytes${nal}`,
    );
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
      const text = String(d);
      if (this.stderrHead.length < 1500) this.stderrHead += text.slice(0, 1500 - this.stderrHead.length);
      this.stderrTail = (this.stderrTail + text).slice(-2500);
      this.stderrLength += text.length;
    });
    // Hand over everything received so far, in order. The feed holds it until
    // ffmpeg has connected and asked for the stream.
    this.feed = feed;
    const queued = this.queue;
    this.queue = [];
    for (const { track, buf } of queued) feed.send(track, buf);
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
    return { exitCode, stderr: this.stderr(), stats: this.stats };
  }

  /** ffmpeg's messages, or the start and end of them if there were many. */
  stderr() {
    if (this.stderrLength <= this.stderrHead.length + 2500) {
      // Nothing was cut from the middle.
      return (this.stderrHead + this.stderrTail.slice(this.stderrHead.length + this.stderrTail.length - this.stderrLength)).trim();
    }
    return `${this.stderrHead.trimEnd()}\n…\n${this.stderrTail.trimStart()}`.trim();
  }
}
