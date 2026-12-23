// Claude connector (v1.83.0): what Claude can do. Every call checks the person
// against the server again (assertEventCreator, like the website's routes).
// Nothing here publishes, deletes or triggers the bot; keep it that way.

import { Prisma } from '@prisma/client';
import type { Request } from 'express';
import {
  BRIEFING_LIMITS,
  CONNECTOR_IMAGE_HOSTS,
  checkConnectorBriefing,
  connectorServerAllowed,
  parseBriefing,
  type BriefingContent,
  type EventRole,
} from '@dem/shared';
import { prisma } from './prisma.js';
import { assertEventCreator } from './assertEventCreator.js';
import { assertModuleEnabled } from './assertModuleEnabled.js';
import { siteUrl } from './connectorAuth.js';
import { ImageImportError, importImage } from './connectorImages.js';
import { cleanRoles, parseRoles } from './eventTemplates.js';
import { ImageRejected, LibraryFull } from './uploads.js';
import { DISCORD_BUSY_MESSAGE } from './memberRoles.js';
import { ValidationError } from './validate.js';

/** Something to tell Claude (and the person), not a fault of ours. */
export class ToolError extends Error {}

type Args = Record<string, unknown>;
interface Server {
  id: string;
  guildId: string;
  name: string;
}

// ── Servers ──────────────────────────────────────────────────────────────────

async function mayUse(req: Request, guildId: string): Promise<boolean> {
  return (
    connectorServerAllowed(process.env, guildId) &&
    (await assertModuleEnabled(guildId, 'eventBotEnabled')) &&
    (await assertEventCreator(req, guildId))
  );
}

/** The servers in the rollout where this person may write briefings. */
export async function connectorServers(req: Request): Promise<Server[]> {
  const all = await prisma.guild.findMany({ select: { id: true, guildId: true, name: true } });
  const out: Server[] = [];
  for (const g of all) if (await mayUse(req, g.guildId)) out.push(g);
  return out;
}

const NO_SERVER = "You can't write briefings in any server the Claude connector is on for.";

async function serverFor(req: Request, args: Args): Promise<Server> {
  const id = args['serverId'];
  if (id === undefined || id === null || id === '') {
    const mine = await connectorServers(req);
    if (mine.length === 1) return mine[0]!;
    if (req.discordUnavailable) throw new ToolError(DISCORD_BUSY_MESSAGE);
    throw new ToolError(mine.length ? 'Say which server: serverId, from list_servers.' : NO_SERVER);
  }
  const g =
    typeof id === 'string'
      ? await prisma.guild.findUnique({ where: { guildId: id }, select: { id: true, guildId: true, name: true } })
      : null;
  if (g && (await mayUse(req, g.guildId))) return g;
  throw new ToolError(req.discordUnavailable ? DISCORD_BUSY_MESSAGE : "You can't write briefings in that server.");
}

// ── An event's or a template's briefing ──────────────────────────────────────

interface Target {
  kind: 'event' | 'template';
  id: string;
  name: string;
  roles: EventRole[];
  briefing: BriefingContent | null;
  published: boolean;
  /** What a replacement has to name: changes whenever the briefing does */
  version: string | null;
  link: string;
}

async function targetFor(server: Server, args: Args): Promise<Target> {
  const { eventId, templateId } = args;
  if ((typeof eventId === 'string') === (typeof templateId === 'string'))
    throw new ToolError('Give either eventId or templateId.');
  const base = `${siteUrl()}/dashboard/servers/${server.guildId}`;
  if (typeof eventId === 'string') {
    const ev = await prisma.event.findFirst({
      where: { id: eventId, guildId: server.guildId },
      include: { briefing: true },
    });
    if (!ev) throw new ToolError('No such event in this server.');
    return {
      kind: 'event',
      id: ev.id,
      name: ev.name,
      roles: parseRoles(ev.roles),
      briefing: ev.briefing ? parseBriefing(ev.briefing.content) : null,
      published: !!ev.briefing?.publishedAt,
      version: ev.briefing?.updatedAt.toISOString() ?? null,
      link: `${base}/events/${ev.id}/briefing?mode=edit`,
    };
  }
  const t = await prisma.eventTemplate.findFirst({
    where: { id: templateId as string, guildId: server.id, isActive: true, curated: true },
  });
  if (!t) throw new ToolError('No such template in this server.');
  return {
    kind: 'template',
    id: t.id,
    name: t.name,
    roles: parseRoles(t.roles),
    briefing: t.briefing ? parseBriefing(t.briefing) : null,
    published: false,
    version: t.briefing ? t.updatedAt.toISOString() : null,
    link: `${base}/templates/${t.id}/briefing`,
  };
}

