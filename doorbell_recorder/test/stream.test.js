// @ts-check
/**
 * How the recorder copes with the way packets really arrive from Ring: in a
 * burst while ffmpeg starts, out of order, re-sent late after a loss, or not
 * at all. Uses a real H.264 + Opus RTP stream captured from ffmpeg (a dark,
 * noisy picture like a doorstep at night), replayed with the timing changed.
 */
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import dgram from 'node:dgram';
import { spawn, spawnSync } from 'node:child_process';
import { Subject } from 'rxjs';
import { RtpPacket } from 'werift';
import { RtpRecorder, ReorderBuffer } from '../src/rtp-recorder.js';
import { probe } from '../src/media.js';
import { ffmpegProcessesFor } from './helpers.js';

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

/** @param {number} seq */
const fakePacket = (seq) => ({ header: { sequenceNumber: seq, payloadType: 96 }, payload: Buffer.alloc(0), serialize: () => Buffer.alloc(0) });

/** @param {number} waitMs */
function reorderer(waitMs) {
  /** @type {number[]} */
  const out = [];
  /** @type {number[]} */
  const losses = [];
  const rb = new ReorderBuffer({ waitMs, onPacket: (p) => out.push(p.header.sequenceNumber), onLoss: (n) => losses.push(n) });
  return { rb, out, losses, push: (/** @type {number[]} */ ...seqs) => seqs.forEach((s) => rb.push(fakePacket(s))) };
}

test('packets come out in order, and a copy that arrives in time fills its gap', () => {
  const { rb, out, push } = reorderer(200);
  push(1, 2, 4, 5);
  assert.deepEqual(out, [1, 2]);
  push(3);
  assert.deepEqual(out, [1, 2, 3, 4, 5]);
  push(5);
  assert.deepEqual(out, [1, 2, 3, 4, 5], 'a duplicate is dropped');
  assert.equal(rb.stats.reordered, 1);
  assert.equal(rb.stats.lost, 0);
  assert.equal(rb.stats.duplicates, 1);
});

test('a packet that never comes is given up on after the wait, and the loss is reported', async () => {
  const { rb, out, losses, push } = reorderer(80);
  push(10, 12, 13);
  assert.deepEqual(out, [10]);
  await sleep(150);
  assert.deepEqual(out, [10, 12, 13]);
  assert.deepEqual(losses, [1]);
  push(11);
  assert.deepEqual(out, [10, 12, 13], 'too late: dropped');
  assert.equal(rb.stats.late, 1);
  assert.equal(rb.stats.lost, 1);
});

test('sequence numbers wrap around at 65535', () => {
  const { rb, out, push } = reorderer(200);
  push(65534, 65535, 1, 0, 2);
  assert.deepEqual(out, [65534, 65535, 0, 1, 2]);
  assert.equal(rb.stats.lost, 0);
});

test('a big jump in numbering is a restart, not a loss', () => {
  const { rb, out, losses, push } = reorderer(200);
  push(100, 101, 40000, 40001, 10, 11);
  assert.deepEqual(out, [100, 101, 40000, 40001, 10, 11]);
  assert.equal(rb.stats.lost, 0);
  assert.deepEqual(losses, []);
});

test('flush hands on everything still waiting, in order', () => {
  const { rb, out, push } = reorderer(10_000);
  push(1, 3, 4);
  assert.deepEqual(out, [1]);
  rb.flush();
  assert.deepEqual(out, [1, 3, 4]);
  assert.equal(rb.stats.lost, 1);
});

/**
 * @typedef {{ kind: 'video' | 'audio', t: number, buf: Buffer }} Captured
 */

/** @type {Captured[]} */
let stream = [];

/**
 * Captures a few seconds of a Ring-like RTP stream: a dark, noisy 1536x1536
 * picture with movement at about 2 Mbit/s (as at night), plus Opus audio.
 * @param {number} seconds
 * @returns {Promise<Captured[]>}
 */
