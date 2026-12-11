import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { cleanModelList, desktopModelsOn, modelBucketFrom, modelKey, presignModelGet } from '../dist/index.js';

const crypto = {
  hmac: (key, data) => createHmac('sha256', key).update(data).digest(),
  sha256Hex: (data) => createHash('sha256').update(data).digest('hex'),
};

test('modelKey: kinds, names that are never paths', () => {
  assert.equal(modelKey('ship', 'drak_cutlass_black'), 'models/ships/drak_cutlass_black.thm');
  assert.equal(modelKey('parts', 'drak_cutlass_black'), 'models/ships/drak_cutlass_black.parts.json');
  assert.equal(modelKey('pilot', 'pilot'), 'models/pilot/pilot.glb');
  assert.equal(modelKey('item', 'm_cds_helmet_01'), 'models/pilot/items/m_cds_helmet_01.glb');
  assert.equal(modelKey('rig', 'pilot_body'), 'models/pilot/rig/pilot_body.glb');
  assert.equal(modelKey('gear', 'behr_rifle'), 'models/gear/behr_rifle.glb');
  for (const [k, n] of [
    ['ship', '../x'],
    ['ship', 'DRAK'],
    ['ship', 'a'.repeat(81)],
    ['pilot', 'other'],
    ['toString', 'x'],
    ['nope', 'x'],
  ])
    assert.equal(modelKey(k, n), null, `${k}/${n}`);
});

test('the switch needs the bucket too', () => {
  const bucket = {
    MODELS_BUCKET: 'b',
    MODELS_ENDPOINT: 'https://storage.example',
    MODELS_ACCESS_KEY_ID: 'id',
    MODELS_SECRET_ACCESS_KEY: 's',
  };
  assert.equal(desktopModelsOn({ DESKTOP_MODELS: 'on' }), false);
  assert.equal(desktopModelsOn(bucket), false);
  assert.equal(desktopModelsOn({ ...bucket, DESKTOP_MODELS: 'on' }), true);
  assert.equal(modelBucketFrom({ ...bucket, MODELS_ENDPOINT: 'http://x' }), null);
  assert.equal(modelBucketFrom(bucket).region, 'auto');
});

test('cleanModelList keeps only good names and size-hash values', () => {
  const list = cleanModelList({
    v: 1,
    ships: { drak_cutlass_black: '123-0123456789abcdef', '../x': '1-0123456789abcdef', bad: 'nope' },
    pilot: '9-0123456789abcdef',
    items: [],
  });
  assert.deepEqual(list, {
    v: 1,
    ships: { drak_cutlass_black: '123-0123456789abcdef' },
    parts: {},
    pilot: '9-0123456789abcdef',
    items: {},
    rig: {},
    gear: {},
  });
  assert.equal(cleanModelList({ v: 2 }), null);
  assert.equal(cleanModelList(null), null);
});

test("presignModelGet matches AWS's documented query-string example", () => {
  // docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
  const url = presignModelGet(
    {
      bucket: 'examplebucket',
      endpoint: 'https://s3.amazonaws.com',
      region: 'us-east-1',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      pathStyle: false,
    },
    'test.txt',
    new Date('2013-05-24T00:00:00Z'),
    86400,
    crypto,
  );
  assert.ok(url.startsWith('https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256'));
  assert.ok(url.endsWith('X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404'), url);
});

test('presignModelGet path style puts the bucket in the path', () => {
  const url = presignModelGet(
    {
      bucket: 'b',
      endpoint: 'https://s.example',
      region: 'auto',
      accessKeyId: 'i',
      secretAccessKey: 's',
      pathStyle: true,
    },
    'models/ships/x.thm',
    new Date('2026-12-11T00:00:00Z'),
    300,
    crypto,
  );
  assert.ok(url.startsWith('https://s.example/b/models/ships/x.thm?'));
  assert.ok(url.includes('X-Amz-Expires=300'));
});
