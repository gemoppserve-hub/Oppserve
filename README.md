# Oppserve

Oppserve helps people discover public research, publishing, conference, and funding opportunities across cultural heritage. It is an independent project and is not affiliated with or endorsed by a museum, university, or other institution.

The included opportunity examples are fictional UI previews. They are not current announcements. The public catalogue starts empty and should contain only records reviewed against their original sources.

## What it does

- Guides a new visitor through selecting research fields and interests, then presents a discovery feed.
- Keeps preferences and saved opportunity IDs in the visitor's browser. No reader account is required.
- Offers shared save counts only after a separate opt-in. The server receives a random device token and stores a keyed digest with an opportunity ID.
- Lets authorized editors review source evidence and publish records. Administrators can add a green verification mark after checking a listing against its linked source; the mark is not an endorsement of the opportunity.
- Keeps crawling, model inference, and Telegram delivery disabled until an operator configures and reviews those services.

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

Configure the Pages production branch as `main`. Preview and production API bindings should be reviewed separately before enabling staff actions. Google OAuth, HMAC keys, and bootstrap secrets belong in Cloudflare's secret store, never in this repository. Do not publish records until their source evidence and editorial status are reviewed.

## Project structure

- `src/` — public React interface and domain types
- `worker/` — API, staff access, catalogue, ingestion, and optional service code
- `migrations/` — D1 schema migrations
- `scripts/` — local development and workflow utilities
- `wrangler.jsonc` and `wrangler.worker.jsonc` — Pages and Worker configuration

## Data and privacy

Public opportunity facts link to their original sources. Reader interests and saved IDs stay local by default. Administrative access and service secrets are server-side concerns. See the in-app privacy notes and review the deployment configuration before connecting a production account.
