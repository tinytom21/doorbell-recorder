// @ts-check
/**
 * A simulated Ring doorbell for trying the recorder without Ring, and for the
 * automated tests. Video goes through ring-client-api's real StreamingSession:
 * only the network connection to Ring is replaced, by a local ffmpeg that
 * sends H.264 + Opus RTP packets shaped like the ones a Ring camera sends.
 */
import dgram from 'node:dgram';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { BehaviorSubject, ReplaySubject, Subject } from 'rxjs';
import { RtpPacket } from 'werift';
import { StreamingSession } from 'ring-client-api/streaming/streaming-session';
import { DING_CATEGORY, MOTION_CATEGORY } from './recorder.js';
import { describeCamera } from './ring.js';
import { log } from './log.js';
import { sleep } from './util.js';

/** @typedef {import('./config.js').Config} Config */

const SOURCES = [
  'testsrc2=size=1280x720:rate=15',
  'gradients=size=1280x720:rate=15:speed=0.03',
  'smptehdbars=size=1280x720:rate=15',
  'life=size=1280x720:rate=15:mold=10:ratio=0.12:death_color=#1b2230:life_color=#e8a33d',
];
let sourceIndex = 0;

/** SDP answer in the shape Ring sends (media sections are what the library uses). */
function ringLikeAnswer() {
  return [
    'v=0',
    'o=- 1 1 IN IP4 127.0.0.1',
    's=Ring',
    't=0 0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'c=IN IP4 127.0.0.1',
    'a=rtpmap:111 opus/48000/2',
    'a=fmtp:111 minptime=10;useinbandfec=1',
    'a=sendonly',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'c=IN IP4 127.0.0.1',
    'a=rtpmap:96 H264/90000',
    'a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
    'a=sendonly',
    '',
  ].join('\r\n');
}

/**
 * Stands in for ring-client-api's WebrtcConnection.
 */
export class FakeRingConnection {
  /**
   * @param {{ answerDelayMs?: number, mediaDelayMs?: number, neverAnswer?: boolean, ffmpegPath?: string, endAfterMs?: number, source?: string }} [opts]
   */
  constructor({ answerDelayMs = 1500, mediaDelayMs = 400, neverAnswer = false, ffmpegPath = 'ffmpeg', endAfterMs, source } = {}) {
    /** @type {ReplaySubject<string>} */
    this.onCallAnswered = new ReplaySubject(1);
    /** @type {ReplaySubject<void>} */
    this.onCallEnded = new ReplaySubject(1);
    /** @type {ReplaySubject<Error>} */
    this.onError = new ReplaySubject(1);
    /** @type {ReplaySubject<void>} */
    this.onCameraConnected = new ReplaySubject(1);
    /** @type {Subject<RtpPacket>} */
    this.onAudioRtp = new Subject();
    /** @type {Subject<RtpPacket>} */
    this.onVideoRtp = new Subject();
    this.ffmpegPath = ffmpegPath;
    this.source = source;
    this.ended = false;
    /** @type {import('node:child_process').ChildProcess | null} */
    this.generator = null;
    /** @type {dgram.Socket[]} */
    this.sockets = [];
    if (!neverAnswer) {
      setTimeout(() => {
        if (this.ended) return;
        this.onCallAnswered.next(ringLikeAnswer());
        setTimeout(() => this.startMedia().catch((e) => this.fail(e)), mediaDelayMs);
      }, answerDelayMs);
    }
    if (endAfterMs) setTimeout(() => this.stop(), endAfterMs);
  }

