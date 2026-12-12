// @ts-check
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { log, errMsg } from './log.js';
import { DAY_RE, ID_RE } from './store.js';
import { SNAP_FILE_RE } from './snapshots.js';
import { sleep } from './util.js';

/** @typedef {import('./store.js').EventStore} EventStore */
/** @typedef {import('./store.js').EventMeta} EventMeta */
/** @typedef {import('./config.js').Config} Config */
/** @typedef {import('./recorder.js').CameraRecorder} CameraRecorder */
/** @typedef {import('./snapshots.js').SnapshotStore} SnapshotStore */
/** @typedef {import('./snapshots.js').SnapshotTaker} SnapshotTaker */
/** @typedef {import('./snapshots.js').Snapshot} Snapshot */

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const VERSION = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, '..', 'package.json'), 'utf8')).version;

/** @type {Record<string, string>} */
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
  '.mp4': 'video/mp4',
  '.ts': 'video/mp2t',
  '.jpg': 'image/jpeg',
};
const ASSETS = new Set(['index.html', 'app.js', 'timeline.js', 'app.css', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png']);
const CLIP_FILE_RE = /^(\d{8}-\d{6}-[a-z0-9-]{1,40})\.(mp4|ts|jpg)$/;

/** Home Assistant's ingress proxy (the sidebar panel) always connects from here. */
const INGRESS_PROXY = '172.30.32.2';
/** Names that only exist inside a home network or tailnet: no outside website can use them. */
const PRIVATE_SUFFIXES = ['.local', '.lan', '.home', '.home.arpa', '.internal', '.localdomain', '.ts.net'];

/** @param {string | undefined} remoteAddress */
const isIngress = (remoteAddress) => String(remoteAddress || '').replace(/^::ffff:/, '') === INGRESS_PROXY;

/**
 * Blocks DNS rebinding, where a website points its own name at this recorder's
 * address so that a browser at home will let it read the videos. Every normal
 * way of opening the page passes: Home Assistant's sidebar, an IP address,
 * a one-word name (homeassistant, localhost), a .local name or Tailscale.
 * @param {string | undefined} hostHeader
 * @param {string | undefined} remoteAddress
 * @param {string[]} [extra]  Extra names from ALLOWED_HOSTS; a leading dot allows subdomains.
 */
export function hostAllowed(hostHeader, remoteAddress, extra = []) {
  if (isIngress(remoteAddress)) return true;
  let host = String(hostHeader || '').trim().toLowerCase();
  if (!host) return true; // browsers always send Host
  if (host.startsWith('[')) host = host.slice(1, host.indexOf(']') > 0 ? host.indexOf(']') : undefined);
  else host = host.replace(/:\d*$/, '');
  host = host.replace(/\.$/, '');
  if (net.isIP(host)) return true;
  if (!host.includes('.')) return true;
  if (PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  return extra.some((h) => host === h.replace(/^\./, '') || (h.startsWith('.') && host.endsWith(h)));
}

/**
 * @param {string | undefined} header
 * @returns {Record<string, string>}
 */
function parseCookies(header) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/**
 * @param {string} a
 * @param {string} b
 */
function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * A random key kept with the app's private data, used to make the "PIN was
 * entered" cookie. Changing the PIN makes old cookies stop working.
 * @param {string} dataDir
 */
function loadPageKey(dataDir) {
  const file = path.join(dataDir, 'page-key');
  try {
    const key = fs.readFileSync(file);
    if (key.length >= 32) return key;
  } catch {
    // first run
  }
  const key = crypto.randomBytes(32);
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, key, { mode: 0o600 });
  } catch (e) {
    log.warn(`Couldn't save the page key (${errMsg(e)}); phones will need the PIN again after a restart.`);
  }
  return key;
}

const PIN_COOKIE = 'doorbell_pin';
const PIN_WINDOW_MS = 15 * 60_000;
const PIN_TRIES_PER_DEVICE = 10;
const PIN_TRIES_TOTAL = 50;

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; " +
    "script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'",
};

/**
 * @param {EventMeta} m
 */
