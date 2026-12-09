// @ts-check
/**
 * Ring push alerts fail to decrypt when the `crypto-key` / `encryption` headers carry more than
 * `dh=` / `salt=` (e.g. `dh=...;p256ecdsa=...`, `salt=...;rs=4096`). @eneris/push-receiver cuts
 * them with a fixed slice(), which leaves junk behind. This wraps its decrypt() to pass only
 * the clean values.
 */
import { createRequire } from 'node:module';
import { log, errMsg } from './log.js';

/**
 * Value of `name` in a header-style param string such as `dh=AAA;p256ecdsa=BBB`.
 * @param {string} value
 * @param {string} name
 * @returns {string | undefined}
 */
export function parseWebPushParam(value, name) {
  return paramEntries(value).find(([k]) => k === name.toLowerCase())?.[1];
}

/**
 * @param {string} value
 * @returns {[string, string][]}  lower-cased name, value
 */
function paramEntries(value) {
  /** @type {[string, string][]} */
  const out = [];
  for (const part of String(value ?? '').split(/[;,]/)) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out.push([part.slice(0, i).trim().toLowerCase(), part.slice(i + 1).trim()]);
  }
  return out;
}

/** @param {string | undefined} v */
const byteLength = (v) => (v === undefined ? 0 : Buffer.from(v, 'base64url').length);

/**
 * @param {{ key: string, value: string }[] | undefined} appData
 * @param {string} key
 */
function describeItem(appData, key) {
  const item = appData?.find((i) => i.key === key);
  return item ? paramEntries(item.value).map(([k]) => k).join(',') || '(none)' : '(missing)';
}

/**
 * @param {{ appData?: { key: string, value: string }[] }} object
 * @returns {string}
 */
function describeMessage(object) {
  const appData = object?.appData;
  const dh = parseWebPushParam(appData?.find((i) => i.key === 'crypto-key')?.value ?? '', 'dh');
  const salt = parseWebPushParam(appData?.find((i) => i.key === 'encryption')?.value ?? '', 'salt');
  return `crypto-key params [${describeItem(appData, 'crypto-key')}] dh ${byteLength(dh)} bytes (expect 65); encryption params [${describeItem(appData, 'encryption')}] salt ${byteLength(salt)} bytes (expect 16)`;
}

const INSTALLED = Symbol.for('doorbell-recorder.pushDecryptFix');

/** Wrap push-receiver's decrypt so extra header params can't break it. Safe to call repeatedly. */
export function installPushDecryptFix() {
  /** @type {any} */
  let mod;
  try {
    mod = createRequire(import.meta.url)('@eneris/push-receiver/dist/utils/decrypt');
  } catch (e) {
    log.warn(`Ring push decrypt fix not installed: ${errMsg(e)}`);
    return;
  }
  const original = mod?.default;
  if (typeof original !== 'function' || original[INSTALLED]) return;

  /**
   * @param {{ appData?: { key: string, value: string }[] }} object
   * @param {unknown} keys
   */
  const wrapped = (object, keys) => {
    const appData = object?.appData;
    log.debug(`Ring push: ${describeMessage(object)}`);
    let fixed = object;
    if (appData) {
      fixed = {
        ...object,
        appData: appData.map((item) => {
          if (item.key === 'crypto-key') {
            const dh = parseWebPushParam(item.value, 'dh');
            return dh === undefined ? item : { ...item, value: `dh=${dh}` };
          }
          if (item.key === 'encryption') {
            const salt = parseWebPushParam(item.value, 'salt');
            return salt === undefined ? item : { ...item, value: `salt=${salt}` };
          }
          return item;
        }),
      };
    }
    try {
      return original(fixed, keys);
    } catch (e) {
      if (/crypto-key is missing|salt is missing/.test(errMsg(e))) throw e;
      log.warn(`Ring push alert could not be decrypted (${errMsg(e)}); ${describeMessage(object)}`);
      // push-receiver's client.js drops (rather than re-throws) only errors containing this exact phrase.
      throw new Error('Ring push: Unsupported state or unable to authenticate data', { cause: e });
    }
  };
  wrapped[INSTALLED] = true;
  mod.default = wrapped;
}
