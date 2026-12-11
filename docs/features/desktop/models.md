# Toad Uplink's 3D models (v1.78.0)

- The desktop app's Toad Uplink page draws ships and the pilot as holograms
  from Toad's own model files (`.thm` ships, `.glb` pilot, items, rig and gear,
  `.parts.json` part tables). They live in a private Railway bucket under
  `models/` (`models/ships/<name>.thm`, `models/pilot/pilot.glb`,
  `models/pilot/items/<name>.glb`, `models/pilot/rig/<name>.glb`,
  `models/gear/<name>.glb`, `models/ships/<name>.parts.json`) with Toad's
  model list beside them (`models/list.json`: `{ v: 1, ships: { name:
  "size-hash" }, pilot: "size-hash", ... }`, hash = first 16 hex of SHA-256).
- Off unless `DESKTOP_MODELS=on` and the bucket is set (404 `not_enabled`,
  before any sign-in check): `MODELS_BUCKET`, `MODELS_ENDPOINT` (https),
  `MODELS_ACCESS_KEY_ID`, `MODELS_SECRET_ACCESS_KEY`, `MODELS_REGION` (default
  `auto`), as references to the bucket's own `BUCKET`, `ENDPOINT`,
  `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `REGION`; `MODELS_URL_STYLE=path` for a
  bucket whose Credentials tab says path-style. Scope `models:read`; older
  tokens get 403 `missing_scope`.
- Rules in `packages/shared/src/desktopModels.ts`: `modelKey` (names are
  lower-case letters, digits and `_`, so no path can be asked for),
  `cleanModelList`, `presignModelGet` (S3 query-string signing, checked against
  AWS's documented example), `MODEL_LIMITS` (Toad's caps per device: 300 links
  and 12 lists an hour; 3000 and 2000 for everyone). Reads in
  `lib/desktopModels.ts`, routes in `routes/desktopModels.ts`:
  - `GET /api/desktop/models`: the cleaned list, read from the bucket through a
    60-second link and kept `MODEL_LIST_CACHE_MS` (10 min); the last good copy
    when the bucket fails, else 503 `unavailable`.
  - `GET /api/desktop/models/:kind/:name`: a link to that file that works
    `MODEL_LINK_TTL_S` (300 s); 404 `no_model` for a kind or name that can't be
    one. The app downloads it straight from the bucket and keeps it.
- Which model someone asks for is never logged or stored (it says what they fly
  and wear): `/api/desktop` is mounted before the request logger, and nothing
  about the person is kept, so it isn't part of Your data.
- Tests: `desktopModels.test.ts`, `desktopModels.test.mjs` in shared, the
  contract test.
