// @ts-check
/**
 * Snapshots for the timeline: storing them, taking them (Ring's way, or from
 * live view when Ring won't), and the timeline's time-to-position maths.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Subject } from 'rxjs';
import { SnapshotStore, SnapshotTaker, isJpeg } from '../src/snapshots.js';
import { DemoCamera } from '../src/demo.js';
import { probe } from '../src/media.js';
import { buildScale, eventSpans } from '../public/timeline.js';
import { tempConfig } from './helpers.js';

const HOUR = 3_600_000;
/** A tiny but real-looking JPEG (just the markers that are checked). */
const fakeJpeg = (n = 2000) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n)]);

test('snapshots are saved by day, listed in time order, and load again after a restart', async () => {
  const { config } = await tempConfig();
  const snaps = new SnapshotStore(config.recordingsDir);
  await snaps.init();
  const t = new Date(2026, 11, 10, 14, 0, 0).getTime();
  await snaps.add(1, t + HOUR, fakeJpeg());
  await snaps.add(1, t, fakeJpeg());
  await snaps.add(1, t, fakeJpeg()); // same moment: kept, with its own name
  assert.deepEqual(snaps.list().map((s) => s.at), [t, t + 1, t + HOUR]);
  assert.equal(snaps.items[0].day, '2026-12-10');
  assert.ok(fs.existsSync(snaps.pathFor(snaps.items[0])));
  assert.equal(snaps.list({ from: t + 10, to: t + 2 * HOUR }).length, 1);

  const again = new SnapshotStore(config.recordingsDir);
  await again.init();
  assert.deepEqual(again.list().map((s) => s.at), [t, t + 1, t + HOUR]);
  assert.equal(again.usage().bytes, 3 * fakeJpeg().length);
});

test('clean-up deletes snapshots past the keep period, and the oldest when over their space', async () => {
  const { config } = await tempConfig();
  const snaps = new SnapshotStore(config.recordingsDir);
  await snaps.init();
  const now = Date.now();
  const old = await snaps.add(1, now - 40 * 86_400_000, fakeJpeg());
  for (let i = 5; i >= 1; i--) await snaps.add(1, now - i * HOUR, fakeJpeg(1000));
  await snaps.cleanup({ retentionDays: 30, maxBytes: Infinity });
  assert.equal(snaps.items.length, 5);
  assert.ok(!fs.existsSync(snaps.pathFor(old)));
  assert.ok(!fs.existsSync(path.dirname(snaps.pathFor(old))), 'the emptied day folder goes too');
  await snaps.cleanup({ retentionDays: 30, maxBytes: 3 * fakeJpeg(1000).length });
  assert.deepEqual(snaps.list().map((s) => s.at), [now - 3 * HOUR, now - 2 * HOUR, now - HOUR]);
});

test('snapshots fall on the hour, local time', () => {
  const taker = new SnapshotTaker({
    camera: /** @type {any} */ ({ id: 1, name: 'Front Door' }),
    snapshots: /** @type {any} */ ({}),
    config: /** @type {any} */ ({ snapshotMinutes: 60 }),
  });
  const due = taker.nextDue(new Date(2026, 11, 10, 14, 37, 12).getTime());
  assert.equal(due, new Date(2026, 11, 10, 15, 0, 0).getTime());
  /** @type {any} */ (taker.config).snapshotMinutes = 15;
  assert.equal(taker.nextDue(new Date(2026, 11, 10, 14, 37).getTime()), new Date(2026, 11, 10, 14, 45).getTime());
});

test("Ring's own snapshot is used when it gives a fresh one", async () => {
  const { config } = await tempConfig();
  const snaps = new SnapshotStore(config.recordingsDir);
  await snaps.init();
  const camera = new DemoCamera({ ffmpegPath: config.ffmpegPath });
  let liveCalls = 0;
  camera.startLiveCall = async () => {
    liveCalls++;
    throw new Error('should not be needed');
  };
  const taker = new SnapshotTaker({ camera, snapshots: snaps, config });
  const snap = await taker.take();
  assert.ok(snap);
  assert.equal(taker.method, 'ring');
  assert.equal(liveCalls, 0);
  assert.ok(isJpeg(fs.readFileSync(snaps.pathFor(snap))));
  assert.ok(Math.abs(snap.at - Date.now()) < 10_000);
});

test("when Ring won't give a fresh snapshot, one is taken from a few seconds of live view, and that's remembered", async () => {
  const { config } = await tempConfig();
  const snaps = new SnapshotStore(config.recordingsDir);
  await snaps.init();
  const camera = new DemoCamera({ ffmpegPath: config.ffmpegPath, connection: { answerDelayMs: 300, mediaDelayMs: 100 } });
  let ringAsks = 0;
  // Ring hands back its last picture, from hours ago (as it may without a subscription).
  camera.getNextSnapshot = async () => {
    ringAsks++;
    return Object.assign(fakeJpeg(), { timeMillis: Date.now() - 3 * HOUR });
  };
  const taker = new SnapshotTaker({ camera, snapshots: snaps, config });
  const first = await taker.take();
  assert.ok(first, 'a snapshot from live view');
  assert.equal(camera.liveCalls, 1);
  const info = await probe(snaps.pathFor(first));
  assert.ok(info.video && info.video.width >= 640, `a full-size picture (${info.video?.width})`);
  await taker.take();
  assert.equal(taker.method, 'live', 'after two refusals, Ring is not asked again');
  await taker.take();
  assert.equal(ringAsks, 2);
  assert.equal(camera.liveCalls, 3);
  assert.equal(snaps.items.length, 3);
  assert.deepEqual(fs.readdirSync(snaps.root).filter((f) => f.startsWith('.')), [], 'no temporary files left');
});

