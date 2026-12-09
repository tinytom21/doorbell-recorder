// @ts-check
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { RingApi } from 'ring-client-api';
import { RingRestClient } from 'ring-client-api/rest-client';
import { log, errMsg } from './log.js';
import { installPushDecryptFix } from './push-decrypt-fix.js';

/** Name this recorder shows under Control Center > Authorized Client Devices in the Ring app. */
export const CONTROL_CENTER_NAME = 'Doorbell Recorder';

/** @typedef {import('./config.js').Config} Config */
/** @typedef {'needs-login' | 'connecting' | 'connected' | 'error'} RingState */

/** @param {string} s */
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

/** @param {string} msg */
const isAuthError = (msg) =>
  /refresh token is not valid|verify that your|invalid_grant|unauthori[sz]ed|\b401\b|2-factor|2fa/i.test(msg);

/** @param {string} msg */
function friendlyAuthError(msg) {
  if (/too many 2fa|too many requests/i.test(msg)) {
    return 'Ring has had too many sign-in codes requested. Wait 10 minutes and try again.';
  }
  if (/email and password are correct|invalid_grant|unauthori[sz]ed|\b401\b/i.test(msg)) {
    return "Ring didn't accept that email and password.";
  }
  return `Ring sign-in failed: ${msg}`;
}

/**
 * @template T
 * @param {() => T} fn
 * @param {T} fallback
 * @returns {T}
 */
