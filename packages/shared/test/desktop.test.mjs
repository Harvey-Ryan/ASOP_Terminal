import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BLUEPRINT_EPOCH_MS,
  blueprintChangeWins,
  blueprintNameKey,
  cleanAppVersion,
  cleanBlueprintChange,
  cleanDeviceLabel,
  collapseBlueprintChanges,
  eventAlertVersion,
  isBatchId,
  isOverlayAlertId,
  normalizeUserCode,
  overlayAlertId,
  parseScopes,
  userCodeFrom,
  USER_CODE_ALPHABET,
} from '../dist/index.js';

test('sign-in codes', () => {
  const code = userCodeFrom(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]));
  assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  for (const c of code.replace('-', '')) assert.ok(USER_CODE_ALPHABET.includes(c));
  // No look-alikes in the alphabet.
  for (const c of 'O0I1L5S2Z') assert.ok(!USER_CODE_ALPHABET.includes(c), c);
  assert.equal(normalizeUserCode(' abcd efgh '), 'ABCD-EFGH');
  assert.equal(normalizeUserCode('ABCD-EFGH'), 'ABCD-EFGH');
  assert.equal(normalizeUserCode('ABCD-EFG0'), null);
  assert.equal(normalizeUserCode('ABC'), null);
  assert.equal(normalizeUserCode(42), null);
  assert.throws(() => userCodeFrom(new Uint8Array(4)));
});

test('device labels, versions and scopes', () => {
  assert.equal(cleanDeviceLabel('  Gaming PC\u0007 '), 'Gaming PC');
  assert.equal(cleanDeviceLabel(''), 'Desktop app');
  assert.equal(cleanDeviceLabel('x'.repeat(100)).length, 60);
  assert.equal(cleanAppVersion('3.1.0'), '3.1.0');
  assert.equal(cleanAppVersion('3.1.0 <script>'), null);
  assert.deepEqual(parseScopes('["blueprints:read","admin","alerts:read"]'), ['blueprints:read', 'alerts:read']);
  assert.deepEqual(parseScopes('not json'), []);
});

test('blueprint names match however they were typed', () => {
  assert.equal(blueprintNameKey('  Arrowhead   “Sniper”  Rifle '), 'arrowhead "sniper" rifle');
  assert.equal(blueprintNameKey('Kastak’s'), blueprintNameKey("KASTAK'S"));
});

const now = Date.UTC(2026, 10, 1);
const row = (over = {}) => ({
  name: 'P4-AR Rifle',
  owned: true,
  changedAt: '2026-10-01T12:00:00Z',
  source: 'LOG',
  channel: 'LIVE',
  ...over,
});

test('uploaded rows are checked', () => {
  const ok = cleanBlueprintChange(row(), now);
  assert.equal(ok.nameKey, 'p4-ar rifle');
  assert.equal(ok.changedAt.toISOString(), '2026-10-01T12:00:00.000Z');
  assert.equal(cleanBlueprintChange(row({ changedAt: '2026-10-01T12:00:00' }), now).error, 'changedAt');
  assert.equal(
    cleanBlueprintChange(row({ changedAt: '2026-10-01T14:00:00+02:00' }), now).changedAt.toISOString(),
    ok.changedAt.toISOString(),
  );
  assert.ok(cleanBlueprintChange(row({ changedAt: new Date(BLUEPRINT_EPOCH_MS - 1).toISOString() }), now).error);
  assert.equal(cleanBlueprintChange(row({ changedAt: '2027-01-01T00:00:00Z' }), now).changedAt.getTime(), now);
  assert.equal(cleanBlueprintChange(row({ channel: 'PTU' }), now).error, 'channel');
  assert.equal(cleanBlueprintChange(row({ source: 'BOT' }), now).error, 'source');
  assert.equal(cleanBlueprintChange(row({ owned: 'yes' }), now).error, 'owned');
  assert.equal(cleanBlueprintChange(row({ name: '' }), now).error, 'name');
  assert.equal(cleanBlueprintChange(null, now).error, 'not an object');
});

test('the newest change wins, then MANUAL over LOG over IMPORT', () => {
  const t = (iso) => new Date(iso);
  const stored = { changedAt: t('2026-10-01T12:00:00Z'), source: 'LOG', owned: true };
  assert.equal(blueprintChangeWins({ ...stored, changedAt: t('2026-10-02T00:00:00Z'), owned: false }, stored), true);
  assert.equal(blueprintChangeWins({ ...stored, changedAt: t('2026-09-01T00:00:00Z'), owned: false }, stored), false);
  assert.equal(blueprintChangeWins({ ...stored, source: 'MANUAL', owned: false }, stored), true);
  assert.equal(blueprintChangeWins({ ...stored, source: 'IMPORT', owned: false }, stored), false);
  assert.equal(blueprintChangeWins(stored, stored), false);
  assert.equal(blueprintChangeWins(stored, null), true);
});

test('one upload keeps one winner per blueprint, whatever the order', () => {
  const a = cleanBlueprintChange(row({ changedAt: '2026-10-01T12:00:00Z', owned: true }), now);
  const b = cleanBlueprintChange(row({ name: 'p4-ar  rifle', changedAt: '2026-10-03T12:00:00Z', owned: false }), now);
  const c = cleanBlueprintChange(row({ name: 'Other' }), now);
  for (const order of [
    [a, b, c],
    [c, b, a],
  ]) {
    const out = collapseBlueprintChanges(order);
    assert.equal(out.length, 2);
    assert.equal(out.find((r) => r.nameKey === 'p4-ar rifle').owned, false);
  }
});

test('batch ids and alert ids', () => {
  assert.equal(isBatchId('1b4e28ba-2fa1-11d2-883f-0016d3cca427'), true);
  assert.equal(isBatchId('batch-1'), false);
  const start = new Date('2026-11-01T20:00:00Z');
  // A one-minute nudge keeps the alert; a real move makes a new one.
  assert.equal(eventAlertVersion(start), eventAlertVersion(new Date(start.getTime() + 60_000)));
  assert.notEqual(eventAlertVersion(start), eventAlertVersion(new Date(start.getTime() + 30 * 60_000)));
  const id = overlayAlertId('event.starting', 'evt1', eventAlertVersion(start));
  assert.equal(isOverlayAlertId(id), true);
  assert.equal(isOverlayAlertId('other:evt1:1'), false);
  assert.equal(isOverlayAlertId('loot.open:x'), false);
});
