import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanPartnerInput,
  cleanProposal,
  cleanWebhookUrl,
  isBlockedAddress,
  parsePartnerScopes,
  partnerApiOn,
  partnerEventStatus,
  partnerSignupStatus,
  partnerSignupsOpen,
} from '../dist/index.js';

test('the Partner API is off unless PARTNER_API_ENABLED=on', () => {
  assert.equal(partnerApiOn({}), false);
  assert.equal(partnerApiOn({ PARTNER_API_ENABLED: 'true' }), false);
  assert.equal(partnerApiOn({ PARTNER_API_ENABLED: 'on' }), true);
});

test('scopes: unknown dropped, repeats dropped, bad JSON is none', () => {
  assert.deepEqual(parsePartnerScopes('["events:read","nope","events:read","roster:write"]'), [
    'events:read',
    'roster:write',
  ]);
  assert.deepEqual(parsePartnerScopes('not json'), []);
  assert.deepEqual(parsePartnerScopes({}), []);
});

test('event status for partners', () => {
  const now = Date.parse('2026-12-20T20:00:00Z');
  const at = (min) => new Date(now + min * 60_000);
  assert.equal(partnerEventStatus({ startTime: at(60), status: 'PENDING' }, now), 'scheduled');
  assert.equal(partnerEventStatus({ startTime: at(5), status: 'PENDING' }, now), 'scheduled');
  assert.equal(partnerEventStatus({ startTime: at(-5), status: 'PENDING' }, now), 'live');
  assert.equal(partnerEventStatus({ startTime: at(-5), status: 'ACTIVE' }, now), 'live');
  assert.equal(partnerEventStatus({ startTime: at(-120), endTime: at(-60), status: 'ACTIVE' }, now), 'ended');
  assert.equal(partnerEventStatus({ startTime: at(60), status: 'CANCELLED' }, now), 'cancelled');
  assert.equal(partnerEventStatus({ startTime: at(-60), status: 'COMPLETED' }, now), 'ended');
});

test('sign-ups are open only while an event is pending or active', () => {
  assert.equal(partnerSignupsOpen('PENDING'), true);
  assert.equal(partnerSignupsOpen('ACTIVE'), true);
  for (const s of ['ENDED', 'COMPLETED', 'CANCELLED']) assert.equal(partnerSignupsOpen(s), false);
});

test('roster status: maybe, waitlisted without a role, else confirmed', () => {
  assert.equal(partnerSignupStatus({ tentative: true, role: null }, false), 'maybe');
  assert.equal(partnerSignupStatus({ tentative: false, role: null }, true), 'waitlisted');
  assert.equal(partnerSignupStatus({ tentative: false, role: 'pilot' }, true), 'confirmed');
  assert.equal(partnerSignupStatus({ tentative: false, role: null }, false), 'confirmed');
});

test('partner details', () => {
  assert.deepEqual(cleanPartnerInput({ name: ' Toad ', tag: 'TOAD', shareMode: 'auto' }).value, {
    name: 'Toad',
    tag: 'TOAD',
    discordGuildId: null,
    shareMode: 'AUTO',
  });
  assert.match(cleanPartnerInput({ name: 'x', tag: 'has space' }).error, /tag/);
  assert.match(cleanPartnerInput({ name: '', tag: 'T' }).error, /name/);
  assert.match(cleanPartnerInput({ name: 'x', tag: 'T', discordGuildId: '12' }).error, /discordGuildId/);
  assert.match(cleanPartnerInput({ name: 'x', tag: 'T', shareMode: 'all' }).error, /shareMode/);
  // Partial: only what was sent.
  assert.deepEqual(cleanPartnerInput({ shareMode: 'pick' }, true).value, { shareMode: 'PICK' });
  assert.deepEqual(cleanPartnerInput({ discordGuildId: null }, true).value, { discordGuildId: null });
});

test('proposals', () => {
  const now = Date.parse('2026-12-20T20:00:00Z');
  const start = new Date(now + 86_400_000).toISOString();
  const ok = cleanProposal({ name: ' Hathor ', startTime: start, roles: [{ name: 'Miner', slots: 4 }] }, now);
  assert.equal(ok.value.name, 'Hathor');
  assert.deepEqual(ok.value.roles, [{ name: 'Miner', count: 4 }]);
  assert.equal(ok.value.endTime, null);
  assert.match(cleanProposal({ name: 'x', startTime: new Date(now - 1).toISOString() }, now).error, /future/);
  assert.match(cleanProposal({ name: 'x', startTime: 'soon' }, now).error, /startTime/);
  assert.match(cleanProposal({ name: 'x', startTime: start, endTime: start }, now).error, /after/);
  assert.match(cleanProposal({ name: 'x', startTime: start, roles: [{ name: 'A', slots: 0 }] }, now).error, /slots/);
  assert.match(
    cleanProposal({ name: 'x', startTime: new Date(now + 400 * 86_400_000).toISOString() }, now).error,
    /year/,
  );
});

test('webhook addresses: https and public only', () => {
  assert.equal(cleanWebhookUrl('https://tools.example.org/asop#x').url, 'https://tools.example.org/asop');
  for (const bad of [
    'http://tools.example.org/hook',
    'https://localhost/hook',
    'https://127.0.0.1/hook',
    'https://10.1.2.3/hook',
    'https://[::1]/hook',
    'https://user:pw@example.org/hook',
    'https://metadata.internal/x',
    'not a url',
  ])
    assert.ok(cleanWebhookUrl(bad).error, bad);
});

test('blocked addresses', () => {
  for (const ip of [
    '0.0.0.0',
    '10.0.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '100.64.0.1',
    '224.0.0.1',
    '::1',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
  ])
    assert.equal(isBlockedAddress(ip), true, ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '1.1.1.1', '2606:4700:4700::1111'])
    assert.equal(isBlockedAddress(ip), false, ip);
});
