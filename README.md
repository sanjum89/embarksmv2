# Embark SMV2

A Vite + React (TypeScript) learning experience, deployed on Vercel. Since 9 December 2026 it follows the
**Acme Embark architecture**: a single shared site password, server-side sessions, Upstash Redis storage and
authenticated server routes. There are no Supabase or ElevenLabs runtime dependencies.

Production: https://embarksmv2.vercel.app (Vercel project `micasa3/embarksmv2`, GitHub `sanjum89/embarksmv2`).

## Architecture

```
Browser (React SPA)                                  Vercel
─────────────────────                                ──────────────────────────────────────────────
                         every request  ───────────▶ middleware.ts → server/gate.ts
                                                       no valid session: pages → 303 /login, everything else → 401
GET/POST /login, /logout ──────────────────────────▶ api/login.ts, api/logout.ts → server/handlers.ts
db.from("table")…       ── POST /api/db (batched) ─▶ api/db.ts → server/api.ts → server/db/engine.ts ─┐
db.functions.invoke(n)  ── /api/fn/<name> ─────────▶ api/fn.ts → server/functions/<name>.ts (OpenAI)  ├─▶ Upstash Redis
db.storage.from(b)…     ── /api/storage/<b>/<p> ───▶ api/storage.ts → server/db/blobs.ts ─────────────┘   (embark-store,
                                                                                                         keys embarksmv2:*)
```

