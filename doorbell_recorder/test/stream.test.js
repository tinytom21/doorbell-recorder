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
import { RtpRecorder, ReorderBuffer, seqDiff } from '../src/rtp-recorder.js';
import { probe } from '../src/media.js';
import { ffmpegProcessesFor } from './helpers.js';

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {number} seq
 * @param {number} [ssrc]
 */
const fakePacket = (seq, ssrc = 1) => ({
  header: { sequenceNumber: seq, payloadType: 96, ssrc, timestamp: 0 },
  payload: Buffer.alloc(0),
  serialize: () => Buffer.alloc(0),
});

/** @param {number} waitMs */
function reorderer(waitMs) {
  /** @type {number[]} */
  const out = [];
  /** @type {number[]} */
  const losses = [];
  /** @type {number[][]} */
  const restarts = [];
  /** @type {number[]} Packets reported as strays. */
  const strays = [];
  const rb = new ReorderBuffer({
    waitMs,
    onPacket: (p) => out.push(p.header.sequenceNumber),
    onLoss: (n) => losses.push(n),
    onRestart: (from, to) => restarts.push([from, to]),
    onStray: (p) => strays.push(p.header.sequenceNumber),
  });
  return {
    rb,
    out,
    losses,
    restarts,
    strays,
    push: (/** @type {number[]} */ ...seqs) => seqs.forEach((s) => rb.push(fakePacket(s))),
    /** Packets as if they arrive `ms` from now, 5 ms apart. */
    pushAt: (/** @type {number} */ ms, /** @type {number[]} */ ...seqs) =>
      seqs.forEach((s, i) => rb.push(fakePacket(s), Date.now() + ms + i * 5)),
  };
}

/** @param {number} from @param {number} to */
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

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

test('a scatter of packets with unrelated numbers is dropped, not taken for a restart or a loss', async () => {
  // As Ring sent just after a doorbell press. 2500 is ahead of the stream, but
  // too far to be a gap on its own.
  const { rb, out, losses, restarts, push } = reorderer(80);
  push(1, 2, 3, 40000, 4, 900, 5, 20000, 6, 61000, 7, 2500, 8, 33333, 9, 10);
  await sleep(150);
  push(11);
  assert.deepEqual(out, range(1, 11));
  assert.equal(rb.stats.strays, 6);
  assert.equal(rb.stats.lost, 0);
  assert.deepEqual(losses, []);
  assert.deepEqual(restarts, []);
});

test('when Ring restarts its numbering, the new one is followed from its first packet once the old one stops', () => {
  const { rb, out, restarts, pushAt } = reorderer(200);
  pushAt(0, ...range(100, 105));
  pushAt(30, ...range(7000, 7003));
  assert.deepEqual(out, range(100, 105), 'not yet: the old numbering may still be going');
  pushAt(400, 7004);
  assert.deepEqual(out, [...range(100, 105), ...range(7000, 7004)]);
  assert.deepEqual(restarts, [[106, 7000]]);
  // Late packets from the old numbering don't switch it back.
  pushAt(420, 106, 107, 108);
  pushAt(440, 7005);
  assert.deepEqual(out, [...range(100, 105), ...range(7000, 7005)]);
  assert.equal(rb.stats.restarts, 1);
  assert.equal(rb.stats.strays, 3);
  assert.equal(rb.stats.lost, 0);
});

test('a long run of lost packets is still a loss, once a few packets after it confirm it', async () => {
  const { rb, out, losses, restarts, push } = reorderer(80);
  push(1, 2, 3, 4, 5, 200);
  assert.deepEqual(out, range(1, 5), 'one packet that far ahead is not trusted alone');
  push(201, 202);
  await sleep(150);
  assert.deepEqual(out, [...range(1, 5), 200, 201, 202]);
  assert.deepEqual(losses, [194]);
  assert.equal(rb.stats.lost, 194);
  assert.equal(rb.stats.strays, 0);
  assert.deepEqual(restarts, []);
});

test('a lone packet far ahead does not make the stream give up on what comes before it', async () => {
  const { rb, out, losses, push } = reorderer(80);
  push(1, 2, 3, 1000, 4, 5);
  await sleep(150);
  push(6, 7);
  assert.deepEqual(out, range(1, 7));
  assert.equal(rb.stats.lost, 0);
  assert.deepEqual(losses, []);
  assert.equal(rb.stats.strays, 1);
});

