# System overview

## Runtime components

- **Public interface:** React and TypeScript application built with Vite. It supports opportunity discovery, onboarding, local preferences and saved items, and optional Telegram alerts.
- **Staff interface:** editor and administrator tools share the web application but use protected Worker endpoints and server-side role checks.
- **API and scheduled work:** Cloudflare Worker service `app` serves catalogue and staff APIs and advances the daily staged prompt workflow plus Telegram delivery on cron triggers.
- **Database:** Cloudflare D1 stores the source registry, retrieved candidate metadata, editorial records, published opportunities, staff roles, run state, audit events, and provider-usage events. Trusted-source logos may use an HTTPS image link or a small uploaded PNG, JPEG, or WebP image stored in D1; uploaded files are limited to 64 KB and served only while that source remains trusted.
- **Static hosting:** Cloudflare Pages project `oppserve` serves the public site at <https://oppserve.pages.dev/> and forwards `/api/*` through the `OPPSERVE_API` service binding to Worker `app`.
- **AI providers:** The scheduled prompt workflow tries Groq and OpenRouter's zero-priced native-search route for web-search stages. Text-only stages try Gemini, Groq, OpenRouter's zero-priced free-model route, then direct Cloudflare Workers AI. Each provider's usage and limits remain separate; Cloudflare uses its shared daily neuron allocation.

## Main data flow

```text
Trusted source registry
  -> scheduled live-web prompt discovery
  -> live-web verification of cited announcements and deadlines
  -> canonical taxonomy classification and review preparation
  -> direct creation or evidence-backed enrichment of a private draft or published card
  -> public catalogue and optional user alerts
```

RSS/Atom and other source entries are discovery leads, not catalogue records. AI evaluates freshness and opportunity relevance from the linked announcement. The code validates the result and retains the source evidence; AI alone does not establish a verified mark.

## Trust and privacy boundaries

- Public source data may be sent to configured inference providers for analysis. Reader preferences, saved items, names, email addresses, and staff identity must not be included.
- The app retrieves only registered source hosts and constrained collection paths, respects robots.txt, and applies response, redirect, and request bounds. New domains go through staff source review.
- Full source page text is transient extraction input. The durable record should retain useful metadata, source URL, structured claims, and short supporting evidence rather than an unnecessary copy of copyrighted pages.
- Google sign-in identifies staff; server-side roles authorize editorial and administrative actions. Public users need no account.
- AI publication provenance, staff disposition, and administrator verification are distinct states.

## Scheduling and failure behavior

- Daily scheduled research creates a durable run. Minute ticks advance one of its four prompt stages; Stage 4 saves items to private drafts. Source monitoring is not part of opportunity lead generation.
- There is no Oppserve-wide daily source-scan cap, AI budget cap, or queue-count ceiling. Gemini, OpenRouter, and Workers AI impose independent provider limits. Current reporting rules are in [AI provider usage and limits](../AI_PROVIDER_USAGE_AND_LIMITS.md).
- Technical bounds still apply per source fetch, model request, Worker execution, and provider request. Provider failure must be reported as a provider result, not guessed from a local budget estimate.
- The public catalogue and web interface remain useful when inference is unavailable; queued work can be retried or reviewed.

## Important implementation entry points

- Worker entry and cron dispatch: `worker/index.ts`
- Source retrieval and scheduling: `worker/ingestion/`
- AI extraction, triage, provider adapters, and usage events: `worker/ingestion/`
- Editorial review and source registry: `worker/editorial/`
- Staff identity and verification: `worker/identity/`
- Canonical taxonomy: `src/domain/taxonomy.ts`
- Catalogue and candidate domain types: `src/domain/`
- D1 schema history: `migrations/`
