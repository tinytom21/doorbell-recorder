// @ts-check
/**
 * The history page's web server: files, video seeking, the API and its
 * protections.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { EventStore } from '../src/store.js';
import { SnapshotStore } from '../src/snapshots.js';
import { createWebServer, hostAllowed } from '../src/web.js';
import { localParts } from '../src/util.js';
import { tempConfig } from './helpers.js';

class FakeRing extends EventEmitter {
  constructor(state = 'connected') {
    super();
    this.state = state;
    /** @type {any[]} */
    this.calls = [];
  }
  statusInfo() {
    return { state: this.state, message: '', lastOkAt: null, cameras: [{ id: 1, name: 'Front Door', model: 'Test', battery: 90 }] };
  }
  /** @param {string} email @param {string} password */
  async login(email, password) {
    this.calls.push(['login', email, password]);
    return { ok: false, needs2fa: true, prompt: 'Enter the code' };
  }
  /** @param {string} code */
  async submit2fa(code) {
    this.calls.push(['code', code]);
    return { ok: true };
  }
  async logout() {
    this.calls.push(['logout']);
  }
}

/**
 * @param {number} port
 * @param {{ method?: string, path: string, headers?: Record<string, string>, body?: string }} o
 * @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, body: Buffer, json: () => any }>}
 */
function request(port, { method = 'GET', path: p, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode || 0, headers: res.headers, body: buf, json: () => JSON.parse(buf.toString('utf8')) });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const VIDEO = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));

async function setup({ ringState = 'connected', env = {} } = {}) {
  const { config } = await tempConfig(env);
  const store = new EventStore(config.recordingsDir);
  await store.init();
  const eventAt = Date.now() - 60_000;
  const { day, stamp } = localParts(eventAt);
  const id = `${stamp}-front-door`;
  await fsp.mkdir(path.join(store.root, day), { recursive: true });
  await fsp.writeFile(path.join(store.root, day, `${id}.mp4`), VIDEO);
  await fsp.writeFile(path.join(store.root, day, `${id}.jpg`), Buffer.from('jpeg'));
  /** @type {import('../src/store.js').EventMeta} */
  const meta = {
    id, day, cameraId: 1, cameraName: 'Front Door', kind: 'ding', eventAt,
    markers: [{ kind: 'ding', at: eventAt, receivedAt: eventAt + 900, dingId: '1', detection: null }],
    status: 'complete', requestedAt: eventAt + 1000, firstFrameAt: eventAt + 4000, endedAt: eventAt + 50_000,
    duration: 46, size: VIDEO.length + 4, video: `${id}.mp4`, thumb: `${id}.jpg`, width: 1280, height: 720,
    hasAudio: true, starred: false, error: null,
  };
  await store.save(meta);
  // A secret next to the recordings, which must never be reachable.
  await fsp.mkdir(config.dataDir, { recursive: true });
  await fsp.writeFile(path.join(config.dataDir, 'ring-token.json'), '{"refreshToken":"secret"}');

  const snapshots = new SnapshotStore(config.recordingsDir);
  await snapshots.init();
  const snap = await snapshots.add(1, eventAt - 30 * 60_000, Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(600)]));
  /** A stand-in snapshot taker. */
  const taker = {
    calls: 0,
    method: 'ring',
    lastAt: snap.at,
    lastError: null,
    isBusy: () => false,
    async take() {
      this.calls++;
      return snapshots.add(1, Date.now(), Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(600)]));
    },
  };

  const ring = new FakeRing(ringState);
  const web = createWebServer({
    config, store, ring, recorders: new Map(), snapshots, takers: new Map([[1, /** @type {any} */ (taker)]]),
  });
  const port = await web.listen(0);
  return { config, store, ring, web, port, meta, snapshots, snap, taker };
}

