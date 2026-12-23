import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePttChannelIds, pttBusy, pttReason, pttReleaseAt } from '../dist/index.js';

const rules = { autoEnabled: true, threshold: 10, channelIds: ['1'], eventVcs: false };
const ch = (o = {}) => ({ channelId: '1', people: 0, locked: false, event: null, ...o });

test('switches on at the threshold and off two below it, without flapping', () => {
  let on = false;
  const seen = [];
  for (const people of [8, 9, 10, 9, 10, 9, 8, 9, 10]) seen.push((on = pttBusy(people, 10, on)));
  assert.deepEqual(seen, [false, false, true, true, true, true, false, false, true]);
});

test('the smallest thresholds still switch off with one person left', () => {
  assert.equal(pttReleaseAt(2), 1);
  assert.equal(pttReleaseAt(3), 1);
  assert.equal(pttBusy(2, 2, true), true);
  assert.equal(pttBusy(1, 2, true), false);
});

test('only chosen channels, and event channels when the server asked for them', () => {
  assert.equal(pttReason(rules, ch({ people: 10 })), 'busy');
  assert.equal(pttReason(rules, ch({ channelId: '2', people: 50 })), null);
  const event = { ptt: false };
  assert.equal(pttReason(rules, ch({ channelId: '2', people: 50, event })), null);
  assert.equal(pttReason({ ...rules, eventVcs: true }, ch({ channelId: '2', people: 50, event })), 'busy');
  assert.equal(pttReason({ ...rules, eventVcs: true }, ch({ channelId: '2', people: 50 })), null);
});

test("an event's switch works at any size, with the automatic setting off", () => {
  const off = { ...rules, autoEnabled: false };
  assert.equal(pttReason(off, ch({ event: { ptt: true } })), 'event');
  assert.equal(pttReason(off, ch({ people: 99, locked: true })), null);
});

test('stored channel ids: bad JSON and bad ids are dropped', () => {
  assert.deepEqual(parsePttChannelIds('["123456",7,"x","../1"]'), ['123456']);
  assert.deepEqual(parsePttChannelIds('nope'), []);
  assert.deepEqual(parsePttChannelIds(null), []);
});
