import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { LarkEventVerifier, LarkSignatureError } from '../src/lark/events.js';
import { Logger } from '../src/utils/log.js';

const silent = new Logger('error');

function encryptPayload(payload: unknown, encryptKey: string): string {
  const key = createHash('sha256').update(encryptKey).digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  const plain = Buffer.from(JSON.stringify(payload), 'utf8');
  return Buffer.concat([iv, cipher.update(plain), cipher.final()]).toString('base64');
}

function signedHeaders(rawBody: Buffer, encryptKey: string, timestamp = '1700000000') {
  const nonce = 'nonce-123';
  const signature = createHash('sha256')
    .update(timestamp + nonce + encryptKey)
    .update(rawBody)
    .digest('hex');
  return {
    'x-lark-request-timestamp': timestamp,
    'x-lark-request-nonce': nonce,
    'x-lark-signature': signature,
  };
}

const event = {
  schema: '2.0',
  header: {
    event_id: 'evt_1',
    event_type: 'im.message.receive_v1',
    token: 'verify-token',
  },
  event: { message: { message_id: 'om_1' } },
};

test('verifies signed and encrypted event', () => {
  const encryptKey = 'encrypt-key';
  const verifier = new LarkEventVerifier({
    encryptKey,
    verificationToken: 'verify-token',
    maxAgeSec: 0,
    logger: silent,
  });
  const encrypted = encryptPayload(event, encryptKey);
  const raw = Buffer.from(JSON.stringify({ encrypt: encrypted }), 'utf8');
  const verified = verifier.verify(raw, signedHeaders(raw, encryptKey));
  assert.equal(verified.kind, 'event');
  if (verified.kind === 'event') {
    assert.equal(verified.eventId, 'evt_1');
    assert.equal(verified.eventType, 'im.message.receive_v1');
    assert.deepEqual(verified.payload.header?.token, 'verify-token');
  }
});

test('verifies encrypted url challenge', () => {
  const encryptKey = 'encrypt-key';
  const verifier = new LarkEventVerifier({
    encryptKey,
    verificationToken: 'verify-token',
    maxAgeSec: 0,
    logger: silent,
  });
  const encrypted = encryptPayload(
    { challenge: 'abc-123', type: 'url_verification', token: 'verify-token' },
    encryptKey,
  );
  const raw = Buffer.from(JSON.stringify({ encrypt: encrypted }), 'utf8');
  const verified = verifier.verify(raw, signedHeaders(raw, encryptKey));
  assert.equal(verified.kind, 'challenge');
  if (verified.kind === 'challenge') assert.equal(verified.challenge, 'abc-123');
});

test('rejects bad signature', () => {
  const encryptKey = 'encrypt-key';
  const verifier = new LarkEventVerifier({ encryptKey, maxAgeSec: 0, logger: silent });
  const raw = Buffer.from(JSON.stringify({ challenge: 'x', type: 'url_verification' }), 'utf8');
  const headers = { ...signedHeaders(raw, encryptKey), 'x-lark-signature': 'deadbeef' };
  assert.throws(() => verifier.verify(raw, headers), LarkSignatureError);
});

test('rejects wrong verification token', () => {
  const verifier = new LarkEventVerifier({
    verificationToken: 'expected',
    logger: silent,
  });
  const raw = Buffer.from(
    JSON.stringify({ type: 'url_verification', challenge: 'x', token: 'wrong' }),
    'utf8',
  );
  assert.throws(() => verifier.verify(raw, {}), LarkSignatureError);
});

test('plain json challenge with token', () => {
  const verifier = new LarkEventVerifier({ verificationToken: 't', logger: silent });
  const raw = Buffer.from(
    JSON.stringify({ type: 'url_verification', challenge: 'challenge-1', token: 't' }),
    'utf8',
  );
  const verified = verifier.verify(raw, {});
  assert.equal(verified.kind, 'challenge');
  if (verified.kind === 'challenge') assert.equal(verified.challenge, 'challenge-1');
});

test('verifies v2 card.action.trigger event and legacy flat card callback', () => {
  const verifier = new LarkEventVerifier({
    verificationToken: 'verify-token',
    logger: silent,
  });
  const v2 = {
    schema: '2.0',
    header: {
      event_id: 'evt_card',
      event_type: 'card.action.trigger',
      token: 'verify-token',
    },
    event: {
      operator: { open_id: 'ou_user' },
      action: { tag: 'button', value: { card_id: 'c1' } },
      context: { open_message_id: 'om_1', open_chat_id: 'oc_1' },
    },
  };
  const verified = verifier.verify(Buffer.from(JSON.stringify(v2)), {});
  assert.equal(verified.kind, 'event');
  if (verified.kind === 'event') {
    assert.equal(verified.eventType, 'card.action.trigger');
    assert.equal(verified.eventId, 'evt_card');
  }

  const legacy = {
    token: 'verify-token',
    open_id: 'ou_user',
    open_message_id: 'om_old',
    open_chat_id: 'oc_old',
    action: { tag: 'button', value: { action: 'refresh' } },
  };
  const verifiedLegacy = verifier.verify(Buffer.from(JSON.stringify(legacy)), {});
  assert.equal(verifiedLegacy.kind, 'event');
  if (verifiedLegacy.kind === 'event') {
    assert.equal(verifiedLegacy.eventType, 'card.action.trigger');
    assert.equal(verifiedLegacy.payload.token, 'verify-token');
  }
});