async function captureRtp(seconds) {
  const bind = () =>
    new Promise((resolve) => {
      const s = dgram.createSocket('udp4');
      s.bind(0, '127.0.0.1', () => resolve(s));
    });
  const video = /** @type {dgram.Socket} */ (await bind());
  const audio = /** @type {dgram.Socket} */ (await bind());
  /** @type {Captured[]} */
  const packets = [];
  const t0 = Date.now();
  video.on('message', (m) => packets.push({ kind: 'video', t: Date.now() - t0, buf: m }));
  audio.on('message', (m) => packets.push({ kind: 'audio', t: Date.now() - t0, buf: m }));
  const src = 'testsrc2=size=1536x1536:rate=15,format=gray,eq=brightness=-0.25,noise=alls=14:allf=t,format=yuv420p';
  const s = String(seconds);
  const ff = spawn(
    'ffmpeg',
    [
      '-hide_banner', '-loglevel', 'error', '-re',
      '-t', s, '-f', 'lavfi', '-i', src,
      '-t', s, '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000',
      '-map', '0:v', '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-profile:v', 'baseline',
      '-b:v', '2M', '-maxrate', '2M', '-bufsize', '1M', '-g', '30', '-x264-params', 'repeat-headers=1',
      '-payload_type', '96', '-ssrc', '1111', '-f', 'rtp', `rtp://127.0.0.1:${video.address().port}?pkt_size=1200`,
      '-map', '1:a', '-c:a', 'libopus', '-b:a', '32k', '-ac', '2',
      '-payload_type', '111', '-ssrc', '2222', '-f', 'rtp', `rtp://127.0.0.1:${audio.address().port}?pkt_size=1200`,
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  await new Promise((r) => ff.on('exit', r));
  await sleep(200);
  video.close();
  audio.close();
  return packets;
}

/**
 * Plays captured packets into an RtpRecorder at their original pace.
 * @param {Captured[]} packets
 * @param {{ ffmpegPath?: string }} [opts]
 */
async function replay(packets, { ffmpegPath = 'ffmpeg' } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'doorbell-stream-'));
  const file = path.join(dir, 'clip.part.ts');
  const video = new Subject();
  const audio = new Subject();
  let keyframeRequests = 0;
  const session = { onVideoRtp: video, onAudioRtp: audio, requestKeyFrame: () => keyframeRequests++ };
  const rec = new RtpRecorder({ session, file, recordAudio: true, ffmpegPath, label: 'test', videoWaitMs: 400 }).begin();
  const sorted = [...packets].sort((a, b) => a.t - b.t);
  const t0 = Date.now();
  for (const p of sorted) {
    const wait = p.t - (Date.now() - t0);
    if (wait > 2) await sleep(wait);
    (p.kind === 'video' ? video : audio).next(RtpPacket.deSerialize(p.buf));
  }
  await sleep(100);
  const result = await rec.stop();
  const decoded = spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
  const decodeErrors = decoded.stderr.split('\n').filter((l) => l.trim());
  const info = await probe(file);
  return { ...result, decodeErrors, info, keyframeRequests, running: ffmpegProcessesFor(dir) };
}

const videoOnly = (/** @type {Captured[]} */ ps) => ps.filter((p) => p.kind === 'video');

before(async () => {
  stream = await captureRtp(4);
  // The capture itself must be complete, or the tests below prove nothing.
  let last = -1;
  for (const p of videoOnly(stream)) {
    const seq = p.buf.readUInt16BE(2);
    if (last >= 0) assert.equal(seq, (last + 1) & 0xffff, 'capture has no gaps');
    last = seq;
  }
  assert.ok(videoOnly(stream).length > 700, `captured ${videoOnly(stream).length} video packets`);
});

test('a burst of packets queued while a slow ffmpeg starts is not lost', async () => {
  // ffmpeg that starts late, with the socket buffer a stock Linux kernel allows.
  // Over UDP this lost hundreds of packets and broke up the start of the clip.
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'doorbell-slow-'));
  const slow = path.join(dir, 'ffmpeg');
  fs.writeFileSync(slow, '#!/bin/sh\nsleep 0.6\nexec ffmpeg -buffer_size 212992 "$@"\n', { mode: 0o755 });
  // Audio turns up a second late, so the recorder waits for it before starting ffmpeg.
  const packets = stream.filter((p) => p.kind === 'video' || p.t >= 1000);
  const r = await replay(packets, { ffmpegPath: slow });
  assert.deepEqual(r.decodeErrors, [], 'the video decodes cleanly');
  assert.equal(r.stats.lost, 0);
  assert.ok(r.info.duration && r.info.duration > 3.5, `duration ${r.info.duration}`);
  assert.ok(r.info.hasAudio, 'audio kept');
  assert.deepEqual(r.running, [], 'ffmpeg finished by itself');
});

test('packets re-sent after a loss are put back in place', async () => {
  // Every 50th video packet "goes missing" and turns up again 150 ms later,
  // like a copy re-sent from Ring's servers. ffmpeg alone waits only 100 ms.
  let n = 0;
  const packets = stream.map((p) => (p.kind === 'video' && ++n % 50 === 0 ? { ...p, t: p.t + 150 } : p));
  const r = await replay(packets);
  assert.deepEqual(r.decodeErrors, [], 'the video decodes cleanly');
  assert.equal(r.stats.lost, 0);
  assert.ok(r.stats.reordered >= Math.floor(n / 50) - 1, `reordered ${r.stats.reordered}`);
  assert.equal(r.keyframeRequests, 1, 'only the usual request at the start');
});

test('a packet lost for good gets a fresh full picture asked for at once', async () => {
  let n = 0;
  const packets = stream.filter((p) => !(p.kind === 'video' && ++n === 400));
  const r = await replay(packets);
  assert.equal(r.stats.lost, 1);
  assert.equal(r.stats.keyframeRequests, 1, 'asked for a fresh picture after the loss');
  assert.equal(r.keyframeRequests, 2, 'the usual request at the start, plus one after the loss');
  assert.ok(r.info.duration && r.info.duration > 3.5, `duration ${r.info.duration}`);
});
