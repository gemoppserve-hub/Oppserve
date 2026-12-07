# Oppserve

Oppserve helps researchers discover public calls for papers, conferences, workshops, publishing opportunities, funding, and other participation opportunities across cultural heritage. It is an independent project and is not affiliated with or endorsed by a museum, university, or other institution.

The catalogue is public. Reader preferences and saved opportunity IDs stay in the browser by default; reader accounts are not required. Public listings must link to source evidence. AI provenance and administrator verification are separate. UI sample cards are fictional and are not current announcements.

## Start here

The project has focused documentation for product intent, architecture, implementation, decisions, and history. Read [the documentation index](docs/README.md); coding assistants should also follow [AGENTS.md](AGENTS.md).

## Development

Requires Node.js and npm.

```sh
npm ci
npm run dev
```

`npm run dev:ui` is a frontend-only preview with fictional sample cards. `npm run dev:d1` uses the repository's local runtime and D1 workflow. See [the repository guide](docs/architecture/REPOSITORY_GUIDE.md) for commands, dependencies, and module boundaries.

The backend uses a Cloudflare Worker and D1. Local secrets belong in ignored `.dev.vars`; `.dev.vars.example` documents variable names. Never commit OAuth credentials or secret keys.

## Production

The public app is **https://oppserve.pages.dev/**. Cloudflare Pages project `oppserve` serves the frontend and routes `/api/*` through the `OPPSERVE_API` service binding to Worker `app`. The worker URL is an API endpoint, not the address to share with researchers. Hosting, AI, source-network, and publication decisions are in [PROJECT_DECISIONS.md](docs/PROJECT_DECISIONS.md). Detailed pipeline and dated production evidence are in [PIPELINE_IMPLEMENTATION_REVIEW.md](docs/PIPELINE_IMPLEMENTATION_REVIEW.md).

## Top-level structure

- `src/` — public interface, taxonomy, domain types, staff UI, and alerts
- `worker/` — APIs, identity, editorial functions, ingestion, and notifications
- `migrations/` — ordered D1 schema history
- `scripts/` — build, local runtime, and focused smoke utilities
- `docs/` — product, architecture, operations, decisions, and development history
