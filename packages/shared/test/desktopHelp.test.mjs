import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HELP_CALL_MS,
  HELP_CLOSED_SHOW_MS,
  cleanHelpBody,
  createHelpLimiter,
  desktopHelpOn,
  helpCallListed,
  helpCallOpen,
  helpVitals,
} from '../dist/index.js';

test('help calls are off unless DESKTOP_HELP=on', () => {
  assert.equal(desktopHelpOn({}), false);
  assert.equal(desktopHelpOn({ DESKTOP_HELP: 'true' }), false);
  assert.equal(desktopHelpOn({ DESKTOP_HELP: 'on' }), true);
});

test('a body keeps only the fields sent, each cleaned; bad values are emptied, never refused', () => {
  assert.deepEqual(cleanHelpBody({}), {});
  assert.equal(cleanHelpBody(null), null);
  assert.equal(cleanHelpBody([1]), null);
  assert.deepEqual(
    cleanHelpBody({
      kind: ' Medic ',
      system: 'pyro',
      place: '  Ruin   Station <b> ',
      ship: 'x'.repeat(80),
      seenMinutes: 5,
      handle: 'Toad_42',
      shard: 'pub_use1b_7',
      extra: 'dropped',
    }),
    {
      kind: 'medic',
      system: 'Pyro',
      place: 'Ruin Station b',
      ship: 'x'.repeat(60),
      seenMinutes: 5,
      handle: 'Toad_42',
      shard: 'pub_use1b_7',
    },
  );
  assert.deepEqual(
    cleanHelpBody({ kind: 'taxi', system: 'Hurston', seenMinutes: -1, handle: 'has space', shard: '10.0.0.1:64090' }),
    { kind: '', system: '', seenMinutes: null, handle: null, shard: null },
  );
});

test('vitals: health, oxygen and fuel only, whole per cent 0-100', () => {
  assert.deepEqual(helpVitals({ health: 41.6, oxygen: 0, fuel: 100, hull: 50, money: 9 }), {
    health: 42,
    oxygen: 0,
    fuel: 100,
  });
  assert.equal(helpVitals({ health: 101, oxygen: -1, fuel: NaN }), null);
  assert.equal(helpVitals('80'), null);
  assert.equal(helpVitals([50]), null);
});

test('a call is open for 30 minutes and listed 15 more after it closes', () => {
  const openedAt = new Date('2026-12-11T12:00:00Z');
  const t = openedAt.getTime();
  assert.equal(helpCallOpen({ openedAt, closedAt: null }, t + HELP_CALL_MS - 1), true);
  assert.equal(helpCallOpen({ openedAt, closedAt: null }, t + HELP_CALL_MS), false);
  assert.equal(helpCallListed({ openedAt, closedAt: null }, t + HELP_CALL_MS), false);
  const closedAt = new Date(t + 60_000);
  assert.equal(helpCallOpen({ openedAt, closedAt }, t + 61_000), false);
  assert.equal(helpCallListed({ openedAt, closedAt }, closedAt.getTime() + HELP_CLOSED_SHOW_MS - 1), true);
  assert.equal(helpCallListed({ openedAt, closedAt }, closedAt.getTime() + HELP_CLOSED_SHOW_MS), false);
});

test('the limiter counts tries in a sliding window per key', () => {
  const l = createHelpLimiter();
  assert.equal(l.allow('a', [2, 1000], 0), true);
  assert.equal(l.allow('a', [2, 1000], 10), true);
  assert.equal(l.allow('a', [2, 1000], 20), false);
  assert.equal(l.allow('b', [2, 1000], 20), true);
  assert.equal(l.allow('a', [2, 1000], 1001), true);
});
