// @ts-check
/**
 * End-to-end recording tests. Video is real H.264 + Opus RTP pushed through
 * ring-client-api's own StreamingSession (the code that handles a real Ring
 * stream); only the network link to Ring is simulated.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventStore } from '../src/store.js';
import { CameraRecorder, recoverIncomplete } from '../src/recorder.js';
import { DemoCamera } from '../src/demo.js';
import { probe } from '../src/media.js';
import { tempConfig, waitFor, ffmpegProcessesFor } from './helpers.js';

test('a motion alert followed by a doorbell press becomes one doorbell clip with video, audio and a thumbnail', async () => {
  const { config } = await tempConfig({ MOTION_CLIP_SECONDS: '10', DING_CLIP_SECONDS: '12', MAX_CLIP_SECONDS: '30' });
  const store = new EventStore(config.recordingsDir);
  await store.init();
  const camera = new DemoCamera({ connection: { answerDelayMs: 1200, mediaDelayMs: 300 } });
  const rec = new CameraRecorder({ camera, store, config }).attach();

  camera.onNewNotification.next(camera.makeNotification('motion', { at: Date.now() - 1000, dingId: 'm1' }));
  await new Promise((r) => setTimeout(r, 4000));
  camera.onNewNotification.next(camera.makeNotification('ding', { dingId: 'd1' }));
  // A repeated alert must not start anything new.
  camera.onNewNotification.next(camera.makeNotification('ding', { dingId: 'd1' }));

  await waitFor(() => store.list().events[0]?.status === 'complete', 40_000, 'clip to complete');
  const { events } = store.list();
  assert.equal(events.length, 1, 'one clip for the burst of activity');
  const meta = events[0];
  assert.equal(meta.kind, 'ding', 'upgraded to a doorbell clip when the bell was pressed');
  assert.equal(meta.markers.length, 2);
  assert.equal(camera.liveCalls, 1);
  assert.ok(meta.firstFrameAt && meta.firstFrameAt > meta.eventAt);
  assert.ok(meta.video && meta.thumb);

  const info = await probe(store.pathFor(meta, meta.video));
  assert.equal(info.video?.codec, 'h264');
  assert.equal(info.video?.width, 1280);
  assert.ok(info.hasAudio, 'audio kept');
  // The doorbell press ~4s in extends the clip to 12s after it.
  assert.ok(info.duration && info.duration >= 13 && info.duration <= 20, `duration ${info.duration}`);
  assert.ok(fs.statSync(store.pathFor(meta, meta.thumb)).size > 1000);
  assert.ok(!fs.existsSync(store.pathFor(meta, `${meta.id}.part.ts`)), 'temporary file removed');
  assert.deepEqual(ffmpegProcessesFor(config.recordingsDir), [], 'no ffmpeg left running');
  // Saved to disk, so it survives a restart.
  const reloaded = new EventStore(config.recordingsDir);
  await reloaded.init();
  assert.equal(reloaded.get(meta.id)?.status, 'complete');
});

test('a dark, still scene (a doorstep at night) is still recorded', async () => {
  const { config } = await tempConfig({ MOTION_CLIP_SECONDS: '10' });
  const store = new EventStore(config.recordingsDir);
  await store.init();
  const camera = new DemoCamera({
    connection: { answerDelayMs: 500, mediaDelayMs: 200, source: 'color=c=0x101418:size=1280x720:rate=15,noise=alls=2:allf=t' },
  });
  new CameraRecorder({ camera, store, config }).attach();
  camera.trigger('motion');
  await waitFor(() => ['complete', 'failed'].includes(store.list().events[0]?.status), 30_000, 'clip to finish');
  const meta = store.list().events[0];
  assert.equal(meta.status, 'complete', String(meta.error));
  assert.ok(meta.duration && meta.duration >= 9, `duration ${meta.duration}`);
  assert.deepEqual(ffmpegProcessesFor(config.recordingsDir), [], 'no ffmpeg left running');
});

test('audio can be turned off', async () => {
  const { config } = await tempConfig({ MOTION_CLIP_SECONDS: '10', RECORD_AUDIO: 'false' });
  const store = new EventStore(config.recordingsDir);
  await store.init();
  const camera = new DemoCamera({ connection: { answerDelayMs: 500, mediaDelayMs: 200 } });
  new CameraRecorder({ camera, store, config }).attach();
  camera.trigger('motion');
  await waitFor(() => store.list().events[0]?.status === 'complete', 30_000, 'clip to complete');
  const meta = store.list().events[0];
  const info = await probe(store.pathFor(meta, /** @type {string} */ (meta.video)));
  assert.equal(info.hasAudio, false);
  assert.ok(info.video);
});

