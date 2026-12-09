// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { parseWebPushParam, installPushDecryptFix } from '../src/push-decrypt-fix.js';

const require = createRequire(import.meta.url);
const mod = require('@eneris/push-receiver/dist/utils/decrypt');
const original = mod.default;
const httpEce = require('http_ece');

test('parseWebPushParam', () => {
  assert.equal(parseWebPushParam('dh=AAA', 'dh'), 'AAA');
  assert.equal(parseWebPushParam('dh=AAA;p256ecdsa=BBB', 'dh'), 'AAA');
  assert.equal(parseWebPushParam('p256ecdsa=BBB;dh=AAA', 'dh'), 'AAA');
  assert.equal(parseWebPushParam('p256ecdsa=BBB;dh=AAA', 'P256ECDSA'), 'BBB');
  assert.equal(parseWebPushParam('  dh = AAA ;  rs=4096 ', 'dh'), 'AAA');
  assert.equal(parseWebPushParam('salt=CCC, rs=4096', 'rs'), '4096');
  assert.equal(parseWebPushParam('salt=CCC, rs=4096', 'salt'), 'CCC');
  assert.equal(parseWebPushParam('dh=AA==;p256ecdsa=BB=', 'dh'), 'AA==');
  assert.equal(parseWebPushParam('dh=AA==;p256ecdsa=BB=', 'p256ecdsa'), 'BB=');
  assert.equal(parseWebPushParam('p256ecdsa=BBB', 'dh'), undefined);
  assert.equal(parseWebPushParam('', 'dh'), undefined);
});

/** Encrypt like a web-push sender; returns what push-receiver would hand to decrypt(). */
function makeMessage(payload, extended) {
  const receiver = crypto.createECDH('prime256v1');
  receiver.generateKeys();
  const sender = crypto.createECDH('prime256v1');
  sender.generateKeys();
  const authSecret = crypto.randomBytes(16);
  const salt = crypto.randomBytes(16);
  const rawData = httpEce.encrypt(Buffer.from(JSON.stringify(payload)), {
    version: 'aesgcm',
    privateKey: sender,
    dh: receiver.getPublicKey().toString('base64url'),
    salt: salt.toString('base64url'),
    authSecret: authSecret.toString('base64url'),
  });
  const dh = sender.getPublicKey().toString('base64url');
  const saltB64 = salt.toString('base64url');
  const object = {
    appData: [
      { key: 'crypto-key', value: extended ? `dh=${dh};p256ecdsa=${dh}` : `dh=${dh}` },
      { key: 'encryption', value: extended ? `salt=${saltB64};rs=4096` : `salt=${saltB64}` },
    ],
    rawData,
  };
  const keys = {
    privateKey: receiver.getPrivateKey().toString('base64'),
    authSecret: authSecret.toString('base64'),
  };
  return { object, keys };
}

test('wrapped decrypt handles plain and extended headers; original fails on extended', () => {
  installPushDecryptFix();
  installPushDecryptFix();
  const wrapped = mod.default;
  assert.notEqual(wrapped, original);
  assert.equal(typeof wrapped, 'function');

  const payload = { data: { ding: 'yes', n: 1 } };
  for (const extended of [false, true]) {
    const { object, keys } = makeMessage(payload, extended);
    const before = JSON.stringify(object.appData);
    assert.deepEqual(wrapped(object, keys), payload);
    assert.equal(JSON.stringify(object.appData), before, 'caller data not mutated');
  }

  const plain = makeMessage(payload, false);
  assert.deepEqual(original(plain.object, plain.keys), payload);
  const ext = makeMessage(payload, true);
  assert.throws(() => original(ext.object, ext.keys));
});

test('wrapped decrypt turns failures into a droppable error', () => {
  installPushDecryptFix();
  const { object, keys } = makeMessage({ a: 1 }, true);
  const other = makeMessage({ a: 1 }, true).keys;
  assert.throws(
    () => mod.default(object, { ...keys, authSecret: other.authSecret }),
    (e) => e.message.includes('Unsupported state or unable to authenticate data') && e.cause instanceof Error,
  );
});
