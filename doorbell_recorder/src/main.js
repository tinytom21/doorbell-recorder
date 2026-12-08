// @ts-check
import fsp from 'node:fs/promises';
import { loadConfig } from './config.js';
import { log, setDebug, errMsg } from './log.js';
import { setMediaTools, run } from './media.js';
import { EventStore } from './store.js';
import { CameraRecorder, recoverIncomplete } from './recorder.js';
import { RingConnection } from './ring.js';
import { DemoConnection } from './demo.js';
import { createWebServer } from './web.js';

const config = loadConfig();
setDebug(config.debug);
setMediaTools(config.ffmpegPath, config.ffprobePath);

const ffmpegCheck = await run(config.ffmpegPath, ['-hide_banner', '-version'], 10_000);
if (ffmpegCheck.code !== 0) {
  log.error(`ffmpeg was not found (${config.ffmpegPath}). It is needed to save video.`);
  process.exit(1);
}

await fsp.mkdir(config.dataDir, { recursive: true });
const store = new EventStore(config.recordingsDir);
await store.init();
await recoverIncomplete(store);

const cleanupOptions = {
  retentionDays: config.retentionDays,
  maxBytes: config.maxStorageBytes,
  minFreeBytes: config.minFreeBytes,
};
let cleaning = false;
async function cleanup() {
  if (cleaning) return;
  cleaning = true;
  try {
    await store.cleanup(cleanupOptions);
  } catch (e) {
    log.error(`Cleanup failed: ${errMsg(e)}`);
  } finally {
    cleaning = false;
  }
}

const ring = config.demo ? new DemoConnection(config) : new RingConnection(config);

/** @type {Map<number, CameraRecorder>} */
const recorders = new Map();
ring.on('cameras', (/** @type {any[]} */ cameras) => {
  const ids = new Set(cameras.map((c) => c.id));
  for (const [id, rec] of recorders) {
    if (!ids.has(id) || rec.camera !== cameras.find((c) => c.id === id)) {
      rec.shutdown().catch(() => {});
      recorders.delete(id);
    }
  }
  for (const camera of cameras) {
    if (recorders.has(camera.id)) continue;
    recorders.set(camera.id, new CameraRecorder({ camera, store, config, onClipDone: () => cleanup() }).attach());
  }
});

const web = createWebServer({
  config,
  store,
  ring,
  recorders,
  demoCamera: ring instanceof DemoConnection ? ring.camera : null,
});
const port = await web.listen(config.port);
log.info(`Doorbell Recorder ${config.demo ? '(demo) ' : ''}is running. History page on port ${port}.`);
log.info(
  `Saving to ${config.recordingsDir}: doorbell ${config.dingClipSeconds}s, ` +
    `motion ${config.recordMotion ? `${config.motionClipSeconds}s` : 'off'}, ` +
    `audio ${config.recordAudio ? 'on' : 'off'}, keeping ${config.retentionDays} days / ${(config.maxStorageBytes / 1024 ** 3).toFixed(0)} GB`,
);

await ring.start();
setTimeout(cleanup, 15_000);
setInterval(cleanup, 60 * 60_000);

let stopping = false;
async function shutdown(/** @type {string} */ signal) {
  if (stopping) return;
  stopping = true;
  log.info(`${signal}: finishing any recording and stopping…`);
  await Promise.all([...recorders.values()].map((r) => r.shutdown(15_000)));
  await ring.stop().catch(() => {});
  await web.close();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => log.error(`Unhandled problem: ${errMsg(e)}`));
