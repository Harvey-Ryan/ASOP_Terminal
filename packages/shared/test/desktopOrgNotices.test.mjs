import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GAME_NOTICE_MAX, HANGOUT_STATIONS, gameNoticeLive, gameNoticeText, hangoutStation } from '../dist/index.js';

test('gameNoticeText makes text safe for the game: plain quotes and dashes, no emoji, no markup, one line', () => {
  assert.equal(gameNoticeText('  “Op” — 50% {now} <b>\n🚀 go…  '), '"Op" - 50 percent now b go...');
  assert.equal(gameNoticeText('Café à Levski'), 'Café à Levski');
  assert.equal(gameNoticeText('🚀🚀'), '');
  assert.equal(gameNoticeText(42), '');
  assert.equal(gameNoticeText('x'.repeat(200)).length, GAME_NOTICE_MAX);
});

test('hangoutStation accepts the listed station in any case, or a bare name only one station has', () => {
  assert.equal(hangoutStation('  levski   (nyx) '), 'Levski (Nyx)');
  assert.equal(hangoutStation('Grim hex'), 'Grim HEX (Stanton)');
  assert.equal(hangoutStation('Nyx Gateway'), null); // in Stanton and in Pyro
  assert.equal(hangoutStation('Nyx Gateway (Pyro)'), 'Nyx Gateway (Pyro)');
  assert.equal(hangoutStation('My Base'), null);
  assert.equal(hangoutStation(null), null);
  assert.equal(new Set(HANGOUT_STATIONS).size, HANGOUT_STATIONS.length);
});

test('gameNoticeLive is true only before the end time', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  assert.equal(gameNoticeLive('2026-12-11T12:00:01Z', now), true);
  assert.equal(gameNoticeLive(new Date(now), now), false);
  assert.equal(gameNoticeLive(null, now), false);
});