test('packets that only arrive early are taken back in and not reported; real strays are reported once dropped', async () => {
  // As seen in a real motion clip: a few packets about 80 ahead of a gap that fills in.
  const { rb, out, losses, strays, push } = reorderer(300);
  push(...range(1, 10), 40000, ...range(91, 95));
  assert.deepEqual(strays, [], 'nothing reported while it is still unclear');
  push(...range(11, 90));
  assert.deepEqual(out, range(1, 95));
  assert.deepEqual(losses, []);
  assert.equal(rb.stats.strays, 1);
  rb.flush();
  assert.deepEqual(strays, [40000], 'only the real stray is reported');
});

test('packets from another source are kept apart', () => {
  const { rb, out, push } = reorderer(200);
  push(1, 2, 3);
  rb.push(fakePacket(4, 99));
  rb.push(fakePacket(5, 99));
  push(4, 5);
  assert.deepEqual(out, range(1, 5));
  assert.equal(rb.stats.strays, 2);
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

/**
 * What Ring sent just after a doorbell press: part-way through, the packet
 * numbering restarts (at a frame boundary), and a scatter of packets with
 * unrelated numbers and garbage contents arrives over the first two seconds.
 * Also two late packets from before the restart.
 * @param {Captured[]} packets
 * @param {{ clockJump?: number, newSource?: boolean }} [opts]
 */
function withStraysAndRestart(packets, { clockJump = 0, newSource = false } = {}) {
  let seed = 12345;
  const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x80000000;
  const video = videoOnly(packets);
  let cut = Math.floor(video.length / 3);
  while (!(video[cut - 1].buf[1] & 0x80)) cut++;
  const cutAt = video[cut].t;
  const jump = 20000;
  /** @type {Captured[]} */
  const out = packets.filter((p) => p.kind === 'audio');
  video.forEach((p, i) => {
    const buf = Buffer.from(p.buf);
    if (i >= cut) {
      buf.writeUInt16BE((buf.readUInt16BE(2) + jump) & 0xffff, 2);
      buf.writeUInt32BE((buf.readUInt32BE(4) + clockJump) >>> 0, 4);
      if (newSource) buf.writeUInt32BE(3333, 8);
    }
    out.push({ ...p, buf });
  });
  out.push({ ...video[cut - 5], t: cutAt + 100 }, { ...video[cut - 4], t: cutAt + 600 });
  // Strays: numbers well away from both numberings, contents random.
  const base = video[0].buf.readUInt16BE(2);
  const clear = (/** @type {number} */ seq, /** @type {number} */ from) => {
    const d = seqDiff(seq, from & 0xffff);
    return d < -200 || d > video.length + 200;
  };
  for (let k = 0; k < 40; k++) {
    const buf = Buffer.from(video[Math.floor(random() * video.length)].buf);
    let seq;
    do seq = Math.floor(random() * 65536);
    while (!clear(seq, base) || !clear(seq, base + jump));
    buf.writeUInt16BE(seq, 2);
    for (let b = 12; b < buf.length; b++) buf[b] = Math.floor(random() * 256);
    out.push({ kind: 'video', t: Math.floor(random() * 2000), buf });
  }
  return out;
}

test('stray packets and a restart in the numbering, as after a doorbell press, leave the picture intact', async () => {
  const r = await replay(withStraysAndRestart(stream));
  assert.deepEqual(r.decodeErrors, [], 'the video decodes cleanly');
  assert.doesNotMatch(r.stderr, /bad cseq|non-existing PPS/, 'ffmpeg saw nothing out of line');
  assert.equal(r.stats.restarts, 1);
  assert.equal(r.stats.lost, 0);
  // A few strays land just behind the stream and are dropped as duplicates instead.
  assert.ok((r.stats.strays ?? 0) >= 30, `strays ${r.stats.strays}`);
  assert.ok(r.info.duration && r.info.duration > 3.5 && r.info.duration < 4.6, `duration ${r.info.duration}`);
  assert.ok(r.info.hasAudio, 'audio kept');
});

test('a restart from a new source with its clock jumped keeps the timing right', async () => {
  const r = await replay(withStraysAndRestart(stream, { clockJump: 123_456_789, newSource: true }));
  assert.deepEqual(r.decodeErrors, [], 'the video decodes cleanly');
  assert.doesNotMatch(r.stderr, /bad cseq|non-existing PPS/, 'ffmpeg saw nothing out of line');
  assert.equal(r.stats.restarts, 1);
  assert.equal(r.stats.lost, 0);
  assert.ok(r.info.duration && r.info.duration > 3.5 && r.info.duration < 4.6, `duration ${r.info.duration}`);
});
