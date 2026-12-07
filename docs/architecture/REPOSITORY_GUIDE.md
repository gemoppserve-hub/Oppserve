# Repository guide

## Layout

| Path | Responsibility |
| --- | --- |
| `src/` | React interface, shared domain types, taxonomy, browser preferences, admin screens, alerts, and visual system. |
| `worker/` | Cloudflare Worker APIs, cron scheduling, collection and AI pipeline, staff/editorial routes, and Telegram integration. |
| `migrations/` | Ordered D1 schema migrations. Treat these as durable production history; add a new migration for schema changes. |
| `pages/` | Pages-specific runtime/configuration assets. |
| `public/` | Static files copied to the public site. |
| `scripts/` | Build preparation, local runtime setup, and focused local smoke utilities. |
| `ops/` | Operational support files; inspect before editing because these may describe production procedures. |
| `docs/` | Product, architecture, pipeline, provider, and decision records. |

## Important module boundaries

- `src/domain/taxonomy.ts` is the canonical list of research fields, nested interests, opportunity types, participation formats, and alert categories. AI schemas must use these values.
- `worker/ingestion/` contains the collection and analysis pipeline. Keep retrieval, model prompts/adapters, deterministic validation, persistence, and scheduling separable.
- `worker/editorial/` owns source registry and candidate/editorial actions.
- `worker/identity/` owns staff authorization, admin functions, operations reporting, and opportunity verification.
- `worker/notifications/` owns Telegram opt-in, delivery, and routing protection.
- `src/admin/` and `src/alerts/` contain staff and Telegram user interfaces; `src/ui/` has shared visual primitives.

## Runtime and configuration files

- `wrangler.jsonc` configures Pages output and the `OPPSERVE_API` binding.
- `wrangler.worker.jsonc` configures Worker `app`, its D1 binding, AI binding, runtime variables, and cron triggers.
- `wrangler.local.jsonc` is for the local D1 workflow.
- `.dev.vars.example` documents local non-provider variables. Real inference-provider keys are intentionally not configured locally; do not add them to `.dev.vars`. Real AI work and provider connectivity checks must use the online app and its configured provider secrets.
- `package-lock.json` is the dependency lockfile; keep it aligned with `package.json` when dependencies change.

## Dependencies

Production dependencies are React/React DOM for the UI, `fast-xml-parser` for feed parsing, `jose` for identity-token work, and `zod` for structured validation. The build/runtime toolchain uses Vite, TypeScript, the Cloudflare Vite plugin and Wrangler; Oxlint provides linting. Check `package.json` for exact versions before changing or documenting them.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the standard Vite development command defined by the repo. |
| `npm run dev:d1` | Start the local runtime with the local D1 mode via `scripts/run-local-runtime.mjs`. |
| `npm run dev:ui` | Start a frontend-only preview with fictional sample cards. |
| `npm run build` | Run Wrangler-secret checks, TypeScript project builds, and the Vite production build. |
| `npm run lint` | Run Oxlint. |
| `npm run smoke:editorial:local` | Exercise local editorial behavior. |
| `npm run smoke:ingestion:local` | Exercise local source ingestion. |
| `npm run smoke:ai:local` | Exercise local AI pipeline behavior with the configured fixture setup. |
| `npm run smoke:operations:local` | Exercise local operational/admin reporting. |
| `npm run deploy` / `npm run deploy:pages` | Deploy Worker / Pages. These are production-affecting commands; do not run them for local documentation or code validation tasks. |

For exact script behavior and requirements, inspect `package.json` and the corresponding script before use. Local preview modes are not a substitute for checking production state.