const rolesOut = (roles: EventRole[]) => roles.map((r) => ({ id: r.id ?? r.name, name: r.name, count: r.count }));

const CHANGED = 'The briefing changed meanwhile. Read it again with get_briefing before replacing it.';

async function saveDraft(req: Request, args: Args) {
  const server = await serverFor(req, args);
  const t = await targetFor(server, args);
  if (t.published)
    throw new ToolError(
      `The briefing for "${t.name}" is published, so it can only be changed on the website: ${t.link}`,
    );
  const { content, problems } = checkConnectorBriefing(args['briefing'], server.guildId);
  const roleIds = new Set(rolesOut(t.roles).map((r) => r.id));
  for (const s of content.sections)
    for (const g of s.groups)
      if (g.roleId && !roleIds.has(g.roleId)) problems.push(`"${g.title}" names a role this ${t.kind} doesn't have`);
  if (problems.length)
    throw new ToolError(`Nothing was saved. Fix these first:\n- ${problems.slice(0, 30).join('\n- ')}`);

  const replace = args['replaceVersion'];
  if (t.version && replace === undefined)
    throw new ToolError(
      `"${t.name}" already has a draft briefing. Ask the person whether to replace it; if yes, read it with get_briefing and send its version as replaceVersion.`,
    );
  if (t.version !== (replace ?? null)) throw new ToolError(CHANGED);

  const json = JSON.stringify(content);
  const by = req.connector!.discordId;
  const at = t.version ? new Date(t.version) : null;
  let saved = 1;
  if (t.kind === 'template') {
    const r = await prisma.eventTemplate.updateMany({
      where: { id: t.id, isActive: true, ...(at ? { updatedAt: at } : { briefing: null }) },
      data: { briefing: json, briefingUpdatedAt: new Date() },
    });
    saved = r.count;
  } else if (at) {
    // Still a draft and still what was read: someone may have published or edited it since.
    const r = await prisma.eventBriefing.updateMany({
      where: { eventId: t.id, publishedAt: null, updatedAt: at },
      data: { content: json, updatedBy: by },
    });
    saved = r.count;
  } else {
    try {
      await prisma.eventBriefing.create({ data: { eventId: t.id, content: json, updatedBy: by } });
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') throw err;
      saved = 0;
    }
  }
  if (saved !== 1) throw new ToolError(CHANGED);
  console.log(`[connector] ${by} saved a draft briefing on ${t.kind} ${t.id}`);
  const after = await targetFor(server, args);
  return {
    saved: `Draft saved on the ${t.kind} "${t.name}". It isn't published: the person reviews and publishes it on the website.`,
    link: t.link,
    version: after.version,
    sections: content.sections.length,
  };
}

// ── The tools ────────────────────────────────────────────────────────────────

const str = (description: string) => ({ type: 'string', description });
const SERVER = { serverId: str('Discord server id from list_servers. Not needed when there is only one.') };
const TARGET = {
  eventId: str('An event from list_events. Give this or templateId.'),
  templateId: str('A template from list_templates. Give this or eventId.'),
};
const IMAGE = 'A picture url from import_image or list_images';
const L = BRIEFING_LIMITS;
const text = (max: number, description?: string) => ({
  type: 'string',
  maxLength: max,
  ...(description ? { description } : {}),
});

