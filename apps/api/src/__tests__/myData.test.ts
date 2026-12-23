// v1.31.0: download and delete your data.
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { createServer } from '../server/app.js';
import { createUser, createGuild, createEvent, createLootSession, createLootItem } from './factories.js';

const app = createServer();
const prisma = new PrismaClient();

/** A member with a bit of everything, plus a friend in the same events. */
async function world() {
  const guild = await createGuild({ name: 'ASOP' });
  const user = await createUser({
    username: 'rook',
    email: 'rook@example.com',
    rsiHandle: 'Rook_SC',
    calendarToken: `tok${Date.now()}aaaaaaaaaaaaaaaaaaaaaaaaaaa`.slice(0, 32),
  });
  const friend = await createUser({ username: 'friend' });
  const d = user.discordId;
  await prisma.account.create({
    data: {
      userId: user.id,
      provider: 'discord',
      providerAccountId: d,
      accessToken: 'SECRET-ACCESS',
      refreshToken: 'SECRET-REFRESH',
    },
  });
  await prisma.guildMember.create({ data: { userId: user.id, guildId: guild.id, rsiHandle: 'Rook_SC' } });
  const roles = JSON.stringify([{ id: 'p', name: 'Pilot', count: 1 }]);
  const past = await createEvent(guild.guildId, d, {
    status: 'COMPLETED',
    startTime: new Date(Date.now() - 86_400_000),
    vcAttendees: JSON.stringify([d, friend.discordId]),
  });
  const coming = await createEvent(guild.guildId, 'host', { roles });
  await prisma.eventRsvp.createMany({
    data: [
      { eventId: past.id, userId: d, username: 'Rook' },
      { eventId: coming.id, userId: d, username: 'Rook', role: 'p' },
      { eventId: coming.id, userId: friend.discordId, username: 'Friend' },
    ],
  });
  await prisma.eventWaitlist.create({
    data: { eventId: coming.id, userId: friend.discordId, role: 'p', guildId: guild.guildId },
  });
  await prisma.eventComment.create({ data: { eventId: past.id, userId: d, username: 'Rook', body: 'Great op' } });
  const session = await createLootSession(past.id, guild.guildId, {
    draftOrder: JSON.stringify([d, friend.discordId]),
    participants: JSON.stringify([{ userId: d, username: 'Rook' }]),
  });
  const item = await createLootItem(session.id, { name: 'Gold' });
  await prisma.lootAssignment.create({ data: { itemId: item.id, userId: d, username: 'Rook' } });
  const bal = await prisma.dkpBalance.create({
    data: { guildId: guild.guildId, userId: d, username: 'Rook', balance: 40 },
  });
  await prisma.dkpTransaction.create({
    data: { balanceId: bal.id, guildId: guild.guildId, userId: d, username: 'Rook', amount: 40, reason: 'Attendance' },
  });
  await prisma.ship.upsert({
    where: { id: 'rsi-test-carrack' },
    create: { id: 'rsi-test-carrack', name: 'Carrack', manufacturer: 'Anvil Aerospace', source: 'RSI' },
    update: {},
  });
  await prisma.fleetOwner.create({ data: { discordId: d, username: 'Rook', checkedAt: new Date() } });
  await prisma.fleetShip.create({ data: { discordId: d, shipId: 'rsi-test-carrack', nickname: 'Wanderer' } });
  await prisma.eventBriefing.create({ data: { eventId: coming.id, content: '{}', updatedBy: d } });
  await prisma.wikeloProgress.create({
    data: { discordId: d, missionId: 'mission-f7', ticked: JSON.stringify(['favor']), completedAt: null },
  });
  // v1.69.0: the desktop app's in-game heartbeat.
  await prisma.desktopPresence.create({
    data: { discordId: d, sharing: true, inGame: true, since: new Date(), lastSeen: new Date(), deviceId: 'dev' },
  });
  // v1.74.0: a help call of theirs (someone else on the way), and one they answered.
  const theirCall = await prisma.helpCall.create({
    data: { discordId: d, username: 'Rook', kind: 'medic', system: 'Stanton', place: 'Daymar', handle: 'Rook_RSI' },
  });
  await prisma.helpOnIt.create({ data: { helpCallId: theirCall.id, discordId: '999000111', username: 'Helper' } });
  const otherCall = await prisma.helpCall.create({ data: { discordId: '999000222', username: 'Caller' } });
  await prisma.helpOnIt.create({ data: { helpCallId: otherCall.id, discordId: d, username: 'Rook' } });
  // v1.75.0: a party they lead with one other member, and an invite to them.
  const party = await prisma.party.create({ data: { code: 'RKP7QM', leaderId: d } });
  await prisma.partyMember.create({
    data: { discordId: d, partyId: party.id, username: 'Rook', squad: 'A', vitals: { health: 90 } },
  });
  await prisma.partyMember.create({
    data: { discordId: '999000333', partyId: party.id, username: 'Mate', joinedAt: new Date(Date.now() + 1000) },
  });
  await prisma.partyAsk.create({
    data: {
      kind: 'invite',
      fromId: '999000444',
      fromName: 'Inviter',
      toId: d,
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  await prisma.partyEvent.create({
    data: { partyId: party.id, kind: 'emote', what: 'o7', fromId: d, fromName: 'Rook', toId: '999000333' },
  });
  // Partner API (v1.80.0): a partner they added, its key, an event they shared, a proposal they
  // answered, and a stored answer to a sign-up a partner made for them.
  const partner = await prisma.partner.create({
    data: { hostGuildId: guild.id, name: 'Toad Corp', tag: 'TOAD', createdById: d },
  });
  await prisma.partnerKey.create({
    data: {
      partnerId: partner.id,
      prefix: 'abcd1234',
      tokenHash: 'hash-of-a-partner-key',
      label: 'Toad bot',
      createdById: d,
    },
  });
  await prisma.partnerEventShare.create({ data: { eventId: coming.id, partnerId: partner.id, changedById: d } });
  await prisma.partnerProposal.create({
    data: { partnerId: partner.id, name: 'Joint op', startTime: new Date(), status: 'REJECTED', reviewedById: d },
  });
  await prisma.partnerIdempotency.create({
    data: {
      partnerId: partner.id,
      key: 'partner-key-1',
      requestHash: 'h',
      statusCode: 201,
      response: '{}',
      discordId: d,
    },
  });
  // Overlay tabs (writes): a job taken from the overlay.
  await prisma.desktopActionLog.create({
    data: {
      discordId: d,
      tokenId: 'dev',
      action: 'job.take',
      targetType: 'job',
      targetId: 'job1',
      guildId: guild.guildId,
      result: 'ok',
      httpStatus: 200,
      ref: 'REF123',
      idempotencyKey: 'key-12345678',
      storedResponse: { success: true },
    },
  });
  // v1.70.0: a signed-in device and a one-time website link it asked for.
  await prisma.desktopToken.create({
    data: {
      userId: user.id,
      tokenHash: 'hash-of-rooks-device',
      label: "Rook's PC",
      webLinks: {
        create: { codeHash: 'hash-of-a-web-link', path: '/dashboard/jobs', expiresAt: new Date(Date.now() + 60_000) },
      },
    },
  });
  // v1.83.0: Claude connected as them.
  await prisma.connectorGrant.create({
    data: {
      userId: user.id,
      accessHash: 'hash-of-an-access-token',
      refreshHash: 'hash-of-a-refresh-token',
      accessExpiresAt: new Date(Date.now() + 60_000),
    },
  });
  await prisma.connectorAuth.create({
    data: {
      userId: user.id,
      requestHash: 'hash-of-a-request',
      redirectUri: 'https://claude.ai/api/mcp/auth_callback',
      codeChallenge: 'x',
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  // v1.56.0: assistant counts, a flagged question and the privacy notice.
  await prisma.aiUsage.create({
    data: {
      guildId: guild.guildId,
      discordId: d,
      day: '2026-11-19',
      questions: 3,
      inputTokens: 900,
      outputTokens: 120,
    },
  });
  await prisma.aiFlag.create({
    data: { guildId: guild.guildId, discordId: d, username: 'Rook', question: 'something rude', reason: 'abusive' },
  });
  await prisma.aiNoticeSeen.create({ data: { discordId: d } });
  // v1.53.0: a correction they sent, one they confirmed, and reviewer status.
  const sent = await prisma.dataCorrection.create({
    data: {
      kind: 'mining-laser',
      recordKey: 'arbor',
      recordName: 'Arbor MH1',
      field: 'power',
      gameValue: 2340,
      value: 2400,
      note: 'Seen at Lorville',
      evidenceUrl: '/uploads/corrections/a.webp',
      submittedBy: d,
      submittedName: 'rook',
      creditName: 'Rook',
      events: { create: { action: 'submitted', actorId: d, actorName: 'rook' } },
    },
  });
  const theirs = await prisma.dataCorrection.create({
    data: {
      kind: 'mining-laser',
      recordKey: 'helix',
      recordName: 'Helix I',
      field: 'power',
      gameValue: 3900,
      value: 4000,
      note: 'Seen in game',
      evidenceUrl: '/uploads/corrections/b.webp',
      submittedBy: friend.discordId,
      submittedName: 'friend',
      creditName: 'Friend',
    },
  });
  await prisma.correctionConfirmation.create({ data: { correctionId: theirs.id, discordId: d, username: 'rook' } });
  await prisma.dataReviewer.create({ data: { discordId: d, username: 'rook' } });
  void sent;
  await prisma.memberPin.create({
    data: { guildId: guild.id, userId: user.id, lat: 30, lng: -97, municipality: 'Austin, Texas, United States' },
  });
  const listing = await prisma.inventoryEntry.create({
    data: {
      guildId: guild.guildId,
      userId: d,
      username: 'Rook',
      itemType: 'COMMODITY',
      itemName: 'Quantainium',
      quantity: 10,
      forSale: true,
    },
  });
  await prisma.inventoryEntry.create({
    data: {
      guildId: guild.guildId,
      userId: d,
      username: 'Rook',
      itemType: 'COMMODITY',
      itemName: 'Laranite',
      quantity: 5,
    },
  });
  const trade = await prisma.trade.create({
    data: {
      inventoryEntryId: listing.id,
      listingSnapshot: {},
      buyerGuildId: guild.guildId,
      buyerId: friend.discordId,
      buyerUsername: 'Friend',
      quantityRequested: 2,
    },
  });
  await prisma.tradeMessage.createMany({
    data: [
      { tradeId: trade.id, senderId: friend.discordId, senderUsername: 'Friend', body: 'Still have it?' },
      { tradeId: trade.id, senderId: d, senderUsername: 'Rook', body: 'Yes' },
    ],
  });
  const job = await prisma.job.create({
    data: {
      guildId: guild.guildId,
      posterId: d,
      posterName: 'Rook',
      kind: 'HAULING',
      title: 'Need a hauler',
      slots: 1,
      visibility: 'SERVER',
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });
  const agent = request.agent(app);
  await agent.post('/test/login').send({ userId: user.id, managedGuildIds: [] });
  return { guild, user, friend, past, coming, session, listing, trade, job, agent };
}

describe('your data', () => {
  it('the download has your things and no secrets', async () => {
    const w = await world();
    const res = await w.agent.get('/api/me/data').expect(200);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="asop-my-data-\d{4}-\d{2}-\d{2}\.json"/);
    const data = JSON.parse(res.text);
    expect(data.profile).toMatchObject({
      username: 'rook',
      email: 'rook@example.com',
      rsiHandle: 'Rook_SC',
      calendarFeed: 'on',
    });
    expect(data.events.signUps).toHaveLength(2);
    expect(data.events.comments[0].body).toBe('Great op');
    expect(data.events.attended.map((e: { id: string }) => e.id)).toEqual([w.past.id]);
    expect(data.loot.won[0]).toMatchObject({ item: 'Gold' });
    expect(data.dkp.ledger[0]).toMatchObject({ amount: 40 });
    expect(data.fleet.ships[0]).toMatchObject({ ship: 'Carrack', nickname: 'Wanderer' });
    expect(data.memberMapPins[0].municipality).toMatch(/Austin/);
    expect(data.marketplace.conversations.map((m: { body: string }) => m.body)).toEqual(['Still have it?', 'Yes']);
    expect(data.jobs.posted[0].title).toBe('Need a hauler');
    expect(data.wikeloChecklists[0]).toMatchObject({ missionId: 'mission-f7', ticked: ['favor'] });
    expect(data.aiAssistant.usage).toEqual([
      { guildId: w.guild.guildId, day: '2026-11-19', questions: 3, inputTokens: 900, outputTokens: 120 },
    ]);
    expect(data.aiAssistant.flaggedQuestions[0]).toMatchObject({ question: 'something rude', reason: 'abusive' });
    expect(data.corrections.sent[0]).toMatchObject({ recordName: 'Arbor MH1', value: 2400, creditName: 'Rook' });
    expect(data.corrections.confirmed).toHaveLength(1);
    expect(data.corrections.dataReviewerSince).not.toBeNull();
    expect(data.desktopApps.inGamePresence).toMatchObject({ sharing: true, inGame: true });
    expect(data.desktopApps.helpCalls).toEqual([
      expect.objectContaining({ kind: 'medic', place: 'Daymar', handle: 'Rook_RSI', peopleOnTheirWay: 1 }),
    ]);
    expect(JSON.stringify(data.desktopApps.helpCalls)).not.toContain('Helper');
    expect(data.desktopApps.helpCallsYouAnswered).toHaveLength(1);
    expect(data.desktopApps.party).toMatchObject({ squad: 'A', vitals: { health: 90 }, party: { code: 'RKP7QM' } });
    expect(data.desktopApps.partiesYouLead).toEqual([expect.objectContaining({ code: 'RKP7QM' })]);
    expect(data.desktopApps.partyAsks).toEqual([expect.objectContaining({ kind: 'invite', fromYou: false })]);
    expect(JSON.stringify(data.desktopApps.partyAsks)).not.toContain('999000444');
    expect(data.desktopApps.partyCallsYouSent).toEqual([expect.objectContaining({ kind: 'emote', what: 'o7' })]);
    expect(data.desktopApps.devices).toEqual([
      expect.objectContaining({ label: "Rook's PC", webLinks: [expect.objectContaining({ path: '/dashboard/jobs' })] }),
    ]);
    expect(data.claudeConnector.connections).toEqual([expect.objectContaining({ revokedAt: null })]);
    expect(res.text).not.toMatch(/hash-of-/);
    expect(data.desktopApps.actionsFromYourApps).toEqual([
      expect.objectContaining({ action: 'job.take', targetId: 'job1', result: 'ok', ref: 'REF123' }),
    ]);
    expect(data.briefingsLastEditedByYou).toEqual([expect.objectContaining({ eventId: expect.any(String) })]);
    expect(data.partnerApi).toMatchObject({
      partnersAdded: [{ name: 'Toad Corp', tag: 'TOAD' }],
      keysMade: [{ label: 'Toad bot', prefix: 'abcd1234', partner: { tag: 'TOAD' } }],
      eventSharesChanged: [{ eventId: w.coming.id, status: 'ACTIVE', partner: { tag: 'TOAD' } }],
      proposalsAnswered: [{ name: 'Joint op', status: 'REJECTED', partner: { tag: 'TOAD' } }],
    });
    expect(res.text).not.toContain('hash-of-a-partner-key');
    expect(res.text).not.toMatch(/SECRET-ACCESS|SECRET-REFRESH/);
    expect(res.text).not.toContain(w.user.calendarToken!);
  });

  it('deleting removes what is yours, anonymises what others rely on, and signs you out', async () => {
    const w = await world();
    const d = w.user.discordId;
    expect((await w.agent.post('/api/me/delete').send({ confirm: 'someone-else' }).expect(400)).body.error).toMatch(
      /rook/,
    );
    await w.agent.post('/api/me/delete').send({ confirm: ' Rook ' }).expect(200);
    await w.agent.get('/api/me/data').expect(401); // signed out

    // Nothing anywhere still carries their Discord id or our User id's links.
    const u = await prisma.user.findUniqueOrThrow({ where: { id: w.user.id } });
    expect(u).toMatchObject({
      username: 'Deleted member',
      email: null,
      rsiHandle: null,
      calendarToken: null,
      avatar: null,
    });
    expect(u.discordId).toMatch(/^deleted-/);
    const ghost = u.discordId;
    expect(await prisma.account.count({ where: { userId: w.user.id } })).toBe(0);
    expect(await prisma.guildMember.count({ where: { userId: w.user.id } })).toBe(0);
    expect(await prisma.memberPin.count({ where: { userId: w.user.id } })).toBe(0);
    expect(await prisma.fleetShip.count({ where: { discordId: d } })).toBe(0);
    expect(await prisma.fleetOwner.count({ where: { discordId: d } })).toBe(0);
    expect(await prisma.wikeloProgress.count({ where: { discordId: d } })).toBe(0);
    expect(await prisma.desktopPresence.count({ where: { discordId: d } })).toBe(0);
    expect(await prisma.desktopActionLog.count({ where: { discordId: d } })).toBe(0);
    for (const [model, field] of [
      ['partner', 'createdById'],
      ['partnerKey', 'createdById'],
      ['partnerEventShare', 'changedById'],
      ['partnerProposal', 'reviewedById'],
    ] as const) {
      const db = prisma as unknown as Record<string, { count(a: unknown): Promise<number> }>;
      expect(await db[model]!.count({ where: { [field]: d } }), model).toBe(0);
      expect(await db[model]!.count({ where: { [field]: ghost } }), model).toBe(1);
    }
    expect(await prisma.partnerIdempotency.count({ where: { discordId: d } })).toBe(0);
    expect(await prisma.helpCall.count({ where: { discordId: d } })).toBe(0);
    expect(await prisma.helpOnIt.count({ where: { discordId: d } })).toBe(0);
    expect(await prisma.helpOnIt.count({ where: { discordId: '999000111' } })).toBe(0); // went with their call
    expect(await prisma.partyMember.count({ where: { discordId: d } })).toBe(0);
    expect(await prisma.party.count({ where: { leaderId: d } })).toBe(0);
    expect(await prisma.party.findUniqueOrThrow({ where: { code: 'RKP7QM' } })).toMatchObject({
      leaderId: '999000333',
    });
    expect(await prisma.partyAsk.count({ where: { toId: d } })).toBe(0);
    expect(await prisma.partyEvent.count({ where: { fromId: d } })).toBe(0);
    expect(await prisma.desktopToken.count({ where: { userId: w.user.id } })).toBe(0);
    expect(await prisma.connectorGrant.count({ where: { userId: w.user.id } })).toBe(0);
    expect(await prisma.connectorAuth.count({ where: { userId: w.user.id } })).toBe(0);
    expect(await prisma.desktopWebLink.count({ where: { codeHash: 'hash-of-a-web-link' } })).toBe(0);
    expect(await prisma.aiUsage.count({ where: { discordId: d } })).toBe(0);
    expect(await prisma.aiFlag.count({ where: { discordId: d } })).toBe(0);
    expect(await prisma.aiNoticeSeen.count({ where: { discordId: d } })).toBe(0);
    // Corrections stay, without them; reviewer status goes.
    expect(
      await prisma.dataCorrection.findFirst({
        where: { recordKey: 'arbor' },
        select: { submittedBy: true, submittedName: true, creditName: true },
      }),
    ).toEqual({ submittedBy: ghost, submittedName: 'Deleted member', creditName: null });
    expect(await prisma.correctionConfirmation.count({ where: { discordId: d } })).toBe(0);
    expect(await prisma.correctionEvent.count({ where: { actorId: d } })).toBe(0);
    expect(await prisma.dataReviewer.count({ where: { discordId: d } })).toBe(0);
    expect(await prisma.eventBriefing.count({ where: { updatedBy: d } })).toBe(0);
    expect(await prisma.eventBriefing.count()).toBeGreaterThan(0); // the server's briefing stays
    expect(await prisma.eventComment.count({ where: { userId: d } })).toBe(0);

    // The upcoming event: their slot went to the friend who was waiting.
    expect(
      await prisma.eventRsvp.findMany({ where: { eventId: w.coming.id }, select: { userId: true, role: true } }),
    ).toEqual([{ userId: w.friend.discordId, role: 'p' }]);
    // The past event: still counted, anonymised.
    expect(
      await prisma.eventRsvp.findMany({ where: { eventId: w.past.id }, select: { userId: true, username: true } }),
    ).toEqual([{ userId: ghost, username: 'Deleted member' }]);
    expect(JSON.parse((await prisma.event.findUniqueOrThrow({ where: { id: w.past.id } })).vcAttendees)).toEqual([
      ghost,
      w.friend.discordId,
    ]);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: w.past.id } })).createdById).toBe(ghost);

    // Loot, DKP, marketplace, jobs: kept for everyone else, without them.
    expect(
      await prisma.lootAssignment.findFirst({
        where: { item: { sessionId: w.session.id } },
        select: { userId: true, username: true },
      }),
    ).toEqual({ userId: ghost, username: 'Deleted member' });
    const s = await prisma.lootSession.findUniqueOrThrow({ where: { id: w.session.id } });
    expect(JSON.parse(s.draftOrder)).toEqual([ghost, w.friend.discordId]);
    expect(JSON.parse(s.participants)).toEqual([{ userId: ghost, username: 'Deleted member' }]);
    expect(await prisma.dkpTransaction.count({ where: { userId: ghost } })).toBe(1);
    expect(
      await prisma.inventoryEntry.findMany({
        where: { OR: [{ userId: d }, { userId: ghost }] },
        select: { itemName: true, forSale: true },
      }),
    ).toEqual([{ itemName: 'Quantainium', forSale: false }]);
    expect(
      (await prisma.tradeMessage.findMany({ where: { tradeId: w.trade.id }, orderBy: { createdAt: 'asc' } })).map(
        (m) => m.senderUsername,
      ),
    ).toEqual(['Friend', 'Deleted member']);
    expect(await prisma.job.findUniqueOrThrow({ where: { id: w.job.id } })).toMatchObject({
      status: 'CANCELLED',
      posterId: ghost,
      posterName: 'Deleted member',
    });

    // Signing in again with the same Discord account is a fresh start.
    expect(await prisma.user.findUnique({ where: { discordId: d } })).toBeNull();
  });
});
