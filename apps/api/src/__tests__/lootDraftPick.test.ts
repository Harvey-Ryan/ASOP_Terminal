// Snake-draft picks are checked with the session held (lib/lootDraftPick.ts):
// a picker on their turn can only take an item of this session that nobody has
// yet. Before, re-"picking" someone else's item took it from them.
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { createServer } from '../server/app.js';
import { createUser, createGuild, createEvent, createLootSession, createLootItem } from './factories.js';

const app = createServer();
const prisma = new PrismaClient();

async function signIn(userId: string, managedGuildIds: string[] = []) {
  const agent = request.agent(app);
  await agent.post('/test/login').send({ userId, managedGuildIds });
  return agent;
}

/** An event snake draft between A and B (order A, B, B, A) with three items. */
async function eventDraft() {
  const host = await createGuild();
  const a = await createUser({ username: 'A' });
  const b = await createUser({ username: 'B' });
  const event = await createEvent(host.guildId, a.discordId, { status: 'ENDED' });
  const session = await createLootSession(event.id, host.guildId, {
    method: 'SNAKE_DRAFT',
    draftStarted: true,
    draftOrder: JSON.stringify([a.discordId, b.discordId]),
  });
  const items = await Promise.all(
    ['Rifle', 'Pistol', 'Armor'].map((name, i) => createLootItem(session.id, { name, sortOrder: i })),
  );
  const base = `/api/guilds/${host.guildId}/events/${event.id}/loot/items`;
  return { host, a, b, session, items, base };
}

/** The same, as a standalone session. */
async function standaloneDraft() {
  const host = await createGuild();
  const a = await createUser({ username: 'A' });
  const b = await createUser({ username: 'B' });
  const session = await prisma.lootSession.create({
    data: {
      guildId: host.guildId,
      name: 'Salvage run',
      method: 'SNAKE_DRAFT',
      draftStarted: true,
      totalRounds: 2,
      draftOrder: JSON.stringify([a.discordId, b.discordId]),
      participants: JSON.stringify([
        { userId: a.discordId, username: 'A' },
        { userId: b.discordId, username: 'B' },
      ]),
    },
  });
  const items = await Promise.all(
    ['Rifle', 'Pistol', 'Armor'].map((name, i) => createLootItem(session.id, { name, sortOrder: i })),
  );
  const base = `/api/guilds/${host.guildId}/loot/sessions/${session.id}/items`;
  return { host, a, b, session, items, base };
}

const winners = async (itemId: string) =>
  (await prisma.lootAssignment.findMany({ where: { itemId } })).map((x) => x.userId);

for (const [kind, make] of [
  ['event', eventDraft],
  ['standalone', standaloneDraft],
] as const) {
  describe(`${kind} snake draft: a picker's own pick`, () => {
    it("can't take an item someone already won, and the turn stays theirs", async () => {
      const d = await make();
      const agentA = await signIn(d.a.id);
      const agentB = await signIn(d.b.id);
      const rifle = d.items[0]!;
      const pistol = d.items[1]!;

      await agentA.post(`${d.base}/${rifle.id}/assign`).send({ userId: d.a.discordId, username: 'A' }).expect(200);

      // B's turn: taking A's rifle is refused, every time
      for (let i = 0; i < 2; i++) {
        const res = await agentB.post(`${d.base}/${rifle.id}/assign`).send({ userId: d.b.discordId, username: 'B' });
        expect(res.status).toBe(409);
      }
      expect(await winners(rifle.id)).toEqual([d.a.discordId]);

      // ... but a free item is fine
      await agentB.post(`${d.base}/${pistol.id}/assign`).send({ userId: d.b.discordId, username: 'B' }).expect(200);
      expect(await winners(pistol.id)).toEqual([d.b.discordId]);
    });

    it('refuses a pick out of turn and a pick for someone else', async () => {
      const d = await make();
      const agentB = await signIn(d.b.id);
      const agentA = await signIn(d.a.id);
      const rifle = d.items[0]!;

      await agentB.post(`${d.base}/${rifle.id}/assign`).send({ userId: d.b.discordId, username: 'B' }).expect(403);
      await agentA.post(`${d.base}/${rifle.id}/assign`).send({ userId: d.b.discordId, username: 'B' }).expect(403);
      expect(await winners(rifle.id)).toEqual([]);
    });

    it('refuses once the session is completed', async () => {
      const d = await make();
      await prisma.lootSession.update({ where: { id: d.session.id }, data: { status: 'COMPLETED' } });
      const agentA = await signIn(d.a.id);
      await agentA
        .post(`${d.base}/${d.items[0]!.id}/assign`)
        .send({ userId: d.a.discordId, username: 'A' })
        .expect(403);
    });

    it('two picks sent at once: only one goes through (the session is held)', async () => {
      const d = await make();
      const agentA = await signIn(d.a.id);
      const [r1, r2] = await Promise.all(
        d.items
          .slice(0, 2)
          .map((item) => agentA.post(`${d.base}/${item.id}/assign`).send({ userId: d.a.discordId, username: 'A' })),
      );
      expect([r1!.status, r2!.status].sort()).toEqual([200, 403]);
      expect(await prisma.lootAssignment.count({ where: { userId: d.a.discordId } })).toBe(1);
    });

    it('officers may still hand out or reassign a won item', async () => {
      const d = await make();
      const agentA = await signIn(d.a.id);
      const rifle = d.items[0]!;
      await agentA.post(`${d.base}/${rifle.id}/assign`).send({ userId: d.a.discordId, username: 'A' }).expect(200);

      const officer = await createUser();
      const agentO = await signIn(officer.id, [d.host.guildId]);
      await agentO.post(`${d.base}/${rifle.id}/assign`).send({ userId: d.b.discordId, username: 'B' }).expect(200);
      expect(await winners(rifle.id)).toEqual([d.b.discordId]);
    });
  });
}

describe('standalone session owner', () => {
  it('keeps running the session (may reassign) without being an officer', async () => {
    const d = await standaloneDraft();
    const owner = await createUser();
    await prisma.lootSession.update({ where: { id: d.session.id }, data: { ownerId: owner.discordId } });
    const agentA = await signIn(d.a.id);
    const rifle = d.items[0]!;
    await agentA.post(`${d.base}/${rifle.id}/assign`).send({ userId: d.a.discordId, username: 'A' }).expect(200);

    const agentOwner = await signIn(owner.id);
    await agentOwner.post(`${d.base}/${rifle.id}/assign`).send({ userId: d.b.discordId, username: 'B' }).expect(200);
    expect(await winners(rifle.id)).toEqual([d.b.discordId]);
  });
});