const BRIEFING_SCHEMA = {
  type: 'object',
  description:
    'The whole briefing. It becomes a title slide, then one 1280x720 slide per section, so keep each section short (about 350 characters beside a picture, 700 for a text slide): longer text runs off the slide.',
  properties: {
    objective: text(L.objective, 'One or two sentences: what the op is for'),
    facts: {
      type: 'array',
      maxItems: L.facts,
      description: 'Short facts for the title slide, which shows the first three',
      items: {
        type: 'object',
        properties: { label: text(L.factLabel), value: text(L.factValue) },
        required: ['label', 'value'],
      },
    },
    sections: {
      type: 'array',
      maxItems: L.sections,
      items: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['text', 'image', 'fleet', 'roster'],
            description:
              'image: picture(s) with text. fleet: ships the organisers pick on the website; leave ships out unless they came from get_briefing. roster: groups of people.',
          },
          title: text(L.sectionTitle),
          body: text(L.sectionBody, 'Plain text; lines starting "- " are bullets'),
          imageUrl: str(`${IMAGE} (image sections)`),
          imageUrl2: str('A second picture, shown on the other side with body2 (image sections)'),
          body2: text(L.sectionBody, 'Text for the second picture'),
          bgUrl: str(`${IMAGE}, shown faintly behind the slide`),
          bgOpacity: { type: 'integer', minimum: 0, maximum: 100 },
          ships: { type: 'array', maxItems: L.ships, items: { type: 'object' } },
          groups: {
            type: 'array',
            maxItems: L.groups,
            items: {
              type: 'object',
              properties: {
                title: text(L.groupTitle),
                roleId: str("One of the event's or template's role ids: its sign-ups are listed"),
                names: text(L.groupNames, 'Extra names, one per line'),
                note: text(L.groupNote),
                imageUrl: str(IMAGE),
              },
              required: ['title'],
            },
          },
        },
        required: ['kind', 'title'],
      },
    },
    appearance: {
      type: 'object',
      description: 'Leave out for the usual look',
      properties: {
        banner: text(L.banner, 'For example "ORG ONLY"'),
        logoUrl: str(IMAGE),
        allyLogos: { type: 'boolean' },
        logoPosition: { type: 'string', enum: ['TOP_LEFT', 'TOP_RIGHT'] },
        watermark: { type: 'string', enum: ['CORNER', 'CENTER', 'TILED', 'NONE'] },
        watermarkStrength: { type: 'integer', minimum: 0, maximum: 30 },
      },
    },
  },
  required: ['objective', 'sections'],
};

interface Tool {
  title: string;
  description: string;
  properties: Record<string, unknown>;
  required?: string[];
  readOnly?: boolean;
  /** May replace something that was there */
  replaces?: boolean;
  openWorld?: boolean;
  run: (req: Request, args: Args) => Promise<unknown>;
}