test('serves the page and its files with security headers, and nothing else', async (t) => {
  const { web, port } = await setup();
  t.after(() => web.close());
  const page = await request(port, { path: '/' });
  assert.equal(page.status, 200);
  assert.match(String(page.headers['content-type']), /text\/html/);
  assert.match(page.body.toString(), /<script type="module" src="app.js">/);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.match(String(page.headers['content-security-policy']), /script-src 'self'/);

  for (const asset of ['app.js', 'timeline.js', 'app.css', 'manifest.webmanifest', 'icon.svg', 'icon-192.png']) {
    assert.equal((await request(port, { path: `/${asset}` })).status, 200, asset);
  }
  for (const bad of ['/package.json', '/src/config.js', '/../package.json', '/%2e%2e/package.json', '/public/app.js', '/.env']) {
    assert.equal((await request(port, { path: bad })).status, 404, bad);
  }
});

test('videos are served with byte ranges so phones can seek', async (t) => {
  const { web, port, meta } = await setup();
  t.after(() => web.close());
  const url = `/clips/${meta.day}/${meta.video}`;

  const full = await request(port, { path: url });
  assert.equal(full.status, 200);
  assert.equal(full.headers['content-type'], 'video/mp4');
  assert.equal(full.headers['accept-ranges'], 'bytes');
  assert.deepEqual(full.body, VIDEO);

  const part = await request(port, { path: url, headers: { Range: 'bytes=100-199' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers['content-range'], `bytes 100-199/${VIDEO.length}`);
  assert.deepEqual(part.body, VIDEO.subarray(100, 200));

  const open = await request(port, { path: url, headers: { Range: 'bytes=990-' } });
  assert.equal(open.status, 206);
  assert.deepEqual(open.body, VIDEO.subarray(990));

  const tail = await request(port, { path: url, headers: { Range: 'bytes=-10' } });
  assert.equal(tail.status, 206);
  assert.deepEqual(tail.body, VIDEO.subarray(VIDEO.length - 10));

  const past = await request(port, { path: url, headers: { Range: 'bytes=5000-6000' } });
  assert.equal(past.status, 416);

  const head = await request(port, { method: 'HEAD', path: url });
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-length'], String(VIDEO.length));
  assert.equal(head.body.length, 0);

  const dl = await request(port, { path: `${url}?download=1` });
  assert.match(String(dl.headers['content-disposition']), /^attachment; filename="Front Door doorbell \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.mp4"/);
});

test('only files that belong to a saved event can be fetched', async (t) => {
  const { web, port, meta } = await setup();
  t.after(() => web.close());
  const attempts = [
    `/clips/${meta.day}/${meta.id}.json`,
    `/clips/${meta.day}/${meta.id}.part.ts`,
    `/clips/2001-01-01/${meta.video}`,
    `/clips/${meta.day}/20010101-000000-front-door.mp4`,
    `/clips/${meta.day}/..%2F..%2Fdata%2Fring-token.json`,
    `/clips/../data/ring-token.json`,
    `/clips/..%2Fdata/ring-token.json`,
    `/clips/${meta.day}/%2e%2e%2f${meta.video}`,
    `/clips/${meta.day}`,
    `/clips/`,
  ];
  for (const p of attempts) {
    const r = await request(port, { path: p });
    assert.equal(r.status, 404, p);
    assert.doesNotMatch(r.body.toString(), /secret/, p);
  }
});

test('the events API lists, pages and returns single events', async (t) => {
  const { web, port, store, meta } = await setup();
  t.after(() => web.close());
  const list = (await request(port, { path: '/api/events?limit=10' })).json();
  assert.equal(list.events.length, 1);
  const ev = list.events[0];
  assert.equal(ev.id, meta.id);
  assert.equal(ev.videoUrl, `clips/${meta.day}/${meta.video}`, 'relative, so it works inside Home Assistant');
  assert.equal(ev.startDelay, 4);
  assert.equal(ev.markers[0].offset, -4);
  assert.equal(list.more, false);
  assert.equal((await request(port, { path: `/api/events?before=${meta.eventAt}` })).json().events.length, 0);

  assert.equal((await request(port, { path: `/api/events/${meta.id}` })).json().id, meta.id);
  assert.equal((await request(port, { path: '/api/events/20010101-000000-nope' })).status, 404);
  assert.equal((await request(port, { path: '/api/events/..%2Fsecret' })).status, 404);

  // An event that is still being recorded has no video link yet.
  store.get(meta.id).status = 'recording';
  const rec = (await request(port, { path: `/api/events/${meta.id}` })).json();
  assert.equal(rec.videoUrl, null);
  store.get(meta.id).status = 'complete';

  const status = (await request(port, { path: '/api/status' })).json();
  assert.equal(status.ring.state, 'connected');
  assert.equal(status.storage.events, 1);
  assert.equal(status.ring.cameras[0].recording, false);
});

test('changes need JSON, and deleting needs the app’s own header (blocks other websites)', async (t) => {
  const { web, port, store, meta } = await setup();
  t.after(() => web.close());
  const star = `/api/events/${meta.id}/star`;

  // A form on another website can only send these content types.
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
    const r = await request(port, { method: 'POST', path: star, headers: { 'Content-Type': type }, body: '{"starred":true}' });
    assert.equal(r.status, 415, type);
  }
  assert.equal(store.get(meta.id)?.starred, false);

  const ok = await request(port, { method: 'POST', path: star, headers: { 'Content-Type': 'application/json' }, body: '{"starred":true}' });
  assert.equal(ok.status, 200);
  assert.equal(ok.json().starred, true);
  assert.equal(store.get(meta.id)?.starred, true);

  const bad = await request(port, { method: 'POST', path: star, headers: { 'Content-Type': 'application/json' }, body: '{nope' });
  assert.equal(bad.status, 400);

  assert.equal((await request(port, { method: 'DELETE', path: `/api/events/${meta.id}` })).status, 403);
  assert.ok(store.get(meta.id), 'not deleted without the header');

  store.get(meta.id).status = 'recording';
  const busy = await request(port, { method: 'DELETE', path: `/api/events/${meta.id}`, headers: { 'X-Requested-With': 'doorbell' } });
  assert.equal(busy.status, 409);
  store.get(meta.id).status = 'complete';

  const del = await request(port, { method: 'DELETE', path: `/api/events/${meta.id}`, headers: { 'X-Requested-With': 'doorbell' } });
  assert.equal(del.status, 200);
  assert.equal(store.get(meta.id), undefined);
  assert.equal(fs.existsSync(path.join(store.root, meta.day, `${meta.id}.mp4`)), false);
});

test('sign-in is only offered when not signed in', async (t) => {
  const signedIn = await setup();
  t.after(() => signedIn.web.close());
  const body = JSON.stringify({ email: 'a@example.com', password: 'pw' });
  const json = { 'Content-Type': 'application/json' };
  const r = await request(signedIn.port, { method: 'POST', path: '/api/login', headers: json, body });
  assert.equal(r.status, 409);
  assert.deepEqual(signedIn.ring.calls, []);

  const signedOut = await setup({ ringState: 'needs-login' });
  t.after(() => signedOut.web.close());
  const plain = await request(signedOut.port, { method: 'POST', path: '/api/login', headers: { 'Content-Type': 'text/plain' }, body });
  assert.equal(plain.status, 415);
  const ok = await request(signedOut.port, { method: 'POST', path: '/api/login', headers: json, body });
  assert.equal(ok.status, 200);
  assert.equal(ok.json().needs2fa, true);
  const code = await request(signedOut.port, { method: 'POST', path: '/api/login/code', headers: json, body: '{"code":"123456"}' });
  assert.equal(code.status, 200);
  assert.deepEqual(signedOut.ring.calls, [['login', 'a@example.com', 'pw'], ['code', '123456']]);

  assert.equal((await request(signedOut.port, { method: 'POST', path: '/api/demo/trigger', headers: json, body: '{}' })).status, 404, 'no demo trigger outside demo mode');
});

test('requests for an unknown host name are refused (DNS rebinding)', async (t) => {
  const { web, port } = await setup({ env: { ALLOWED_HOSTS: 'doorbell.example.co.uk, .mydomain.org' } });
  t.after(() => web.close());
  const allowed = [
    `127.0.0.1:${port}`, '192.168.1.20:8099', '[::1]:8099', 'homeassistant:8099', 'localhost',
    'homeassistant.local:8099', 'nas.lan', 'pi.home.arpa', 'homeassistant.tail1234.ts.net', 'doorbell.example.co.uk',
    'cam.mydomain.org',
  ];
  for (const host of allowed) {
    assert.equal((await request(port, { path: '/api/status', headers: { Host: host } })).status, 200, host);
  }
  for (const host of ['evil.example.com', 'evil.example.com:8099', '192.168.1.20.evil.com', 'local.evil.com', 'example.co.uk']) {
    const r = await request(port, { path: '/api/events', headers: { Host: host } });
    assert.equal(r.status, 403, host);
    assert.doesNotMatch(r.body.toString(), /front-door/, host);
  }
  // Home Assistant's sidebar proxy is always allowed, whatever name was used.
  assert.equal(hostAllowed('my-house.ui.nabu.casa', '172.30.32.2'), true);
  assert.equal(hostAllowed('my-house.ui.nabu.casa', '::ffff:172.30.32.2'), true);
  assert.equal(hostAllowed('my-house.ui.nabu.casa', '172.30.32.3'), false);
});

test('live updates: the page gets the status at once, then each change', async (t) => {
  const { web, port, store, meta } = await setup();
  t.after(() => web.close());
  const received = await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/stream' }, (res) => {
      assert.equal(res.headers['content-type'], 'text/event-stream');
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        if (buf.includes('event: status') && !buf.includes('event: event')) {
          store.save({ ...meta, starred: true });
        }
        if (buf.includes('event: event')) {
          req.destroy();
          resolve(buf);
        }
      });
    });
    req.on('error', (e) => (/** @type {any} */ (e).code === 'ECONNRESET' ? null : reject(e)));
    setTimeout(() => reject(new Error('no stream data')), 5000);
  });
  const status = /event: status\ndata: (.*)\n/.exec(String(received));
  assert.ok(status && JSON.parse(status[1]).ring.state === 'connected');
  const ev = /event: event\ndata: (.*)\n/.exec(String(received));
  assert.ok(ev && JSON.parse(ev[1]).starred === true);
});

