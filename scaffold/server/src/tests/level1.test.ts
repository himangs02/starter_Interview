import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { config } from '../config.js';
import {
  parsePigeonSignatureHeader,
  processPigeonWebhook,
  verifyPigeonWebhook,
} from '../services/webhooks.js';

function sign(raw: string, tsSec: number, secret = config.pigeon.webhookSecret): string {
  const v1 = crypto
    .createHmac('sha256', secret)
    .update(`${tsSec}.${raw}`)
    .digest('hex');
  return `t=${tsSec},v1=${v1}`;
}

test('parsePigeonSignatureHeader handles valid and malformed headers', () => {
  assert.equal(parsePigeonSignatureHeader(undefined), null);
  assert.equal(parsePigeonSignatureHeader('t=abc,v1=' + '0'.repeat(64)), null);
  assert.equal(parsePigeonSignatureHeader('t=1700000000,v1=short'), null);
  const parsed = parsePigeonSignatureHeader(`t=1700000000, v1=${'a'.repeat(64)}`);
  assert.deepEqual(parsed, { timestampSec: 1700000000, v1Hex: 'a'.repeat(64) });
});

test('verifyPigeonWebhook enforces HMAC over raw bytes and 300s window', () => {
  const now = 1_700_000_000;
  const raw = Buffer.from('{"id":"evt_1","type":"message.inbound"}', 'utf8');

  assert.equal(verifyPigeonWebhook(raw, undefined, now).valid, false);
  assert.equal(verifyPigeonWebhook(raw, sign(raw.toString('utf8'), now, 'wrong'), now).reason, 'bad_signature');
  assert.equal(verifyPigeonWebhook(raw, sign(raw.toString('utf8') + ' ', now), now).reason, 'bad_signature');
  assert.equal(verifyPigeonWebhook(raw, sign(raw.toString('utf8'), now - 301), now).reason, 'stale_timestamp');
  assert.equal(verifyPigeonWebhook(raw, sign(raw.toString('utf8'), now + 301), now).reason, 'stale_timestamp');
  assert.equal(verifyPigeonWebhook(raw, sign(raw.toString('utf8'), now - 300), now).valid, true);
  assert.equal(verifyPigeonWebhook(raw, sign(raw.toString('utf8'), now), now).valid, true);
});

test('processPigeonWebhook rejects invalid signature (401), invalid JSON (400), and ignores unknown workspace/type (200)', async () => {
  const now = Math.floor(Date.now() / 1000);

  // Bad signature with malformed JSON must still be 401
  const badSig = await processPigeonWebhook(Buffer.from('{not-json'), 't=1,v1=' + '0'.repeat(64));
  assert.equal(badSig.status, 401);

  // Valid signature with malformed JSON must be 400
  const badJsonRaw = '{not-json';
  const badJson = await processPigeonWebhook(Buffer.from(badJsonRaw), sign(badJsonRaw, now));
  assert.equal(badJson.status, 400);

  // Valid signature with unknown workspace must be 200
  const unkWsRaw = JSON.stringify({
    id: 'evt_unk_ws',
    type: 'message.inbound',
    workspace: 'ws_does_not_exist',
    occurred_at: new Date().toISOString(),
    data: { message_id: 'pmsg_1', from: '+100', text: 'hi' },
  });
  const unkWs = await processPigeonWebhook(Buffer.from(unkWsRaw), sign(unkWsRaw, now));
  assert.equal(unkWs.status, 200);
});