### Access (`server/session.ts`, `server/password.ts`, `server/gate.ts`, `server/handlers.ts`)
- **One shared password** gives access to every account and experience. Only its scrypt hash is stored (`SITE_PASSWORD_HASH`), in the format `scrypt:N:r:p:salt:hash`.
- **Login page:** `/login` is a self-contained, server-rendered page with a strict CSP, so no application asset loads before sign-in. Posts must be same-origin.
- **Wrong passwords:** each failure is delayed by 0.4–0.8 s. Five failures from one IP within 15 minutes lock that IP out for 15 minutes (counted per server instance).
- **Session cookie:** `__Host-embark_session` (plain `embark_session` on http://localhost) is HttpOnly, Secure, SameSite=Lax and lasts 7 days. It is HMAC-SHA256 signed with `SESSION_SECRET`; rotating that secret signs everyone out.
- **The gate** (`middleware.ts`) covers everything: `index.html`, the JS bundle, assets and every `/api` route. Each API handler also checks the session itself.
- **Write protection:** data and storage writes must be same-origin and carry the `X-Embark-Data: 1` header (CSRF defence, as Acme does with `X-Acme-Config`).

### Data (`server/db/*`, `shared/db-*.ts`, `src/integrations/db/client.ts`)
- **Same call style as before.** The browser uses `db.from(...).select().eq()…`, `db.rpc()`, `db.functions.invoke()` and `db.storage.from()`. These have the same shapes the app used with supabase-js, but every call goes to this site's own API. Queries made in the same tick are sent as one request.
- **The server executes queries against Redis** with PostgREST semantics: filters, `or`, `not`, ordering (nulls last on ascending), `range`/`limit`, `single`/`maybeSingle`, `count`/`head`, insert/update/upsert (`onConflict`, `ignoreDuplicates`) and delete.
- **The original Postgres schema is enforced** from `server/db/schema.json`, which is generated from `supabase/migrations` by `scripts/migrate/build-schema.mjs` and verified against the live catalog. That covers:
  - primary keys, column defaults, not-null and type normalisation;
  - unique constraints, including partial and `coalesce()` indexes;
  - foreign keys with `ON DELETE CASCADE` / `SET NULL`;
  - the `set_updated_at` triggers, and the one non-trivial RLS rule (the default account cannot be deleted).
- **The SQL functions are ported:** `mirror_id` and `mirror_account_content` (the latter callable only from server functions, as it was `service_role`-only) are in `server/db/rpc.ts`.

### Persistence strategy
- **Store:** the shared Upstash database `embark-store` (also used by Acme, DXC, boa and RoleGraph), reached through its REST API with plain `fetch`.
- **Namespace isolation:** every key starts with `embarksmv2:`. `server/db/kv.ts` refuses any other key and allows only per-key commands, never `KEYS`/`SCAN`/`FLUSH*`/`DBSIZE`.
- **Key layout:**

  | Key | Holds |
  |---|---|
  | `embarksmv2:t:<table>` | hash: row id → row JSON (PostgREST column names and value formats) |
  | `embarksmv2:v:<table>` | counter, bumped on every write; each server instance caches a table until its counter changes, so a read costs one `MGET` |
  | `embarksmv2:blob:<bucket>` | hash: path → file metadata |
  | `embarksmv2:blobdata:<bucket>:<path>` | hash: file content in 768 KB base64 chunks |

- **Writes:** each statement is written as one `MULTI/EXEC` transaction.
- **Local development** never touches the shared database. With no `KV_*` variables it uses `.data/embarksmv2-store.json`, like Acme's `.data/acme-store.json`.

### Server functions (`server/functions/*`)
These are ports of the former Supabase Edge Functions, served at `/api/fn/<name>`, and they keep their original names.

- **AI functions (OpenAI):** chat, role-play chat, learnpath chat, super-agent chat, deep research, content search, condense chapter, evidence brief, micro-learning, reflection questions and catalog chapter generation. These use `OPENAI_API_KEY`.
- **Data utilities:** reset Rathbones demo, seed persona skills and mirror account content. These need no external service.
- **Catalog import is disabled** (it returns 409) unless `CATALOG_IMPORT_ENABLED=true`. In Supabase it targeted a schema with no tables, so it never ran, and enabled it would overwrite the migrated catalog.
- **Removed:** the two ElevenLabs functions. Production never had an ElevenLabs key, so Listen mode always used the browser's speech synthesis, and still does.

## Environment variables

| Variable | Where | Purpose |
|---|---|---|
| `SITE_PASSWORD_HASH` | Production, Preview, `.env.local` | scrypt hash of the shared site password |
| `SESSION_SECRET` | Production, Preview, `.env.local` | signs session cookies (at least 32 characters) |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Production, Preview (set by the Upstash integration) | Upstash `embark-store`. Leave unset locally to use the file store |
| `OPENAI_API_KEY` | Production, Preview | AI server functions |
| `CATALOG_IMPORT_ENABLED` | optional | `true` re-enables the catalog import (overwrites catalog content) |
| `EMBARK_DEV_STORE` | optional, local | path of the dev store file (default `.data/embarksmv2-store.json`) |

Nothing secret is exposed to the browser: the client bundle has no `VITE_*` variables.

**Password:** `node scripts/set-password.mjs --generate --keychain --local --vercel` generates a password and stores it only in the macOS login Keychain. It then writes the hash and a new session secret to `.env.local` and to Vercel Production and Preview. Redeploy afterwards.

To retrieve the password, run `security find-generic-password -s "Embark SMV2 site password" -w`, or open Keychain Access, search for "Embark SMV2 site password" and choose Show password.

## Local development

```sh
npm install
node scripts/set-password.mjs --local                 # once, if .env.local has no SITE_PASSWORD_HASH (prompts)
node scripts/migrate/import-to-store.mjs --target file   # seed .data/embarksmv2-store.json from the latest backup
npm run dev                                           # http://localhost:8080 — same gate, /login and APIs as Vercel
```

Notes:
- AI features need `OPENAI_API_KEY` in `.env.local`. Without it they return an error and the rest of the app still works.
- Quality checks:
  - `npm test` runs the unit tests: auth, data engine and namespace guard.
  - `npm run build` builds the app.
  - `SITE_PASSWORD="$(security find-generic-password -s 'Embark SMV2 site password' -w)" node scripts/browser/check.mjs --base <url> [--write-test]` runs the end-to-end check. It uses headless system Chrome and covers login, redirects, wrong password, all accounts, reload, account switching, 15 routes, persistence, logout and "no Supabase requests". Screenshots go to `.data/screens/`.

## Deployment

The GitHub repository is connected to Vercel:
- A push to `main` deploys **Production**; any other branch deploys a **Preview**.
- Previews are behind Vercel Deployment Protection and use the same Upstash namespace as production, so test writes on a preview are real writes.
- Function limits are set in `vercel.json`: `/api/fn` gets 300 s, `/api/db` and `/api/storage` 60 s. `.vercelignore` keeps `.data`, `.env*` and local state out of CLI uploads.

## Migration record (Supabase → Upstash, 9 December 2026)
- **Source:** Supabase project `bgkahbghmmxhgajtycnr`, schema `embarksmv2`: 49 tables, 4,367 rows, no storage objects. The two Lovable Cloud projects that appear in old history (`bgnvfsjdcpphczaaovwx`, `oaqbnqghdijlzxexwvfq`) are unreachable and were not used.
- **Backup:** `scripts/migrate/export-supabase.mjs` made a read-only export through the authenticated Supabase CLI. It is in `.data/backups/supabase-<timestamp>/` (gitignored) and contains:
  - JSON for every table;
  - `sql/restore-data.sql`;
  - the live catalog;
  - a manifest with SHA-256 checksums.
- **Import:** the data was loaded into Upstash and verified byte-identical per table. `scripts/migrate/import-to-store.mjs` loads a backup into the local file store, or into Redis wherever `KV_*` are available.
- **The Supabase project was left unchanged** as a fallback.