export function publicEvent(m) {
  const base = m.firstFrameAt;
  return {
    id: m.id,
    cameraId: m.cameraId,
    cameraName: m.cameraName,
    kind: m.kind,
    eventAt: m.eventAt,
    status: m.status,
    duration: m.duration,
    size: m.size,
    starred: m.starred,
    error: m.error,
    width: m.width,
    height: m.height,
    hasAudio: m.hasAudio,
    videoUrl: m.video && m.status === 'complete' ? `clips/${m.day}/${m.video}` : null,
    thumbUrl: m.thumb && m.status === 'complete' ? `clips/${m.day}/${m.thumb}` : null,
    /** Seconds between the event and the first video (the bit Ring's own recording would have that we can't). */
    startDelay: base ? Math.max(0, Math.round((base - m.eventAt) / 100) / 10) : null,
    markers: m.markers.map((k) => ({
      kind: k.kind,
      at: k.at,
      offset: base ? Math.round((k.at - base) / 100) / 10 : null,
    })),
  };
}

/** @param {Snapshot} s */
export const publicSnapshot = (s) => ({ at: s.at, cameraId: s.cameraId, url: `snaps/${s.day}/${s.file}` });

/**
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

/**
 * Reads a small JSON body. Requests must be sent as application/json, which a
 * web page on another site can't do without asking first (blocks CSRF).
 * @param {http.IncomingMessage} req
 * @returns {Promise<any>}
 */
