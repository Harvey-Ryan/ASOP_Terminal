# Claude connector (v1.83.0)

- Event creators connect Claude (claude.ai) to ASOP and have it draft mission
  briefings. It's a remote MCP server at `<WEB_URL>/api/mcp`, added in Claude as
  a custom connector. Off unless `CLAUDE_CONNECTOR_ENABLED=on` (every address
  404, saved connections stop working); only for the servers in
  `CLAUDE_CONNECTOR_SERVER_IDS` (default Fleet 919).
- Rules and limits: `packages/shared/src/connector.ts`. Sign-in:
  `lib/connectorAuth.ts` (core). Tools: `lib/connectorTools.ts`. Pictures:
  `lib/connectorImages.ts`. Routes: `routes/connector.ts`.

## Sign-in

- OAuth with PKCE (S256) for one public client, `CONNECTOR_CLIENT_ID`:
  registering (`POST /api/oauth/register`) stores nothing and only accepts
  Claude's own callback (`CONNECTOR_REDIRECT_URIS`, exact match). Claude finds
  the rest from the 401's `WWW-Authenticate` and `/.well-known/oauth-*`. Every
  address is built from `WEB_URL`, never from the request.
- `GET /api/oauth/authorize` checks and stores the request (`ConnectorAuth`,
  10 minutes) and sends the browser to `/dashboard/connect/claude?request=…`
  (`pages/ConnectClaudePage.tsx`), so signing in with Discord and coming back
  works as usual. Approving gives a code that works once, for a minute; using it
  again signs out what it gave.
- `ConnectorGrant`: an access token (`asopca_…`, 1 hour) and a refresh token
  (`asopcr_…`), SHA-256 only, both replaced on refresh. The refresh token before
  works for one more minute (a lost answer), after that using it signs the
  connection out. 60 days idle and it stops; at most `CONNECTOR_MAX_GRANTS` per
  person. People disconnect it on that page or on Desktop apps.
- Mounted before the session middleware, like `/api/desktop`: a token works only
  at `/api/mcp`, a cookie never does.

## What it can do

- Lookups: servers, upcoming events (counts and roles, never who signed up),
  curated templates, a briefing, the image library. Changes: `import_image`,
  `create_template`, `save_briefing_draft`. **Never** add publishing, deleting or
  bot triggers here: the person reviews the draft and publishes it on the website.
- Every call checks the server is in the rollout, its Event Bot is on, and the
  person passes `assertEventCreator` (through a stand-in session, like desktop).
- A published briefing can't be changed. Replacing a draft needs its `version`
  from `get_briefing` (the row's `updatedAt`, checked in the same write), so an
  edit or publish in between is never overwritten.
- `checkConnectorBriefing` says what's wrong (too long, unknown kind, a picture
  the site won't show) instead of `sanitizeBriefing`'s silent cutting; nothing is
  saved until it's right. Pictures must be the server's own uploads or RSI's site
  (the CSP blocks others).
- `import_image` fetches only https links on the exact hosts in
  `CONNECTOR_IMAGE_HOSTS`, follows no redirects, takes 20 MB and 20 s at most,
  then `addServerImage` (`lib/uploads.ts`, shared with the website's upload):
  re-encoded, under the server's cap.
- Text written by members goes to Claude as data; the server's instructions say so.

## Your data

- Export: `claudeConnector` (when, never the tokens). Delete removes both tables'
  rows.
- Tests: `connector.test.ts` (a real MCP client against the running API),
  `connector.test.mjs` in shared, `myData.test.ts`.