function safe(fn, fallback) {
  try {
    const v = fn();
    return v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

/** @param {any} c  A RingCamera */
export function describeCamera(c) {
  return {
    id: c.id,
    name: c.name,
    model: safe(() => String(c.model), 'Ring camera'),
    battery: safe(() => c.batteryLevel, null),
    charging: safe(() => Boolean(c.isCharging), false),
    offline: safe(() => Boolean(c.isOffline), false),
    liveViewDisabled: safe(() => c.data.settings.live_view_disabled === true, false),
  };
}

/**
 * Keeps a signed-in connection to Ring and hands out the cameras.
 * Emits 'state' when the connection state changes and 'cameras' with the
 * current list of RingCamera objects (empty when disconnected).
 */
export class RingConnection extends EventEmitter {
  /** @param {Config} config */
  constructor(config) {
    super();
    this.config = config;
    this.tokenFile = path.join(config.dataDir, 'ring-token.json');
    /** @type {RingState} */
    this.state = 'connecting';
    this.message = '';
    /** @type {RingApi | null} */
    this.api = null;
    /** @type {import('rxjs').Subscription | null} */
    this.tokenSub = null;
    /** @type {any[]} */
    this.cameras = [];
    /** @type {{ client: RingRestClient, at: number } | null} */
    this.pendingLogin = null;
    /** @type {NodeJS.Timeout | undefined} */
    this.retryTimer = undefined;
    /** @type {NodeJS.Timeout | undefined} */
    this.healthTimer = undefined;
    this.retryDelayMs = 30_000;
    /** @type {number | null} */
    this.lastOkAt = null;
  }

  /**
   * @param {RingState} state
   * @param {string} [message]
   */
  setState(state, message = '') {
    const changed = state !== this.state || message !== this.message;
    this.state = state;
    this.message = message;
    if (changed) this.emit('state', this.statusInfo());
  }

  /** The newest sign-in token: the saved one, unless a different one has been pasted into the settings. */
  readToken() {
    /** @type {any} */
    let saved = null;
    try {
      saved = JSON.parse(fs.readFileSync(this.tokenFile, 'utf8'));
    } catch {
      // nothing saved yet
    }
    const fromSettings = this.config.ringRefreshToken;
    if (fromSettings && (!saved?.refreshToken || saved.settingsTokenHash !== hash(fromSettings))) {
      return fromSettings;
    }
    return saved?.refreshToken || null;
  }

  /** @param {string} token */
  async saveToken(token) {
    await fsp.mkdir(this.config.dataDir, { recursive: true });
    const data = {
      refreshToken: token,
      settingsTokenHash: this.config.ringRefreshToken ? hash(this.config.ringRefreshToken) : null,
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${this.tokenFile}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
    await fsp.rename(tmp, this.tokenFile);
    log.debug('Saved updated Ring sign-in token');
  }

  async start() {
    const token = this.readToken();
    if (!token) {
      this.setState('needs-login', 'Sign in with your Ring account to start recording.');
      return;
    }
    await this.connect(token);
  }

  /** @param {string} token */
  async connect(token) {
    clearTimeout(this.retryTimer);
    this.setState('connecting', 'Connecting to Ring…');
    installPushDecryptFix();
    const api = new RingApi({
      refreshToken: token,
      controlCenterDisplayName: CONTROL_CENTER_NAME,
      ffmpegPath: this.config.ffmpegPath,
      cameraStatusPollingSeconds: 300,
      avoidSnapshotBatteryDrain: true,
      debug: this.config.debug,
    });
    const tokenSub = api.onRefreshTokenUpdated.subscribe(({ newRefreshToken }) => {
      this.saveToken(newRefreshToken).catch((e) => log.error(`Could not save Ring sign-in token: ${errMsg(e)}`));
    });
    try {
      const all = await api.getCameras();
      log.info(`Ring: found ${all.length} camera(s): ${all.map((c) => `${c.name} (${c.model})`).join(', ') || 'none'}`);
      const wanted = this.config.cameras.map((s) => s.toLowerCase());
      const cameras = wanted.length ? all.filter((c) => wanted.includes(String(c.name).toLowerCase())) : all;
      if (!cameras.length) {
        tokenSub.unsubscribe();
        api.disconnect();
        this.setState(
          'error',
          all.length
            ? `None of your cameras match the "cameras" setting (${this.config.cameras.join(', ')}).`
            : 'No Ring doorbells or cameras were found on this Ring account.',
        );
        return;
      }
      this.api = api;
      this.tokenSub = tokenSub;
      this.cameras = cameras;
      this.lastOkAt = Date.now();
      this.retryDelayMs = 30_000;
      this.setState('connected');
      for (const c of cameras) log.info(`Recording ${c.name} (${describeCamera(c).model})`);
      this.emit('cameras', cameras);
      this.startHealthCheck();
    } catch (e) {
      tokenSub.unsubscribe();
      api.disconnect();
      const msg = errMsg(e);
      if (isAuthError(msg)) {
        log.warn(`Ring sign-in was not accepted: ${msg}`);
        this.setState('needs-login', 'Your Ring sign-in has expired or was removed. Please sign in again.');
        // Try the same token again later, in case Ring was only having a bad moment.
        this.scheduleRetry(token, 15 * 60_000);
      } else {
        log.warn(`Could not connect to Ring: ${msg}. Retrying in ${Math.round(this.retryDelayMs / 1000)}s`);
        this.setState('error', "Can't reach Ring right now. Retrying automatically.");
        this.scheduleRetry(token, this.retryDelayMs);
        this.retryDelayMs = Math.min(this.retryDelayMs * 2, 10 * 60_000);
      }
    }
  }

  /**
   * @param {string} token
   * @param {number} delayMs
   */
  scheduleRetry(token, delayMs) {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      if (this.state === 'connected') return;
      const latest = this.readToken() || token;
      this.connect(latest).catch((e) => log.error(`Ring reconnect failed: ${errMsg(e)}`));
    }, delayMs);
  }

  startHealthCheck() {
    clearInterval(this.healthTimer);
    this.healthTimer = setInterval(async () => {
      const api = this.api;
      if (!api) return;
      try {
        await api.getProfile();
        this.lastOkAt = Date.now();
        if (this.state === 'error') this.setState('connected');
      } catch (e) {
        const msg = errMsg(e);
        if (isAuthError(msg)) {
          log.warn(`Ring sign-in stopped working: ${msg}`);
          this.setState('needs-login', 'Your Ring sign-in has expired or was removed. Please sign in again.');
        } else {
          log.warn(`Ring health check failed: ${msg}`);
          this.setState('error', "Can't reach Ring right now. Retrying automatically.");
        }
      }
    }, 10 * 60_000);
  }

  async disconnectApi() {
    clearInterval(this.healthTimer);
    clearTimeout(this.retryTimer);
    this.tokenSub?.unsubscribe();
    this.tokenSub = null;
    if (this.api) {
      try {
        this.api.disconnect();
      } catch {
        // ignore
      }
    }
    this.api = null;
    if (this.cameras.length) {
      this.cameras = [];
      this.emit('cameras', []);
    }
  }

  /**
   * First step of signing in from the web page.
   * @param {string} email
   * @param {string} password
   * @returns {Promise<{ ok: true } | { ok: false, needs2fa: true, prompt: string }>}
   */
  async login(email, password) {
    email = String(email || '').trim();
    if (!email || !password) throw new Error('Enter your Ring email and password.');
    const client = new RingRestClient({ email, password: String(password), controlCenterDisplayName: CONTROL_CENTER_NAME });
    try {
      const auth = await client.getAuth();
      await this.finishLogin(auth.refresh_token);
      return { ok: true };
    } catch (e) {
      if (client.promptFor2fa) {
        this.pendingLogin = { client, at: Date.now() };
        return { ok: false, needs2fa: true, prompt: client.promptFor2fa };
      }
      throw new Error(friendlyAuthError(errMsg(e)));
    }
  }

  /**
   * Second step: the verification code Ring sent by text, email or authenticator app.
   * @param {string} code
   * @returns {Promise<{ ok: true }>}
   */
  async submit2fa(code) {
    const pending = this.pendingLogin;
    if (!pending || Date.now() - pending.at > 10 * 60_000) {
      this.pendingLogin = null;
      throw new Error('That sign-in attempt has expired. Please start again.');
    }
    const clean = String(code || '').replace(/\s+/g, '');
    if (!/^\d{4,8}$/.test(clean)) throw new Error('Enter the code Ring sent you (digits only).');
    try {
      const auth = await pending.client.getAuth(clean);
      this.pendingLogin = null;
      await this.finishLogin(auth.refresh_token);
      return { ok: true };
    } catch (e) {
      const msg = errMsg(e);
      if (/verification code|invalid 2fa/i.test(msg)) throw new Error("That code didn't work. Check it and try again.");
      throw new Error(friendlyAuthError(msg));
    }
  }

  /** @param {string} token */
  async finishLogin(token) {
    log.info('Signed in to Ring');
    await this.saveToken(token);
    await this.disconnectApi();
    await this.connect(token);
  }

  async logout() {
    this.pendingLogin = null;
    await this.disconnectApi();
    await fsp.rm(this.tokenFile, { force: true });
    this.setState('needs-login', 'Signed out. Sign in with your Ring account to start recording.');
    log.info('Signed out of Ring');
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
    await this.disconnectApi();
  }
}
