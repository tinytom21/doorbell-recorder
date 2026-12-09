// @ts-check
/**
 * Event storage: saving, reloading, listing and automatic clean-up.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { EventStore } from '../src/store.js';
import { localParts } from '../src/util.js';
import { tempConfig } from './helpers.js';

const DAY = 86_400_000;
const MB = 1024 ** 2;

/**
 * Adds a finished event with a fake video and thumbnail of the given size.
 * @param {EventStore} store
 * @param {{ ageMs?: number, at?: number, sizeMb?: number, kind?: 'ding' | 'motion', starred?: boolean, status?: 'recording' | 'processing' | 'complete' | 'failed', slug?: string }} [o]
 */
async function addEvent(store, { ageMs = 0, at, sizeMb = 1, kind = 'motion', starred = false, status = 'complete', slug = 'front-door' } = {}) {
  const eventAt = at ?? Date.now() - ageMs;
  const { day, stamp } = localParts(eventAt);
  const id = store.newId(stamp, slug);
  const dir = path.join(store.root, day);
  await fsp.mkdir(dir, { recursive: true });
  const size = Math.round(sizeMb * MB);
  const done = status === 'complete';
  if (done) {
    await fsp.writeFile(path.join(dir, `${id}.mp4`), Buffer.alloc(Math.max(0, size - 1000)));
    await fsp.writeFile(path.join(dir, `${id}.jpg`), Buffer.alloc(Math.min(size, 1000)));
  }
  /** @type {import('../src/store.js').EventMeta} */
  const meta = {
    id,
    day,
    cameraId: 1,
    cameraName: 'Front Door',
    kind,
    eventAt,
    markers: [{ kind, at: eventAt, receivedAt: eventAt + 1000, dingId: String(eventAt), detection: null }],
    status,
    requestedAt: eventAt + 1000,
    firstPacketAt: done ? eventAt + 2700 : null,
    firstFrameAt: done ? eventAt + 3000 : null,
    endedAt: done ? eventAt + 48_000 : null,
    duration: done ? 45 : null,
    size: done ? size : 0,
    video: done ? `${id}.mp4` : null,
    thumb: done ? `${id}.jpg` : null,
    width: done ? 1280 : null,
    height: done ? 720 : null,
    hasAudio: done ? true : null,
    starred,
    error: status === 'failed' ? 'No video was received from the camera' : null,
    stream: done ? { packets: 9000, reordered: 12, lost: 0, late: 0, keyframeRequests: 0 } : null,
  };
  await store.save(meta);
  return meta;
}

async function newStore() {
  const { config } = await tempConfig();
  const store = new EventStore(config.recordingsDir);
  await store.init();
  return store;
}

test('events are saved to disk and load again after a restart', async () => {
  const store = await newStore();
  const a = await addEvent(store, { ageMs: 2 * DAY, kind: 'ding' });
  const b = await addEvent(store, { ageMs: 1000, starred: true });

  const reloaded = new EventStore(store.root);
  await reloaded.init();
  assert.equal(reloaded.events.size, 2);
  assert.deepEqual(reloaded.get(a.id), a);
  assert.equal(reloaded.get(b.id)?.starred, true);
  assert.equal(fs.readdirSync(path.join(store.root, a.day)).filter((f) => f.endsWith('.tmp')).length, 0, 'no temp files left');
});

test('unreadable or misplaced event files are skipped, not fatal', async () => {
  const store = await newStore();
  const good = await addEvent(store);
  await fsp.writeFile(path.join(store.root, good.day, '20260101-000000-broken.json'), '{ not json');
  // An event file in the wrong day folder is ignored.
  const wrongDay = { ...good, id: '20200101-000000-front-door', day: '2020-01-01' };
  await fsp.writeFile(path.join(store.root, good.day, `${wrongDay.id}.json`), JSON.stringify(wrongDay));
  // An id that could escape the folder is ignored.
  await fsp.writeFile(path.join(store.root, good.day, 'evil.json'), JSON.stringify({ ...good, id: '../../etc/passwd' }));
  // Folders that aren't days are ignored.
  await fsp.mkdir(path.join(store.root, 'not-a-day'));

  const reloaded = new EventStore(store.root);
  await reloaded.init();
  assert.deepEqual([...reloaded.events.keys()], [good.id]);
});

test('ids are unique when two events start in the same second', async () => {
  const store = await newStore();
  const at = Date.now() - 5000;
  const a = await addEvent(store, { at });
  const b = await addEvent(store, { at });
  assert.notEqual(a.id, b.id);
  assert.match(b.id, /-front-door-2$/);
});

test('listing is newest first and can filter and page', async () => {
  const store = await newStore();
  const events = [];
  for (let i = 0; i < 7; i++) {
    events.push(await addEvent(store, { ageMs: (7 - i) * 60_000, kind: i % 3 === 0 ? 'ding' : 'motion', starred: i === 2 }));
  }
  const all = store.list({ limit: 3 });
  assert.deepEqual(all.events.map((e) => e.id), [events[6].id, events[5].id, events[4].id]);
  assert.equal(all.more, true);
  const next = store.list({ limit: 3, before: all.events[2].eventAt });
  assert.deepEqual(next.events.map((e) => e.id), [events[3].id, events[2].id, events[1].id]);
  const last = store.list({ limit: 3, before: next.events[2].eventAt });
  assert.deepEqual(last.events.map((e) => e.id), [events[0].id]);
  assert.equal(last.more, false);

  assert.deepEqual(store.list({ kind: 'ding' }).events.map((e) => e.id), [events[6].id, events[3].id, events[0].id]);
  assert.deepEqual(store.list({ kind: 'starred' }).events.map((e) => e.id), [events[2].id]);
});