  async startMedia() {
    if (this.ended) return;
    const bind = () =>
      new Promise((resolve, reject) => {
        const s = dgram.createSocket('udp4');
        s.once('error', reject);
        s.bind(0, '127.0.0.1', () => resolve(s));
      });
    const video = /** @type {dgram.Socket} */ (await bind());
    const audio = /** @type {dgram.Socket} */ (await bind());
    this.sockets.push(video, audio);
    video.on('message', (m) => !this.ended && this.onVideoRtp.next(RtpPacket.deSerialize(m)));
    audio.on('message', (m) => !this.ended && this.onAudioRtp.next(RtpPacket.deSerialize(m)));
    const source = this.source || SOURCES[sourceIndex++ % SOURCES.length];
    this.generator = spawn(
      this.ffmpegPath,
      [
        '-hide_banner', '-loglevel', 'error', '-re',
        '-f', 'lavfi', '-i', source,
        '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000',
        '-map', '0:v', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
        '-profile:v', 'baseline', '-pix_fmt', 'yuv420p', '-g', '30', '-x264-params', 'repeat-headers=1',
        '-payload_type', '96', '-ssrc', '1111', '-f', 'rtp', `rtp://127.0.0.1:${video.address().port}?pkt_size=1200`,
        '-map', '1:a', '-c:a', 'libopus', '-b:a', '32k', '-ac', '2',
        '-payload_type', '111', '-ssrc', '2222', '-f', 'rtp', `rtp://127.0.0.1:${audio.address().port}?pkt_size=1200`,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    this.generator.stderr?.on('data', (d) => log.debug(`demo video: ${String(d).trim()}`));
    this.generator.on('exit', () => this.stop());
  }

  /** @param {unknown} e */
  fail(e) {
    this.onError.next(e instanceof Error ? e : new Error(String(e)));
    this.stop();
  }

  requestKeyFrame() {}
  activateCameraSpeaker() {}
  sendAudioPacket() {}

  stop() {
    if (this.ended) return;
    this.ended = true;
    this.generator?.kill('SIGKILL');
    for (const s of this.sockets) {
      try {
        s.close();
      } catch {
        // already closed
      }
    }
    this.onCallEnded.next();
  }
}

/**
 * Stands in for a RingCamera.
 */
export class DemoCamera {
  /**
   * @param {{ id?: number, name?: string, ffmpegPath?: string, connection?: ConstructorParameters<typeof FakeRingConnection>[0] }} [opts]
   */
  constructor({ id = 1, name = 'Front Door', ffmpegPath = 'ffmpeg', connection = {} } = {}) {
    this.id = id;
    this.name = name;
    this.model = 'Battery Doorbell (simulated)';
    this.batteryLevel = 87;
    this.isCharging = true;
    this.isOffline = false;
    this.data = { description: name, settings: { live_view_disabled: false } };
    this.onNewNotification = new Subject();
    this.onData = new BehaviorSubject(this.data);
    this.ffmpegPath = ffmpegPath;
    this.connectionOptions = connection;
    this.liveCalls = 0;
  }

  async startLiveCall() {
    this.liveCalls++;
    await sleep(150);
    const connection = new FakeRingConnection({ ffmpegPath: this.ffmpegPath, ...this.connectionOptions });
    return new StreamingSession(/** @type {any} */ (this), /** @type {any} */ (connection));
  }

  /**
   * Builds an alert shaped like Ring's push notification.
   * @param {'ding' | 'motion'} kind
   * @param {{ at?: number, dingId?: string }} [opts]
   */
  makeNotification(kind, { at = Date.now(), dingId } = {}) {
    return {
      version: '2.0.0',
      android_config: {
        category: kind === 'ding' ? DING_CATEGORY : MOTION_CATEGORY,
        body: kind === 'ding' ? `There's someone at your ${this.name}` : `There is motion at your ${this.name}`,
      },
      analytics: { triggered_at: at, sent_at: at, server_id: 'com.ring.pns', subcategory: kind },
      data: {
        device: { e2ee_enabled: false, id: this.id, kind: 'doorbell_portal', name: this.name },
        event: {
          ding: {
            id: dingId || `${at}${Math.floor(Math.random() * 1000)}`,
            created_at: new Date(at).toISOString(),
            subtype: kind === 'ding' ? 'ding' : 'human',
          },
        },
        location: { id: 'demo' },
      },
    };
  }

  /** @param {'ding' | 'motion'} kind */
  trigger(kind) {
    // Ring's alert usually reaches phones a second or two after the event.
    const n = this.makeNotification(kind, { at: Date.now() - 1200 });
    this.onNewNotification.next(n);
  }
}

/**
 * Same interface as RingConnection, with a simulated doorbell that has
 * visitors now and then.
 */
export class DemoConnection extends EventEmitter {
  /** @param {Config} config */
  constructor(config) {
    super();
    this.config = config;
    /** @type {import('./ring.js').RingState} */
    this.state = 'connecting';
    this.message = '';
    /** @type {DemoCamera[]} */
    this.cameras = [];
    this.camera = new DemoCamera({ ffmpegPath: config.ffmpegPath });
    /** @type {NodeJS.Timeout | undefined} */
    this.timer = undefined;
    this.pending2fa = false;
    this.lastOkAt = null;
  }

  /**
   * @param {import('./ring.js').RingState} state
   * @param {string} [message]
   */
  setState(state, message = '') {
    this.state = state;
    this.message = message;
    this.emit('state', this.statusInfo());
  }

  async start() {
    log.info('DEMO MODE: using a simulated doorbell, not Ring');
    if (this.config.demoLogin) {
      this.setState('needs-login', 'Sign in with your Ring account to start recording.');
      return;
    }
    this.connectNow();
  }

  connectNow() {
    this.cameras = [this.camera];
    this.lastOkAt = Date.now();
    this.setState('connected');
    this.emit('cameras', this.cameras);
    this.scheduleVisitors();
  }

  scheduleVisitors() {
    clearTimeout(this.timer);
    const next = (/** @type {number} */ ms) => {
      this.timer = setTimeout(() => {
        const r = Math.random();
        if (r < 0.55) this.camera.trigger('motion');
        else if (r < 0.8) this.camera.trigger('ding');
        else {
          this.camera.trigger('motion');
          setTimeout(() => this.camera.trigger('ding'), 9000);
        }
        next(60_000 + Math.random() * 120_000);
      }, ms);
    };
    next(4000);
  }

  /**
   * @param {string} email
   * @param {string} password
   */
  async login(email, password) {
    await sleep(600);
    if (!email || !password) throw new Error('Enter your Ring email and password.');
    this.pending2fa = true;
    return /** @type {const} */ ({ ok: false, needs2fa: true, prompt: 'Please enter the code sent to 07••• ••• 123 via sms' });
  }

  /** @param {string} code */
  async submit2fa(code) {
    await sleep(600);
    if (!this.pending2fa) throw new Error('That sign-in attempt has expired. Please start again.');
    if (!/^\d{6}$/.test(String(code).trim())) throw new Error("That code didn't work. Check it and try again.");
    this.pending2fa = false;
    this.connectNow();
    return /** @type {const} */ ({ ok: true });
  }

  async logout() {
    clearTimeout(this.timer);
    this.cameras = [];
    this.emit('cameras', []);
    this.setState('needs-login', 'Signed out. Sign in with your Ring account to start recording.');
  }

  statusInfo() {
    return {
      state: this.state,
      message: this.message,
      lastOkAt: this.lastOkAt,
      cameras: this.cameras.map(describeCamera),
    };
  }

  async stop() {
    clearTimeout(this.timer);
  }
}