test('motion is ignored when motion recording is off, doorbell presses still record', async () => {
  const { config } = await tempConfig({ RECORD_MOTION: 'false', DING_CLIP_SECONDS: '10' });
  const store = new EventStore(config.recordingsDir);
  await store.init();
  const camera = new DemoCamera({ connection: { answerDelayMs: 500, mediaDelayMs: 200 } });
  new CameraRecorder({ camera, store, config }).attach();
  camera.trigger('motion');
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(store.list().events.length, 0);
  camera.trigger('ding');
  await waitFor(() => store.list().events[0]?.status === 'complete', 30_000, 'clip to complete');
  assert.equal(store.list().events[0].kind, 'ding');
});

test('if the camera never sends video, the event is still saved with the reason, after one retry', async () => {
  const { config } = await tempConfig();
  const store = new EventStore(config.recordingsDir);
  await store.init();
  const camera = new DemoCamera({ connection: { neverAnswer: true } });
  new CameraRecorder({ camera, store, config, timing: { noVideoTimeoutMs: 1500, retryDelayMs: 200 } }).attach();
  camera.trigger('ding');
  await waitFor(() => store.list().events[0]?.status === 'failed', 15_000, 'event to be marked failed');
  const meta = store.list().events[0];
  assert.equal(camera.liveCalls, 2, 'retried once');
  assert.match(String(meta.error), /No video from the camera|did not start/);
  assert.equal(meta.kind, 'ding');
  assert.equal(meta.video, null);
});

test('a stream that drops part-way still keeps the video received so far', async () => {
  const { config } = await tempConfig({ DING_CLIP_SECONDS: '60' });
  const store = new EventStore(config.recordingsDir);
  await store.init();
  const camera = new DemoCamera({ connection: { answerDelayMs: 500, mediaDelayMs: 200, endAfterMs: 6000 } });
  new CameraRecorder({ camera, store, config }).attach();
  camera.trigger('ding');
  await waitFor(() => ['complete', 'failed'].includes(store.list().events[0]?.status), 30_000, 'clip to finish');
  const meta = store.list().events[0];
  assert.equal(meta.status, 'complete');
  assert.ok(meta.duration && meta.duration >= 3 && meta.duration <= 7, `duration ${meta.duration}`);
});

test('a clip interrupted by a crash or power cut is rescued on the next start', async () => {
  const { dir, config } = await tempConfig({ DING_CLIP_SECONDS: '60' });
  const store = new EventStore(config.recordingsDir);
  await store.init();
  const camera = new DemoCamera({ connection: { answerDelayMs: 300, mediaDelayMs: 100 } });
  const rec = new CameraRecorder({ camera, store, config }).attach();
  camera.trigger('ding');
  await waitFor(() => Boolean(store.list().events[0]?.firstFrameAt), 15_000, 'video to start');
  await new Promise((r) => setTimeout(r, 4500));
  // Freeze the disk as it is mid-recording, as if the power went off now.
  const crashed = `${dir}/crashed`;
  fs.cpSync(config.recordingsDir, crashed, { recursive: true });
  await rec.shutdown();

  const restarted = new EventStore(crashed);
  await restarted.init();
  const id = store.list().events[0].id;
  assert.equal(restarted.get(id)?.status, 'recording');
  await recoverIncomplete(restarted);
  const meta = restarted.get(id);
  assert.equal(meta?.status, 'complete', String(meta?.error));
  assert.ok(meta?.duration && meta.duration >= 2, `duration ${meta?.duration}`);
  assert.ok(meta?.thumb);
});
