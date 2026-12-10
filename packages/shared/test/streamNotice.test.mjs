import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STREAM_NOTICE_KINDS, streamNotice } from '../dist/index.js';

test('a notice names the kinds of what changed, sorted and once each', () => {
  assert.equal(
    streamNotice(['loot-guild:1', 'events-guild:1', 'loot-guild:2']),
    '{"refetch":true,"kinds":["events","loot"]}',
  );
  assert.equal(streamNotice(['events-guild:9']), '{"refetch":true,"kinds":["events"]}');
});

test('topics with no known kind give an empty list (apps refetch everything)', () => {
  assert.equal(streamNotice(['something-else:1']), '{"refetch":true,"kinds":[]}');
  assert.equal(streamNotice([]), '{"refetch":true,"kinds":[]}');
});

test('every kind is reachable from a topic', () => {
  const seen = JSON.parse(streamNotice(['loot-guild:1', 'events-guild:1'])).kinds;
  assert.deepEqual([...seen].sort(), [...STREAM_NOTICE_KINDS].sort());
});