test('with a PIN set, videos and the API need the PIN once per phone', async (t) => {
  const { web, port, meta, config, store, snap } = await setup({ env: { PAGE_PIN: '4321' } });
  t.after(() => web.close());
  const clip = `/clips/${meta.day}/${meta.video}`;
  const picture = `/snaps/${snap.day}/${snap.file}`;

  assert.equal((await request(port, { path: '/' })).status, 200, 'the page itself loads, so it can ask for the PIN');
  assert.equal((await request(port, { path: '/app.js' })).status, 200);
  assert.equal((await request(port, { path: '/api/health' })).status, 200, 'health check for the watchdog');
  for (const p of ['/api/status', '/api/events', clip, '/api/stream', '/api/timeline', picture]) {
    const r = await request(port, { path: p });
    assert.equal(r.status, 401, p);
    assert.equal(r.json().needPin, true, p);
  }
  const del = await request(port, { method: 'DELETE', path: `/api/events/${meta.id}`, headers: { 'X-Requested-With': 'doorbell' } });
  assert.equal(del.status, 401);
  assert.ok(store.get(meta.id));

  const json = { 'Content-Type': 'application/json' };
  const wrong = await request(port, { method: 'POST', path: '/api/pin', headers: json, body: '{"pin":"1111"}' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers['set-cookie'], undefined);
  assert.equal((await request(port, { method: 'POST', path: '/api/pin', headers: { 'Content-Type': 'text/plain' }, body: '{"pin":"4321"}' })).status, 415);

  const right = await request(port, { method: 'POST', path: '/api/pin', headers: json, body: '{"pin":" 4321 "}' });
  assert.equal(right.status, 200);
  const setCookie = String(right.headers['set-cookie']);
  assert.match(setCookie, /^doorbell_pin=[\w-]+; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax$/);
  assert.doesNotMatch(setCookie, /4321/, 'the cookie does not contain the PIN');
  const cookie = setCookie.split(';')[0];

  assert.equal((await request(port, { path: '/api/status', headers: { Cookie: cookie } })).status, 200);
  const video = await request(port, { path: clip, headers: { Cookie: `other=1; ${cookie}`, Range: 'bytes=0-9' } });
  assert.equal(video.status, 206);
  assert.equal((await request(port, { path: '/api/status', headers: { Cookie: 'doorbell_pin=forged' } })).status, 401);

  // Changing the PIN signs every phone out.
  await web.close();
  const web2 = createWebServer({ config: { ...config, pagePin: '999999' }, store, ring: new FakeRing(), recorders: new Map() });
  const port2 = await web2.listen(0);
  t.after(() => web2.close());
  assert.equal((await request(port2, { path: '/api/status', headers: { Cookie: cookie } })).status, 401);
});

test('too many wrong PINs are refused for a while', async (t) => {
  const { web, port } = await setup({ env: { PAGE_PIN: '24680' } });
  t.after(() => web.close());
  const json = { 'Content-Type': 'application/json' };
  const tries = [];
  for (let i = 0; i < 10; i++) tries.push(request(port, { method: 'POST', path: '/api/pin', headers: json, body: `{"pin":"${i}"}` }));
  for (const r of await Promise.all(tries)) assert.equal(r.status, 401);
  const locked = await request(port, { method: 'POST', path: '/api/pin', headers: json, body: '{"pin":"24680"}' });
  assert.equal(locked.status, 429, 'even the right PIN waits until the lock-out ends');
  assert.match(locked.json().error, /Wait 15 minutes/);
});

test('the timeline gets every event and snapshot in one go, and only real snapshot files are served', async (t) => {
  const { web, port, meta, snap, taker } = await setup();
  t.after(() => web.close());
  const tl = (await request(port, { path: '/api/timeline' })).json();
  assert.deepEqual(tl.events.map((/** @type {any} */ e) => e.id), [meta.id]);
  assert.deepEqual(tl.snapshots, [{ at: snap.at, cameraId: 1, url: `snaps/${snap.day}/${snap.file}` }]);
  assert.equal(tl.snapshotMinutes, 60);
  assert.equal((await request(port, { path: `/api/timeline?from=${meta.eventAt + 1}` })).json().events.length, 0);

  const img = await request(port, { path: `/${tl.snapshots[0].url}` });
  assert.equal(img.status, 200);
  assert.equal(img.headers['content-type'], 'image/jpeg');
  for (const bad of [
    `/snaps/${snap.day}/1-1.jpg`,
    `/snaps/2001-01-01/${snap.file}`,
    `/snaps/${snap.day}/..%2F..%2Fdata%2Fring-token.json`,
    `/snaps/../data/ring-token.json`,
    `/snaps/${snap.day}/.${snap.file}.tmp`,
  ]) {
    assert.equal((await request(port, { path: bad })).status, 404, bad);
  }

  const status = (await request(port, { path: '/api/status' })).json();
  assert.equal(status.storage.snapshots.count, 1);
  assert.equal(status.settings.snapshotMinutes, 60);
  assert.equal(status.ring.cameras[0].lastSnapshotAt, snap.at);

  // Taking one now needs the app's own header, like deleting.
  const json = { 'Content-Type': 'application/json' };
  assert.equal((await request(port, { method: 'POST', path: '/api/snapshot', headers: json, body: '{}' })).status, 403);
  const made = await request(port, { method: 'POST', path: '/api/snapshot', headers: { ...json, 'X-Requested-With': 'doorbell' }, body: '{}' });
  assert.equal(made.status, 200);
  assert.equal(taker.calls, 1);
  assert.match(made.json().url, /^snaps\/\d{4}-\d{2}-\d{2}\/\d+-1\.jpg$/);
});