function readJson(req) {
  return new Promise((resolve, reject) => {
    const type = String(req.headers['content-type'] || '');
    if (!type.toLowerCase().startsWith('application/json')) {
      reject(Object.assign(new Error('Expected JSON'), { status: 415 }));
      return;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 16_384) {
        reject(Object.assign(new Error('Request too large'), { status: 413 }));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Serves a file, with byte ranges so videos can seek on phones.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} file
 * @param {Record<string, string>} [extraHeaders]
 */
async function serveFile(req, res, file, extraHeaders = {}) {
  let stat;
  try {
    stat = await fsp.stat(file);
    if (!stat.isFile()) throw new Error('not a file');
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  const type = TYPES[path.extname(file)] || 'application/octet-stream';
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', ...extraHeaders };
  const size = stat.size;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
  let start = 0;
  let end = size - 1;
  let status = 200;
  if (req.headers.range) {
    if (!range || (range[1] === '' && range[2] === '')) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    if (range[1] === '') {
      start = Math.max(0, size - Number(range[2]));
    } else {
      start = Number(range[1]);
      if (range[2] !== '') end = Math.min(Number(range[2]), size - 1);
    }
    if (start > end || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = String(end - start + 1);
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || size === 0) {
    res.end();
    return;
  }
  const stream = fs.createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

/**
 * @param {string} name
 */
const asciiName = (name) => name.replace(/[^\x20-\x7e]/g, '').replace(/["\\]/g, '');

/**
 * @param {EventMeta} m
 */
function downloadName(m) {
  const d = new Date(m.eventAt);
  const p = (/** @type {number} */ n) => String(n).padStart(2, '0');
  const when = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}`;
  return `${m.cameraName} ${m.kind === 'ding' ? 'doorbell' : 'motion'} ${when}.mp4`;
}

/**
 * @param {{
 *   config: Config,
 *   store: EventStore,
 *   ring: { state: string, statusInfo: () => any, login: (e: string, p: string) => Promise<any>, submit2fa: (c: string) => Promise<any>, logout: () => Promise<void>, on: (ev: string, fn: (...a: any[]) => void) => any },
 *   recorders: Map<number, CameraRecorder>,
 *   snapshots?: SnapshotStore | null,
 *   takers?: Map<number, SnapshotTaker>,
 *   demoCamera?: { trigger: (kind: 'ding' | 'motion') => void } | null,
 * }} deps
 */
export function createWebServer({ config, store, ring, recorders, snapshots = null, takers = new Map(), demoCamera = null }) {
  /** @type {Set<http.ServerResponse>} */
  const streams = new Set();

  // Optional PIN for the phone page. Home Assistant's sidebar skips it: HA has already signed the user in.
  const pageKey = config.pagePin ? loadPageKey(config.dataDir) : null;
  /** @param {string} pin */
  const pinToken = (pin) => crypto.createHmac('sha256', /** @type {Buffer} */ (pageKey)).update(`pin:${pin}`).digest('base64url');
  const goodToken = config.pagePin ? pinToken(config.pagePin) : '';
  /** @type {Map<string, { fails: number, since: number }>} */
  const pinFails = new Map();
  let allFails = { fails: 0, since: Date.now() };

  /** @param {http.IncomingMessage} req */
  const pinOk = (req) =>
    !config.pagePin || isIngress(req.socket.remoteAddress) || safeEqual(parseCookies(req.headers.cookie)[PIN_COOKIE] || '', goodToken);

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async function checkPin(req, res) {
    const body = await readJson(req);
    if (!config.pagePin) return sendJson(res, 200, { ok: true });
    const who = String(req.socket.remoteAddress || '');
    const now = Date.now();
    let mine = pinFails.get(who);
    if (mine && now - mine.since > PIN_WINDOW_MS) {
      pinFails.delete(who);
      mine = undefined;
    }
    if (now - allFails.since > PIN_WINDOW_MS) allFails = { fails: 0, since: now };
    if ((mine && mine.fails >= PIN_TRIES_PER_DEVICE) || allFails.fails >= PIN_TRIES_TOTAL) {
      return sendJson(res, 429, { error: 'Too many wrong tries. Wait 15 minutes, then try again.' });
    }
    const attempt = String(body.pin ?? '').trim();
    if (attempt && safeEqual(pinToken(attempt), goodToken)) {
      pinFails.delete(who);
      res.setHeader('Set-Cookie', `${PIN_COOKIE}=${goodToken}; Path=/; Max-Age=315360000; HttpOnly; SameSite=Lax`);
      return sendJson(res, 200, { ok: true });
    }
    const entry = mine || { fails: 0, since: now };
    entry.fails++;
    pinFails.set(who, entry);
    allFails.fails++;
    log.warn(`Wrong PIN entered on the history page (from ${who})`);
    await sleep(600);
    return sendJson(res, 401, { error: 'That PIN isn’t right. Try again.', needPin: true });
  }

  async function status() {
    const info = ring.statusInfo();
    const usage = store.usage();
    const free = await store.freeBytes();
    return {
      version: VERSION,
      demo: config.demo,
      ring: {
        ...info,
        cameras: info.cameras.map((/** @type {any} */ c) => {
          const rec = recorders.get(c.id);
          const taker = takers.get(c.id);
          return {
            ...c,
            recording: rec?.isRecording ?? false,
            warning: rec?.warning ?? null,
            lastEventAt: rec?.lastEventAt ?? null,
            lastSnapshotAt: taker?.lastAt ?? null,
            snapshotMethod: taker ? taker.method : null,
            snapshotError: taker?.lastError ?? null,
          };
        }),
      },
      storage: {
        events: usage.events,
        kept: usage.kept,
        bytes: usage.bytes,
        maxBytes: config.maxStorageBytes,
        freeBytes: Number.isFinite(free) ? free : null,
        retentionDays: config.retentionDays,
        snapshots: snapshots ? snapshots.usage() : { count: 0, bytes: 0 },
      },
      settings: {
        recordMotion: config.recordMotion,
        motionClipSeconds: config.motionClipSeconds,
        dingClipSeconds: config.dingClipSeconds,
        maxClipSeconds: config.maxClipSeconds,
        recordAudio: config.recordAudio,
        snapshotMinutes: config.snapshotMinutes,
        sharpSnapshots: config.sharpSnapshots,
      },
    };
  }

  /**
   * @param {string} event
   * @param {unknown} data
   */
  function broadcast(event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of streams) res.write(msg);
  }

  let statusTimer = /** @type {NodeJS.Timeout | undefined} */ (undefined);
  const broadcastStatusSoon = () => {
    if (statusTimer || !streams.size) return;
    statusTimer = setTimeout(async () => {
      statusTimer = undefined;
      broadcast('status', await status().catch(() => null));
    }, 300);
  };

  store.on('change', (/** @type {EventMeta} */ m) => {
    broadcast('event', publicEvent(m));
    broadcastStatusSoon();
  });
  store.on('remove', (/** @type {EventMeta} */ m) => {
    broadcast('removed', { id: m.id });
    broadcastStatusSoon();
  });
  snapshots?.on('add', (/** @type {Snapshot} */ s) => {
    broadcast('snapshot', publicSnapshot(s));
    broadcastStatusSoon();
  });
  ring.on('state', broadcastStatusSoon);
  ring.on('cameras', broadcastStatusSoon);
  setInterval(() => {
    for (const res of streams) res.write(': ping\n\n');
  }, 20_000).unref();

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://local');
    const p = url.pathname.replace(/\/{2,}/g, '/');
    const method = req.method || 'GET';
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);

    if (!hostAllowed(req.headers.host, req.socket.remoteAddress, config.allowedHosts)) {
      log.warn(`Refused a request for host "${String(req.headers.host).slice(0, 80)}" (add it to ALLOWED_HOSTS if it's yours)`);
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(
        'Doorbell Recorder: this address is not allowed. Open it by IP address, a .local name or Home Assistant, ' +
          'or add this name to the ALLOWED_HOSTS setting.',
      );
      return;
    }

    if (p === '/' || p === '/index.html') {
      return serveFile(req, res, path.join(PUBLIC_DIR, 'index.html'), { 'Cache-Control': 'no-cache' });
    }
    if (method === 'GET' || method === 'HEAD') {
      const asset = p.slice(1);
      if (ASSETS.has(asset)) return serveFile(req, res, path.join(PUBLIC_DIR, asset), { 'Cache-Control': 'no-cache' });
    }

    if (p === '/api/health') return sendJson(res, 200, { ok: true });
    if (p === '/api/pin' && method === 'POST') return checkPin(req, res);
    if (!pinOk(req)) return sendJson(res, 401, { error: 'Enter the PIN to see the videos.', needPin: true });

    if (p.startsWith('/clips/') && (method === 'GET' || method === 'HEAD')) {
      const [, , day, file] = p.split('/');
      const match = CLIP_FILE_RE.exec(file || '');
      if (!DAY_RE.test(day || '') || !match) return sendJson(res, 404, { error: 'Not found' });
      const meta = store.get(match[1]);
      if (!meta || meta.day !== day) return sendJson(res, 404, { error: 'Not found' });
      /** @type {Record<string, string>} */
      const headers = { 'Cache-Control': 'private, max-age=86400' };
      if (url.searchParams.get('download') === '1' && match[2] !== 'jpg') {
        const name = downloadName(meta).replace(/\.mp4$/, `.${match[2]}`);
        headers['Content-Disposition'] = `attachment; filename="${asciiName(name)}"; filename*=UTF-8''${encodeURIComponent(name)}`;
      }
      return serveFile(req, res, store.pathFor(meta, file), headers);
    }

    if (p.startsWith('/snaps/') && (method === 'GET' || method === 'HEAD')) {
      const [, , day, file] = p.split('/');
      if (!snapshots || !DAY_RE.test(day || '') || !SNAP_FILE_RE.test(file || '')) return sendJson(res, 404, { error: 'Not found' });
      const snap = snapshots.find(day, file);
      if (!snap) return sendJson(res, 404, { error: 'Not found' });
      return serveFile(req, res, snapshots.pathFor(snap), { 'Cache-Control': 'private, max-age=2592000, immutable' });
    }

    if (p === '/api/status' && method === 'GET') return sendJson(res, 200, await status());

    if (p === '/api/timeline' && method === 'GET') {
      // Everything for the timeline in one go: a month is about 700 snapshots and a few hundred events.
      const now = Date.now();
      const fromParam = Number(url.searchParams.get('from'));
      const toParam = Number(url.searchParams.get('to'));
      const from = fromParam > 0 ? fromParam : now - (config.retentionDays + 1) * 86_400_000;
      const to = toParam > 0 ? toParam : Number.POSITIVE_INFINITY;
      const events = store
        .list({ limit: Number.MAX_SAFE_INTEGER })
        .events.filter((e) => e.eventAt >= from && e.eventAt <= to)
        .reverse()
        .map(publicEvent);
      const snaps = snapshots ? snapshots.list({ from, to }).map(publicSnapshot) : [];
      return sendJson(res, 200, { now, from, events, snapshots: snaps, snapshotMinutes: config.snapshotMinutes });
    }

    if (p === '/api/snapshot' && method === 'POST') {
      await readJson(req);
      if (String(req.headers['x-requested-with'] || '') !== 'doorbell') return sendJson(res, 403, { error: 'Forbidden' });
      const taker = [...takers.values()][0];
      if (!taker) return sendJson(res, 409, { error: 'No camera is connected.' });
      if (taker.isBusy()) return sendJson(res, 409, { error: 'A video is being recorded. Try again in a minute.' });
      const snap = await taker.take();
      if (!snap) return sendJson(res, 502, { error: `No snapshot: ${taker.lastError || 'the camera didn’t send a picture'}` });
      return sendJson(res, 200, publicSnapshot(snap));
    }

    if (p === '/api/events' && method === 'GET') {
      const before = Number(url.searchParams.get('before'));
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 40));
      const kind = url.searchParams.get('kind') || 'all';
      const { events, more } = store.list({ before: before > 0 ? before : undefined, kind, limit });
      return sendJson(res, 200, { events: events.map(publicEvent), more });
    }

    const eventMatch = /^\/api\/events\/([^/]+)(\/star)?$/.exec(p);
    if (eventMatch) {
      const id = eventMatch[1];
      if (!ID_RE.test(id)) return sendJson(res, 404, { error: 'Not found' });
      if (!eventMatch[2] && method === 'GET') {
        const m = store.get(id);
        return m ? sendJson(res, 200, publicEvent(m)) : sendJson(res, 404, { error: 'Not found' });
      }
      if (eventMatch[2] && method === 'POST') {
        const body = await readJson(req);
        const m = await store.setStarred(id, Boolean(body.starred));
        return m ? sendJson(res, 200, publicEvent(m)) : sendJson(res, 404, { error: 'Not found' });
      }
      if (!eventMatch[2] && method === 'DELETE') {
        if (String(req.headers['x-requested-with'] || '') !== 'doorbell') return sendJson(res, 403, { error: 'Forbidden' });
        const ok = await store.remove(id);
        return ok ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: 'Not found' });
      }
    }

    if (p === '/api/stream' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`retry: 5000\nevent: status\ndata: ${JSON.stringify(await status())}\n\n`);
      streams.add(res);
      req.on('close', () => streams.delete(res));
      return;
    }

    if (p === '/api/login' && method === 'POST') {
      if (ring.state === 'connected') return sendJson(res, 409, { error: 'Already signed in. Sign out first.' });
      const body = await readJson(req);
      return sendJson(res, 200, await ring.login(String(body.email || ''), String(body.password || '')));
    }
    if (p === '/api/login/code' && method === 'POST') {
      const body = await readJson(req);
      return sendJson(res, 200, await ring.submit2fa(String(body.code || '')));
    }
    if (p === '/api/logout' && method === 'POST') {
      await readJson(req);
      await ring.logout();
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/demo/trigger' && method === 'POST' && demoCamera) {
      const body = await readJson(req);
      demoCamera.trigger(body.kind === 'motion' ? 'motion' : 'ding');
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: 'Not found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      const statusCode = /** @type {any} */ (e)?.status || 400;
      if (statusCode >= 500) log.error(`Web request failed: ${errMsg(e)}`);
      if (!res.headersSent) sendJson(res, statusCode, { error: errMsg(e) });
      else res.destroy();
    });
  });
  server.keepAliveTimeout = 65_000;

  return {
    server,
    /** @param {number} port */
    listen(port) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, () => {
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : port);
        });
      });
    },
    close() {
      for (const res of streams) res.end();
      streams.clear();
      return new Promise((resolve) => server.close(() => resolve(undefined)));
    },
  };
}