test('deleting an event removes its files and the empty day folder, but not while recording', async () => {
  const store = await newStore();
  const old = await addEvent(store, { ageMs: 3 * DAY });
  const live = await addEvent(store, { status: 'recording' });
  await fsp.writeFile(path.join(store.root, live.day, `${live.id}.part.ts`), 'x');

  const removed = [];
  store.on('remove', (m) => removed.push(m.id));
  assert.equal(await store.remove(old.id), true);
  assert.equal(fs.existsSync(path.join(store.root, old.day)), false, 'empty day folder removed');
  assert.deepEqual(removed, [old.id]);
  assert.equal(await store.remove(old.id), false, 'already gone');

  await assert.rejects(store.remove(live.id), /still being recorded/);
  assert.ok(fs.existsSync(path.join(store.root, live.day, `${live.id}.part.ts`)), 'recording untouched');
});

test('clean-up deletes videos older than the keep period, except kept ones and recordings in progress', async () => {
  const store = await newStore();
  const old = await addEvent(store, { ageMs: 40 * DAY });
  const oldKept = await addEvent(store, { ageMs: 45 * DAY, starred: true });
  const oldFailed = await addEvent(store, { ageMs: 31 * DAY, status: 'failed' });
  const recent = await addEvent(store, { ageMs: 29 * DAY });
  const today = await addEvent(store, { ageMs: 60_000 });
  const recording = await addEvent(store, { status: 'recording' });

  const n = await store.cleanup({ retentionDays: 30, maxBytes: 1024 ** 4, minFreeBytes: 0 });
  assert.equal(n, 2);
  assert.equal(store.get(old.id), undefined);
  assert.equal(store.get(oldFailed.id), undefined);
  for (const kept of [oldKept, recent, today, recording]) assert.ok(store.get(kept.id), `${kept.id} kept`);
  assert.equal(fs.existsSync(path.join(store.root, old.day, `${old.id}.mp4`)), false, 'video file deleted');
  assert.ok(fs.existsSync(path.join(store.root, oldKept.day, `${oldKept.id}.mp4`)), 'kept video still there');
});

test('clean-up deletes the oldest videos when over the storage limit, never kept ones', async () => {
  const store = await newStore();
  const e1 = await addEvent(store, { ageMs: 5 * DAY, sizeMb: 4, starred: true });
  const e2 = await addEvent(store, { ageMs: 4 * DAY, sizeMb: 4 });
  const e3 = await addEvent(store, { ageMs: 3 * DAY, sizeMb: 4 });
  const e4 = await addEvent(store, { ageMs: 2 * DAY, sizeMb: 4 });
  const e5 = await addEvent(store, { ageMs: 1 * DAY, sizeMb: 4 });
  assert.equal(store.usage().bytes, 20 * MB);

  // 20 MB with a 10 MB limit: the three oldest unkept videos must go (20 → 16 → 12 → 8).
  const n = await store.cleanup({ retentionDays: 30, maxBytes: 10 * MB, minFreeBytes: 0 });
  assert.equal(n, 3);
  assert.deepEqual(
    [...store.events.keys()].sort(),
    [e1.id, e5.id].sort(),
    'oldest unkept videos went; the kept one stayed even though it is the oldest',
  );
  assert.ok(store.usage().bytes <= 10 * MB);
  for (const gone of [e2, e3, e4]) assert.equal(store.get(gone.id), undefined);
});

test('when everything is kept, clean-up deletes nothing even if over the limit', async () => {
  const store = await newStore();
  await addEvent(store, { ageMs: 2 * DAY, sizeMb: 4, starred: true });
  await addEvent(store, { ageMs: 1 * DAY, sizeMb: 4, starred: true });
  const n = await store.cleanup({ retentionDays: 30, maxBytes: 1 * MB, minFreeBytes: 0 });
  assert.equal(n, 0);
  assert.equal(store.events.size, 2);
});

test('clean-up frees disk space when the disk is nearly full', async () => {
  const store = await newStore();
  const e1 = await addEvent(store, { ageMs: 3 * DAY, sizeMb: 5 });
  const e2 = await addEvent(store, { ageMs: 2 * DAY, sizeMb: 5 });
  const e3 = await addEvent(store, { ageMs: 1 * DAY, sizeMb: 5 });
  // Pretend the disk has 3 MB free and we want 8 MB free.
  store.freeBytes = async () => 3 * MB;
  await store.cleanup({ retentionDays: 30, maxBytes: 1024 ** 4, minFreeBytes: 8 * MB });
  assert.equal(store.get(e1.id), undefined, 'oldest deleted');
  assert.ok(store.get(e2.id), 'one deletion was enough');
  assert.ok(store.get(e3.id));
});

test('keeping an event is saved', async () => {
  const store = await newStore();
  const e = await addEvent(store);
  await store.setStarred(e.id, true);
  const reloaded = new EventStore(store.root);
  await reloaded.init();
  assert.equal(reloaded.get(e.id)?.starred, true);
  assert.equal(await store.setStarred('20990101-000000-nope', true), null);
});

test('saves for one event are written in order, so the last one wins', async () => {
  const store = await newStore();
  const e = await addEvent(store, { status: 'recording' });
  const writes = [];
  for (const status of /** @type {const} */ (['processing', 'complete'])) {
    e.status = status;
    writes.push(store.save({ ...e }));
  }
  await Promise.all(writes);
  const onDisk = JSON.parse(await fsp.readFile(path.join(store.root, e.day, `${e.id}.json`), 'utf8'));
  assert.equal(onDisk.status, 'complete');
});
