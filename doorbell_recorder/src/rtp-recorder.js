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
 * Here: packets are buffered from the very first one (nothing is lost while
 * ffmpeg starts), video is copied untouched, audio is converted to AAC, and
 * the output is MPEG-TS flushed packet by packet, so whatever has arrived is
 * on disk even after a crash or power cut. It's turned into MP4 afterwards.
 */
import dgram from 'node:dgram';
import { spawn } from 'node:child_process';
import { log } from './log.js';

/**
 * @typedef {{ header: { payloadType: number }, payload: Buffer, serialize: () => Buffer }} RtpLike
 */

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
 * Finds a free even UDP port whose next port is free too (RTP + RTCP).
 * @returns {Promise<number>}
 */
async function freePortPair() {
  for (let attempt = 0; attempt < 50; attempt++) {
    const port = 20000 + 2 * Math.floor(Math.random() * 20000);
    const ok = (await canBind(port)) && (await canBind(port + 1));
    if (ok) return port;
  }
  throw new Error('No free UDP ports for recording');
}

/** @param {number} port */
function canBind(port) {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    s.once('error', () => {
      s.close();
      resolve(false);
    });
    s.bind(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

/**
 * Resolves once ffmpeg has bound the port (we can no longer bind it).
 * @param {number} port
 * @param {number} timeoutMs
 * @param {() => boolean} gaveUp
 */
async function waitUntilBound(port, timeoutMs, gaveUp) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (gaveUp()) return false;
    if (!(await canBind(port))) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return false;
}

export class RtpRecorder {
  /**
   * @param {{
   *   session: { onVideoRtp: import('rxjs').Observable<any>, onAudioRtp?: import('rxjs').Observable<any>, requestKeyFrame?: () => void },
   *   file: string,
   *   recordAudio: boolean,
   *   ffmpegPath?: string,
   *   label?: string,
   *   onFirstKeyframe?: (at: number) => void,
   * }} opts
   */
  constructor({ session, file, recordAudio, ffmpegPath = 'ffmpeg', label = 'camera', onFirstKeyframe }) {
    this.session = session;
    this.file = file;
    this.recordAudio = recordAudio;
    this.ffmpegPath = ffmpegPath;
    this.label = label;
    this.onFirstKeyframe = onFirstKeyframe;
    /** @type {{ kind: 'video' | 'audio', packet: RtpLike }[]} */
    this.queue = [];
    this.queueLimit = 3000;
    /** @type {number | null} */
    this.firstPacketAt = null;
    /** @type {number | null} */
    this.firstKeyframeAt = null;
    /** @type {number | null} */
    this.videoPt = null;
    /** @type {number | null} */
    this.audioPt = null;
    /** @type {{ video: number, audio: number | null } | null} */
    this.ports = null;
    /** @type {import('node:child_process').ChildProcess | null} */
    this.ff = null;
    /** @type {dgram.Socket | null} */
    this.sender = null;
    this.forwarding = false;
    this.stopped = false;
    this.stderrTail = '';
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
        this.onFirstKeyframe?.(now);
      }
    } else if (this.audioPt === null) {
      this.audioPt = packet.header.payloadType;
    }
    if (this.forwarding) {
      this.send(kind, packet);
    } else if (this.queue.length < this.queueLimit) {
      this.queue.push({ kind, packet });
    }
  }

  /**
   * @param {'video' | 'audio'} kind
   * @param {RtpLike} packet
   */
  send(kind, packet) {
    const port = kind === 'video' ? this.ports?.video : this.ports?.audio;
    if (!port || !this.sender) return;
    try {
      this.sender.send(packet.serialize(), port, '127.0.0.1');
    } catch {
      // socket closing
    }
  }

  async startFfmpeg() {
    // Give audio a moment to show up so we know whether to include it.
    if (this.recordAudio && this.session.onAudioRtp) {
      for (let i = 0; i < 15 && this.audioPt === null && !this.stopped; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (this.stopped) return;
    const withAudio = this.recordAudio && this.audioPt !== null;
    const videoPort = await freePortPair();
    const audioPort = withAudio ? await freePortPair() : null;
    this.ports = { video: videoPort, audio: audioPort };

    const sdp = [
      'v=0',
      'o=- 0 0 IN IP4 127.0.0.1',
      's=Doorbell',
      'c=IN IP4 127.0.0.1',
      't=0 0',
      `m=video ${videoPort} RTP/AVP ${this.videoPt}`,
      `a=rtpmap:${this.videoPt} H264/90000`,
      `a=fmtp:${this.videoPt} packetization-mode=1`,
    ];
    if (withAudio) {
      const pt = /** @type {number} */ (this.audioPt);
      sdp.push(`m=audio ${audioPort} RTP/AVP ${pt}`);
      if (pt === 0) sdp.push('a=rtpmap:0 PCMU/8000');
      else if (pt === 8) sdp.push('a=rtpmap:8 PCMA/8000');
      else sdp.push(`a=rtpmap:${pt} opus/48000/2`);
    }

    const args = [
      '-hide_banner', '-nostats', '-loglevel', 'warning',
      '-protocol_whitelist', 'pipe,udp,rtp,file',
      '-f', 'sdp', '-i', 'pipe:0',
      '-map', '0:v:0', '-c:v', 'copy',
      ...(withAudio ? ['-map', '0:a:0', '-c:a', 'aac', '-ac', '1', '-ar', '48000', '-b:a', '64k'] : ['-an']),
      '-f', 'mpegts', '-flush_packets', '1', '-max_interleave_delta', '1000000',
      '-y', this.file,
    ];
    const ff = spawn(this.ffmpegPath, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    this.ff = ff;
    this.exited = new Promise((resolve) => {
      ff.once('exit', (code) => resolve(code));
      ff.once('error', () => resolve(-1));
    });
    ff.stderr?.on('data', (d) => {
      this.stderrTail = (this.stderrTail + d).slice(-2000);
    });
    ff.stdin?.on('error', () => {});
    ff.stdin?.end(`${sdp.join('\r\n')}\r\n`);

    this.sender = dgram.createSocket('udp4');
    const ready =
      (await waitUntilBound(videoPort, 5000, () => this.stopped)) &&
      (audioPort === null || (await waitUntilBound(audioPort, 2000, () => this.stopped)));
    if (this.stopped) return;
    if (!ready) log.warn(`${this.label}: video writer was slow to start; sending anyway`);
    // Hand over everything received so far, in order, then go live.
    const queued = this.queue;
    this.queue = [];
    for (const { kind, packet } of queued) this.send(kind, packet);
    this.forwarding = true;
  }

  /**
   * Stops recording and waits for ffmpeg to exit. Data is already on disk.
   * @returns {Promise<{ exitCode: number | null, stderr: string }>}
   */
  async stop() {
    if (!this.stopped) {
      this.stopped = true;
      clearInterval(this.keyframeTimer);
      for (const s of this.subs) s.unsubscribe();
      this.subs = [];
      await this.startPromise;
      this.forwarding = false;
      const ff = this.ff;
      if (ff && ff.exitCode === null) {
        // Let the last packets through ffmpeg, then ask it to stop. Without
        // RTCP it only notices a second signal while waiting for input.
        await new Promise((r) => setTimeout(r, 300));
        ff.kill('SIGTERM');
        await Promise.race([this.exited, new Promise((r) => setTimeout(r, 400))]);
        if (ff.exitCode === null) ff.kill('SIGTERM');
        await Promise.race([this.exited, new Promise((r) => setTimeout(r, 4000))]);
        if (ff.exitCode === null && ff.signalCode === null) {
          log.warn(`${this.label}: video writer did not stop; forcing it`);
          ff.kill('SIGKILL');
        }
      }
      try {
        this.sender?.close();
      } catch {
        // already closed
      }
      this.sender = null;
    }
    const exitCode = await Promise.race([this.exited, new Promise((r) => setTimeout(() => r(null), 2000))]);
    return { exitCode: /** @type {number | null} */ (exitCode), stderr: this.stderrTail.trim() };
  }
}
