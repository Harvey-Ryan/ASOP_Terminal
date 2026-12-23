import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LIVE_MODELS,
  PARTY_DROP_MS,
  PARTY_GONE_MS,
  desktopPartiesOn,
  formatPartyCode,
  newPartyCode,
  nextPartyLeader,
  parsePartyCode,
  partyMemberDropped,
  partyMemberState,
  partySquad,
  partyVitals,
  streamNotice,
} from '../dist/index.js';

test('parties are off unless DESKTOP_PARTIES=on', () => {
  assert.equal(desktopPartiesOn({}), false);
  assert.equal(desktopPartiesOn({ DESKTOP_PARTIES: 'on' }), true);
});

test('codes: 6 of the 32 letters and digits, typed any way, shown ABC-DEF', () => {
  assert.equal(parsePartyCode('7k2-qmx'), '7K2QMX');
  assert.equal(parsePartyCode(' 7K2 QMX '), '7K2QMX');
  assert.equal(parsePartyCode('7K2-QM0'), null); // no 0, 1, I or O
  assert.equal(parsePartyCode('7K2QM'), null);
  assert.equal(parsePartyCode(42), null);
  assert.equal(formatPartyCode('7K2QMX'), '7K2-QMX');
  const code = newPartyCode((n) => n - 1);
  assert.equal(code, '999999');
  assert.equal(parsePartyCode(newPartyCode(() => 0)), 'AAAAAA');
});

test('squads and vitals', () => {
  assert.equal(partySquad('A'), 'A');
  assert.equal(partySquad(''), '');
  assert.equal(partySquad('G'), null);
  assert.deepEqual(partyVitals({ health: 99.6, oxygen: 0, fuel: 101, hull: 3 }), { health: 100, oxygen: 0 });
  assert.equal(partyVitals(null), null);
});

test('online, away, gone after 45 s, out after 15 min', () => {
  const t = Date.parse('2026-12-11T12:00:00Z');
  const at = (ms) => new Date(t - ms);
  assert.equal(partyMemberState({ lastSeen: at(0), away: false }, t), 'online');
  assert.equal(partyMemberState({ lastSeen: at(PARTY_GONE_MS - 1), away: true }, t), 'away');
  assert.equal(partyMemberState({ lastSeen: at(PARTY_GONE_MS), away: false }, t), 'gone');
  assert.equal(partyMemberDropped({ lastSeen: at(PARTY_DROP_MS - 1) }, t), false);
  assert.equal(partyMemberDropped({ lastSeen: at(PARTY_DROP_MS) }, t), true);
});

test('the lead passes to whoever joined first', () => {
  const m = [
    { discordId: 'b', joinedAt: '2026-12-11T12:00:02Z' },
    { discordId: 'a', joinedAt: '2026-12-11T12:00:01Z' },
    { discordId: 'c', joinedAt: '2026-12-11T12:00:01Z' },
  ];
  assert.equal(nextPartyLeader(m, null), 'a');
  assert.equal(nextPartyLeader(m, 'a'), 'c');
  assert.equal(nextPartyLeader([{ discordId: 'a', joinedAt: 0 }], 'a'), null);
});

test('party notices go to each member and the one the change is about, as kind "party"', async () => {
  const look = { partyMembers: async (id) => (id === 'p1' ? ['1', '2'] : []) };
  assert.deepEqual(await LIVE_MODELS.PartyMember.topics({ partyId: 'p1', discordId: '3' }, look), [
    'party-me:1',
    'party-me:2',
    'party-me:3',
  ]);
  assert.deepEqual(await LIVE_MODELS.Party.topics({ id: 'p1' }, look), ['party-me:1', 'party-me:2']);
  assert.deepEqual(await LIVE_MODELS.PartyAsk.topics({ toId: '9' }, look), ['party-me:9']);
  assert.equal(streamNotice(['party-me:1']), '{"refetch":true,"kinds":["party"]}');
});

test('calls: what each kind may say, and whom a call reaches', async () => {
  const { partyEventWhat, partyEventReaches } = await import('../dist/index.js');
  assert.equal(partyEventWhat('call', 'form-up'), 'form-up');
  assert.equal(partyEventWhat('call', 'o7'), null);
  assert.equal(partyEventWhat('emote', 'o7'), 'o7');
  assert.equal(partyEventWhat('callout', 'move-out'), 'move-out');
  assert.equal(partyEventWhat('shout', 'hold'), null);
  const all = { fromId: 'a', toId: null, toSquad: null };
  const toB = { fromId: 'a', toId: 'b', toSquad: null };
  const squadA = { fromId: 'a', toId: null, toSquad: 'A' };
  assert.equal(partyEventReaches(all, { discordId: 'c', squad: '' }), true);
  assert.equal(partyEventReaches(toB, { discordId: 'b', squad: '' }), true);
  assert.equal(partyEventReaches(toB, { discordId: 'c', squad: '' }), false);
  assert.equal(partyEventReaches(toB, { discordId: 'a', squad: '' }), true);
  assert.equal(partyEventReaches(squadA, { discordId: 'c', squad: 'A' }), true);
  assert.equal(partyEventReaches(squadA, { discordId: 'c', squad: 'B' }), false);
  assert.equal(partyEventReaches({ ...squadA, toSquad: 'all' }, { discordId: 'c', squad: 'B' }), true);
});