test('a doorbell press during a live-view snapshot stops the snapshot at once', async () => {
  const { config } = await tempConfig();
  const snaps = new SnapshotStore(config.recordingsDir);
  await snaps.init();
  const camera = new DemoCamera({ ffmpegPath: config.ffmpegPath, connection: { answerDelayMs: 300, mediaDelayMs: 100 } });
  camera.getNextSnapshot = /** @type {any} */ (undefined);
  const taker = new SnapshotTaker({ camera, snapshots: snaps, config });
  assert.equal(taker.method, 'live');
  const taking = taker.take();
  await new Promise((r) => setTimeout(r, 900));
  const started = Date.now();
  taker.abort();
  assert.equal(await taking, null);
  assert.ok(Date.now() - started < 3000, 'gave way quickly');
  assert.equal(snaps.items.length, 0);
});

test('a snapshot that falls due while a video is recording waits until it has finished', async () => {
  let busy = true;
  let taken = 0;
  const taker = new SnapshotTaker({
    camera: /** @type {any} */ ({ id: 1, name: 'Front Door', onNewNotification: new Subject() }),
    snapshots: /** @type {any} */ ({}),
    config: /** @type {any} */ ({ snapshotMinutes: 60 }),
    isBusy: () => busy,
    timing: { busyRetryMs: 50 },
  });
  taker.take = async () => {
    taken++;
    return null;
  };
  await taker.due();
  assert.equal(taken, 0);
  busy = false;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(taken, 1);
  taker.stop();
});

test('timeline: quiet time is to scale, short events get room, and position maps back to time', () => {
  const start = new Date(2026, 11, 10, 0, 0).getTime();
  const events = [
    { eventAt: start + 10 * HOUR, startDelay: 2, duration: 45, status: 'complete' },
    { eventAt: start + 10 * HOUR + 20_000, startDelay: 2, duration: 30, status: 'complete' }, // overlaps: moved along
    { eventAt: start + 15 * HOUR, startDelay: 2, duration: 90, status: 'complete' },
  ];
  const spans = eventSpans(events, start + 20 * HOUR);
  assert.equal(spans.length, 3);
  assert.ok(spans[1].start > spans[0].end, 'no overlaps');
  const scale = buildScale(start, start + 20 * HOUR, spans);
  // 120 px an hour before the first event.
  assert.equal(scale.xOf(start + 5 * HOUR), 600);
  for (const s of spans) assert.ok(scale.xOf(s.end) - scale.xOf(s.start) >= 96, 'each event at least 96 px wide');
  // Monotonic, and the inverse matches.
  let last = -1;
  for (let t = start; t <= start + 20 * HOUR; t += 97_000) {
    const x = scale.xOf(t);
    assert.ok(x >= last);
    last = x;
    assert.ok(Math.abs(scale.tOf(x) - t) < 50, `tOf(xOf(t)) = t at ${t}`);
  }
  assert.equal(scale.xOf(start - HOUR), 0);
  assert.equal(scale.xOf(start + 30 * HOUR), scale.width);
});

test('a doorbell press while a live-view snapshot is being taken still gets its video', async () => {
  const { config } = await tempConfig({ DING_CLIP_SECONDS: '10' });
  const { EventStore } = await import('../src/store.js');
  const { CameraRecorder } = await import('../src/recorder.js');
  const store = new EventStore(config.recordingsDir);
  await store.init();
  const snaps = new SnapshotStore(config.recordingsDir);
  await snaps.init();
  const camera = new DemoCamera({ ffmpegPath: config.ffmpegPath, connection: { answerDelayMs: 600, mediaDelayMs: 200 } });
  camera.getNextSnapshot = /** @type {any} */ (undefined);
  const taker = new SnapshotTaker({ camera, snapshots: snaps, config });
  const rec = new CameraRecorder({ camera, store, config, onClipStart: () => taker.abort() }).attach();
  const taking = taker.take();
  await new Promise((r) => setTimeout(r, 700));
  camera.onNewNotification.next(camera.makeNotification('ding', { dingId: 'd-during-snapshot' }));
  assert.equal(await taking, null, 'the snapshot gave way');
  const deadline = Date.now() + 40_000;
  while (store.list().events[0]?.status !== 'complete' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  const ev = store.list().events[0];
  assert.equal(ev.status, 'complete');
  assert.ok((ev.duration ?? 0) >= 8, `video saved (${ev.duration} s)`);
  await rec.shutdown();
});

test('with Sharper snapshots on, the picture comes from live view at full size, and Ring is not asked', async () => {
  const { config } = await tempConfig({ SHARP_SNAPSHOTS: 'true' });
  assert.equal(config.sharpSnapshots, true);
  const snaps = new SnapshotStore(config.recordingsDir);
  await snaps.init();
  const camera = new DemoCamera({ ffmpegPath: config.ffmpegPath, connection: { answerDelayMs: 300, mediaDelayMs: 100 } });
  let ringAsks = 0;
  camera.getNextSnapshot = async () => {
    ringAsks++;
    return Object.assign(fakeJpeg(), { timeMillis: Date.now() });
  };
  const taker = new SnapshotTaker({ camera, snapshots: snaps, config });
  assert.equal(taker.method, 'live');
  const snap = await taker.take();
  assert.ok(snap);
  assert.equal(ringAsks, 0);
  assert.equal(camera.liveCalls, 1);
  const info = await probe(snaps.pathFor(snap));
  assert.ok(info.video && info.video.width >= 1000, `full size (${info.video?.width})`);
});
