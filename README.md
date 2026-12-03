# Oppserve

Oppserve helps people discover public research, publishing, conference, and funding opportunities across cultural heritage. It is an independent project and is not affiliated with or endorsed by a museum, university, or other institution.

The included opportunity examples are fictional UI previews. They are not current announcements. Public listings must be grounded in evidence from their original sources. High-confidence AI-published records retain source evidence and AI provenance; an administrator verification mark is separate.

## What it does

- Guides a new visitor through selecting research fields and interests, then presents a discovery feed.
- Keeps preferences and saved opportunity IDs in the visitor's browser. No reader account is required.
- Offers shared save counts only after a separate opt-in. The server receives a random device token and stores a keyed digest with an opportunity ID.
- Lets authorized editors review source evidence, drafts and low-confidence AI findings. High-confidence, evidence-backed opportunities may be published automatically; administrators can separately add a green verification mark after checking a listing against its linked source. AI publication is not administrator verification or endorsement.
- Monitors trusted sources through RSS/Atom, JSON Feed, HTML listing pages and sitemaps. The Worker enforces same-host HTTPS, bounded responses, redirect limits and robots.txt. Trusted sources without a monitor setup are configured gradually; unfamiliar domains remain in the administrator review queue.
- Seeds the established network for ICOM, CIPEG, AIC, IIC, CRE, E-RIHS, EEF NEWS, Heritage Research Hub, AHA Calls, the International Association of Egyptologists, ICE XIV and CRE Bonn 2027.
- Runs Gemini URL Context extraction once daily on collected candidate URLs, followed by a separate text-only relevance and disposition pass. Up to two batches of seven candidates may be processed when the first batch is full and the shared budget allows it. Source collection runs on a separate 12-hour schedule. The model returns structured evidence-backed suggestions; deterministic checks validate URLs, dates, taxonomy, source trust and duplicates before publication.
- Keeps the scheduled AI backlog to at most 100 active items, skips stale announcements already hidden from editorial review, reserves the inference budget before fetching candidate pages, and defers provider rate-limit responses until the next UTC day.
- Keeps inference behind a provider adapter so a later OpenRouter chat adapter can be added without changing candidate review or catalogue data.
- Keeps scheduled crawling, model inference, and Telegram delivery behind operator and administrator controls. Trusted source setup uses only same-host endpoints allowed by robots.txt; discovering a new domain does not approve it.

## Development

Requires Node.js and npm.

```sh
npm ci
npm run dev:ui
```

`dev:ui` is a frontend-only preview with fictional sample cards. `npm run dev` starts the Cloudflare local runtime and API. The app build is:

```sh
npm run build
```

The backend uses a Cloudflare Worker and D1. Keep local secrets in `.dev.vars`; the file is ignored by Git. `.dev.vars.example` documents the empty configuration keys. Never commit actual OAuth credentials or secret keys.

## Cloudflare Pages

The repository root contains the Pages Wrangler configuration. For Git integration, use the repository root, run `npm run build && node scripts/prepare-pages-build.mjs`, and set the output directory to `dist/client`. The build places an advanced-mode `_worker.js` in that directory; it forwards `/api/*` requests through the `OPPSERVE_API` service binding and serves the remaining static assets. The binding targets the separately deployed Worker configured in `wrangler.worker.jsonc`.

Configure the Pages production branch as `main`. Preview and production API bindings should be reviewed separately before enabling staff actions. Google OAuth, HMAC keys, and bootstrap secrets belong in Cloudflare's secret store, never in this repository. Manual editorial publication requires source evidence; high-confidence AI publication is permitted only through the evidence and validation gates documented in the pipeline review.

The public production address is **https://oppserve.pages.dev/**. Cloudflare Worker service `app` is the API backend through the Pages `OPPSERVE_API` service binding; its `app.gemoppserve.workers.dev` URL is not the address to share with researchers. See [project decisions](docs/PROJECT_DECISIONS.md) for current hosting, AI, source-network and publication rules.

## Project structure

- `src/` — public React interface and domain types
- `worker/` — API, staff access, catalogue, ingestion, and optional service code
- `migrations/` — D1 schema migrations
- `scripts/` — local development and workflow utilities
- `wrangler.jsonc` and `wrangler.worker.jsonc` — Pages and Worker configuration

## Data and privacy

Public opportunity facts link to their original sources. Reader interests and saved IDs stay local by default. Administrative access and service secrets are server-side concerns. See the in-app privacy notes and review the deployment configuration before connecting a production account.
