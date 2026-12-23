// Parties (v1.75.0), under /api/desktop (token sign-in), built in
// lib/desktopParty.ts (docs/features/desktop/parties.md). Off unless
// DESKTOP_PARTIES=on: then 404 { code: 'not_enabled' }, before any sign-in
// check, and the app hides parties.

import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import {
  desktopPartiesOn,
  PARTY_SQUADS,
  partyEventWhat,
  partySquad,
  partyVitals,
  type ApiResponse,
  type DesktopPartyDto,
  type DesktopScope,
} from '@dem/shared';
import { requireDesktopToken } from '../../lib/desktopAuth.js';
import {
  PartyError,
  answerAsk,
  changeMember,
  createParty,
  endParty,
  inviteToParty,
  joinParty,
  leaveParty,
  partyBeat,
  partyCall,
  partyCallout,
  partyStateFor,
  setPartyPrivate,
  takeOut,
  type MemberChange,
} from '../../lib/desktopParty.js';

export const desktopPartyRouter = Router();

type Coded = ApiResponse & { code?: string };

function flagOn(_req: Request, res: Response, next: NextFunction): void {
  if (!desktopPartiesOn(process.env)) {
    res.status(404).json({ success: false, error: 'Not enabled', code: 'not_enabled' } satisfies Coded);
    return;
  }
  next();
}

const bad = (message = 'bad request') => new PartyError(400, message, 'bad_request');
const body = (req: Request): Record<string, unknown> => {
  const b: unknown = req.body ?? {};
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad('Send a JSON object');
  return b as Record<string, unknown>;
};
const me = (req: Request) => ({ discordId: req.desktop!.discordId, username: req.desktop!.username });
const DISCORD_ID = /^\d{5,25}$/;
/** An event id the app sent as `since`, or null (none, or not a whole number). */
const sinceOf = (v: unknown): number | null => {
  const n = typeof v === 'string' && /^\d{1,12}$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
};
const targetOf = (req: Request) => {
  const id = String(req.params['discordId'] ?? '');
  if (!DISCORD_ID.test(id)) throw bad();
  return id;
};

/** One handler shape: flag, scope, run, answer; refusals as PartyError. */
function route(scope: DesktopScope, where: string, run: (req: Request) => Promise<object>): RequestHandler[] {
  return [
    flagOn,
    requireDesktopToken(scope),
    async (req: Request, res: Response) => {
      try {
        res.json({ success: true, data: await run(req) });
      } catch (err) {
        if (err instanceof PartyError) {
          res.status(err.status).json({ success: false, error: err.message, code: err.code } satisfies Coded);
          return;
        }
        console.error(`[${where}] error:`, err);
        res.status(500).json({ success: false, error: 'Internal server error' } satisfies ApiResponse);
      }
    },
  ];
}

desktopPartyRouter.get(
  '/party',
  ...route('party:read', 'GET desktop/party', (req): Promise<DesktopPartyDto> =>
    partyStateFor(req.desktop!.discordId, new Date(), sinceOf(req.query['since'])),
  ),
);

desktopPartyRouter.post(
  '/party',
  ...route('party:write', 'POST desktop/party', (req) => createParty(me(req), body(req)['private'] === true)),
);

desktopPartyRouter.patch(
  '/party',
  ...route('party:write', 'PATCH desktop/party', (req) => {
    const on = body(req)['private'];
    if (typeof on !== 'boolean') throw bad('Send private (true or false)');
    return setPartyPrivate(me(req), on);
  }),
);

desktopPartyRouter.post(
  '/party/join',
  ...route('party:write', 'POST desktop/party/join', (req) => joinParty(me(req), body(req)['code'])),
);

desktopPartyRouter.post(
  '/party/leave',
  ...route('party:write', 'POST desktop/party/leave', (req) => leaveParty(me(req))),
);

desktopPartyRouter.post('/party/end', ...route('party:write', 'POST desktop/party/end', (req) => endParty(me(req))));

desktopPartyRouter.put(
  '/party/beat',
  ...route('party:write', 'PUT desktop/party/beat', (req) => {
    const b = body(req);
    if (typeof b['away'] !== 'boolean') throw bad('Send away (true or false)');
    return partyBeat(me(req), { away: b['away'], vitals: partyVitals(b['vitals']), since: sinceOf(b['since']) });
  }),
);

desktopPartyRouter.patch(
  '/party/members/:discordId',
  ...route('party:write', 'PATCH desktop/party/members', (req) => {
    const b = body(req);
    const change: MemberChange = {};
    if ('squad' in b) {
      const sq = partySquad(b['squad']);
      if (sq === null) throw bad('squad is "" or A-F');
      change.squad = sq;
    }
    if ('squadLead' in b) {
      if (typeof b['squadLead'] !== 'boolean') throw bad('squadLead is true or false');
      change.squadLead = b['squadLead'];
    }
    if ('leader' in b) {
      if (b['leader'] !== true) throw bad('leader is true');
      change.leader = true;
    }
    if (!Object.keys(change).length) throw bad('Send squad, squadLead or leader');
    return changeMember(me(req), targetOf(req), change);
  }),
);

desktopPartyRouter.delete(
  '/party/members/:discordId',
  ...route('party:write', 'DELETE desktop/party/members', (req) => takeOut(me(req), targetOf(req))),
);

desktopPartyRouter.post(
  '/party/invites',
  ...route('party:write', 'POST desktop/party/invites', (req) => {
    const t = body(req)['discordId'];
    if (typeof t !== 'string' || !DISCORD_ID.test(t)) throw bad('Send discordId');
    return inviteToParty(req, t);
  }),
);

desktopPartyRouter.post(
  '/party/asks/:id',
  ...route('party:write', 'POST desktop/party/asks', (req) => {
    const yes = body(req)['yes'];
    if (typeof yes !== 'boolean') throw bad('Send yes (true or false)');
    return answerAsk(me(req), String(req.params['id']), yes);
  }),
);

desktopPartyRouter.post(
  '/party/calls',
  ...route('party:write', 'POST desktop/party/calls', (req) => {
    const b = body(req);
    const kind = b['kind'];
    if (kind !== 'call' && kind !== 'emote') throw bad('kind is call or emote');
    const what = partyEventWhat(kind, b['what']);
    if (!what) throw bad('Unknown call');
    const to = b['to'] ?? null;
    if (to !== null && (typeof to !== 'string' || !DISCORD_ID.test(to))) throw bad("to is a member's discordId");
    return partyCall(me(req), kind, what, to);
  }),
);

desktopPartyRouter.post(
  '/party/callouts',
  ...route('party:write', 'POST desktop/party/callouts', (req) => {
    const b = body(req);
    const what = partyEventWhat('callout', b['what']);
    const to = b['to'];
    if (!what) throw bad('Unknown callout');
    if (to !== 'all' && !(PARTY_SQUADS as readonly unknown[]).includes(to)) throw bad('to is all or a squad A-F');
    return partyCallout(me(req), what, to as string);
  }),
);