const TOOLS: Record<string, Tool> = {
  list_servers: {
    title: 'List servers',
    description: 'The Discord servers where this person can write ASOP mission briefings.',
    properties: {},
    readOnly: true,
    run: async (req) => {
      const servers = await connectorServers(req);
      if (req.discordUnavailable && !servers.length) throw new ToolError(DISCORD_BUSY_MESSAGE);
      return { servers: servers.map((s) => ({ serverId: s.guildId, name: s.name })) };
    },
  },
  list_events: {
    title: 'List upcoming events',
    description:
      "A server's own events that are coming up or under way (the next 50), with their roles and whether they have a briefing. Times are UTC.",
    properties: SERVER,
    readOnly: true,
    run: async (req, args) => {
      const server = await serverFor(req, args);
      const events = await prisma.event.findMany({
        where: {
          guildId: server.guildId,
          status: { in: ['PENDING', 'ACTIVE'] },
          startTime: { gt: new Date(Date.now() - 24 * 3600_000) },
        },
        orderBy: { startTime: 'asc' },
        take: 50,
        include: { briefing: { select: { publishedAt: true } } },
      });
      return {
        server: server.name,
        events: events.map((e) => ({
          eventId: e.id,
          name: e.name,
          startTime: e.startTime.toISOString(),
          musterPoint: e.musterPoint,
          roles: rolesOut(parseRoles(e.roles)),
          briefing: !e.briefing ? 'none' : e.briefing.publishedAt ? 'published' : 'draft',
        })),
      };
    },
  },
  list_templates: {
    title: 'List event templates',
    description:
      "A server's event templates. A template's briefing is copied, as a draft, into every event made from it later.",
    properties: SERVER,
    readOnly: true,
    run: async (req, args) => {
      const server = await serverFor(req, args);
      const rows = await prisma.eventTemplate.findMany({
        where: { guildId: server.id, isActive: true, curated: true },
        orderBy: { name: 'asc' },
        take: 100,
      });
      return {
        server: server.name,
        templates: rows.map((t) => ({
          templateId: t.id,
          name: t.name,
          description: t.description,
          roles: rolesOut(parseRoles(t.roles)),
          hasBriefing: !!t.briefing,
        })),
      };
    },
  },
  get_briefing: {
    title: 'Read a briefing',
    description: "An event's or a template's briefing, with the version needed to replace it.",
    properties: { ...SERVER, ...TARGET },
    readOnly: true,
    run: async (req, args) => {
      const t = await targetFor(await serverFor(req, args), args);
      return {
        [t.kind]: t.name,
        status: !t.briefing ? 'none' : t.published ? 'published' : 'draft',
        version: t.version,
        roles: rolesOut(t.roles),
        briefing: t.briefing,
        link: t.link,
      };
    },
  },
  list_images: {
    title: 'List pictures',
    description: "The newest 100 pictures in a server's image library.",
    properties: SERVER,
    readOnly: true,
    run: async (req, args) => {
      const server = await serverFor(req, args);
      const rows = await prisma.serverImage.findMany({
        where: { guildId: server.guildId },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
      return { images: rows.map((i) => ({ url: i.url, added: i.createdAt.toISOString() })) };
    },
  },
  import_image: {
    title: 'Add a picture',
    description: `Copies one picture into the server's image library and gives the url to use in a briefing. Only direct links to a JPEG, PNG, WebP or GIF on ${CONNECTOR_IMAGE_HOSTS.join(', ')}. Library pictures can be seen by anyone who has their link.`,
    properties: { ...SERVER, sourceUrl: str('https link to the picture file itself') },
    required: ['sourceUrl'],
    openWorld: true,
    run: async (req, args) => {
      const server = await serverFor(req, args);
      const img = await importImage(server.guildId, args['sourceUrl']);
      console.log(`[connector] ${req.connector!.discordId} added image ${img.id}`);
      return { url: img.url };
    },
  },
  create_template: {
    title: 'Create an event template',
    description:
      'A new, reusable event template. It makes no event. Use it when the person wants a briefing they can reuse; then save the briefing on it.',
    properties: {
      ...SERVER,
      name: text(200),
      description: text(2000),
      roles: {
        type: 'array',
        maxItems: 50,
        items: {
          type: 'object',
          properties: { name: text(100), count: { type: 'integer', minimum: 1, maximum: 99 } },
          required: ['name', 'count'],
        },
      },
    },
    required: ['name'],
    run: async (req, args) => {
      const server = await serverFor(req, args);
      const name = typeof args['name'] === 'string' ? args['name'].trim() : '';
      if (!name || name.length > 200) throw new ToolError('Give the template a name of up to 200 characters.');
      const description = args['description'] ?? null;
      if (description !== null && (typeof description !== 'string' || description.length > 2000))
        throw new ToolError('The description can be up to 2000 characters.');
      const roles = cleanRoles(args['roles']);
      const same = await prisma.eventTemplate.findFirst({
        where: { guildId: server.id, isActive: true, curated: true, name: { equals: name, mode: 'insensitive' } },
      });
      if (same) throw new ToolError(`There is already a template called "${same.name}" (templateId ${same.id}).`);
      const t = await prisma.eventTemplate.create({
        data: {
          name,
          description: description?.trim() || null,
          roles: JSON.stringify(roles),
          guildId: server.id,
          createdById: req.connector!.userId,
          curated: true,
        },
      });
      console.log(`[connector] ${req.connector!.discordId} made template ${t.id}`);
      return {
        templateId: t.id,
        name: t.name,
        roles: rolesOut(roles),
        link: `${siteUrl()}/dashboard/servers/${server.guildId}/templates`,
      };
    },
  },
  save_briefing_draft: {
    title: 'Save a draft briefing',
    description:
      "Saves a whole briefing, unpublished, on an event or a template. Only do this when the person asked for it. It can't change a published briefing. Where a draft exists, ask the person before replacing it.",
    properties: {
      ...SERVER,
      ...TARGET,
      briefing: BRIEFING_SCHEMA,
      replaceVersion: str(
        'Only to replace an existing draft the person agreed to replace: its version from get_briefing',
      ),
    },
    required: ['briefing'],
    replaces: true,
    run: saveDraft,
  },
};

export const CONNECTOR_TOOLS = Object.entries(TOOLS).map(([name, t]) => ({
  name,
  title: t.title,
  description: t.description,
  inputSchema: {
    type: 'object' as const,
    properties: t.properties,
    ...(t.required ? { required: t.required } : {}),
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: !!t.readOnly,
    destructiveHint: !!t.replaces,
    openWorldHint: !!t.openWorld,
  },
}));

export async function runConnectorTool(req: Request, name: string, args: Args) {
  const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined;
  const answer = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], isError });
  if (!tool) return answer(`There is no tool called ${name}.`, true);
  try {
    return answer(JSON.stringify(await tool.run(req, args), null, 1));
  } catch (err) {
    const known = [ToolError, ImageImportError, ImageRejected, LibraryFull, ValidationError];
    if (known.some((k) => err instanceof k)) return answer((err as Error).message, true);
    console.error(`[connector] ${name}:`, err);
    return answer('ASOP had a problem with that. Try again in a minute.', true);
  }
}
