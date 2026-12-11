# Parties (v1.75.0)

- Players flying together, made and run from the desktop app (Toad Uplink's
  parties, now in ASOP). Off unless `DESKTOP_PARTIES=on` (404 `not_enabled`,
  before any sign-in check). Scopes `party:read` and `party:write`; older
  tokens get 403 `missing_scope`.
- Rules and DTOs: `packages/shared/src/desktopParty.ts`; reads and writes:
  `lib/desktopParty.ts`; routes: `routes/desktopParty.ts`. Models `Party`,
  `PartyMember` (one row per person: one party at a time), `PartyAsk`.
- A party has a 6-character code (`PARTY_CODE_CHARS`, no 0/1/I/O, shown
  ABC-DEF, typed any way) anyone can join with, at most `PARTY_MAX` (12)
  people. A private party turns joining into a request to its leader
  (`PartyAsk` kind `request`). Joining or making a party leaves the old one.
- The leader: private/open (`PATCH /party`), squads A-F and one squad lead per
  squad (a new squad ends the lead), hands over the lead
  (`PATCH /party/members/:discordId`), takes someone out
  (`DELETE /party/members/:discordId`: they get an `out` note and the party a
  new code, so the old one lets nobody in), ends the party for everyone
  (`POST /party/end`: an `ended` note each). A leader who leaves, or is gone
  too long, hands over to whoever joined first (`nextPartyLeader`); the last
  one out ends it, and nothing about it is kept.
- Invites (`POST /party/invites { discordId }`): only to people in a server
  where the inviter is a viewer (Discord's member list; anyone else answers
  404 `gone`); a private party's leader only. Answered with
  `POST /party/asks/:id { yes }`, like requests. Invites and requests wait
  `PARTY_ASK_MS` (2 min). Notes (`yes`, `no`, `out`, `ended`) are sent once:
  `GET /party` deletes them as it reads them.
- Heartbeat (`PUT /party/beat { away, vitals? }`, every `PARTY_BEAT_MS` = 10 s
  while in a party): online / away, and health, oxygen and fuel (whole per
  cent, nothing else kept), shown only to the party and only while online; a
  beat without vitals empties them. No beat for 45 s = gone; 15 minutes =
  out of the party (tidied when the party is read). Written with raw SQL: no
  live notice; it answers the party, so members see each other on their own
  beat. A member with an open help call shows `help: true`.
- One advisory lock for every party change (`change()`): changes are rare, so
  sizes, codes and leaders stay right without lock-order worries.
- Live: `Party`, `PartyMember` and `PartyAsk` writes send `party-me:<discordId>`
  to each member, the person the row is about and an ask's addressee
  (`LiveLookups.partyMembers`); the desktop stream subscribes to the reader's
  own one for tokens with `party:read` (notice kind `party`).
- Limits per person, in memory (`PARTY_LIMITS`): 10 new parties, 20 joins, 20
  invites and 60 leader changes per 10 minutes, 30 beats a minute.
- Your data: export lists their membership (with the last vitals), parties
  they lead and their asks (from or to them, without the other person's id);
  delete takes them out, passes on any lead (or ends the party) and removes
  their asks.
- Not in yet: crew calls, emotes and callouts (next), blocks, the game's own
  party, ship states.
- Tests: `desktopParty.test.ts`, `desktopParty.test.mjs` in shared, the
  contract test, `myData.test.ts`.
