# Oppserve project decisions

Last updated: 2026-12-04

This is the project’s concise record of product, hosting, and research-pipeline decisions. Update it when a decision changes so future implementation work does not have to infer the intended direction from chat history.

## Product and public address

- The public app is **https://oppserve.pages.dev/**.
- Cloudflare Pages project `oppserve` is the public web frontend. GitHub owner account `gemoppserve-hub` owns the source repository `gemoppserve-hub/Oppserve`, production branch `main`. Use the repository-scoped SSH key `oppserve-repo-deploy` for Git writes; the general `MoazElgabry` credential does not have write access to this repository.
- The Pages `_worker.js` sends `/api/*` through the `OPPSERVE_API` service binding to Cloudflare Worker service `app`. `app.gemoppserve.workers.dev` is a Worker endpoint, not the app address to share with researchers.
- The brand is **Oppserve**. Do not use GEM branding or imply institutional affiliation. This is an independent project.
- No custom domain is currently in use.

## Researcher privacy and staff access

- The opportunity catalogue is public.
- Researchers do not need accounts. Field and interest preferences and saved opportunity IDs stay in their browser by default. Shared save counts require a separate opt-in and use a pseudonymous device token.
- Google sign-in is for authorized editors and administrators. Keep user roles server-side. The intended initial staff accounts are the two addresses previously approved by the user; verify their production roles in Staff access when needed.
- Do not send reader preferences, saved items, names, email addresses, or other user identity to Gemini. Gemini receives public opportunity URLs or public source excerpts only.
- Telegram alerts are optional and user-linked. WhatsApp is deferred.

## Opportunity and interest structure

- Keep the canonical research fields and nested interests in `src/domain/taxonomy.ts`; inference output must validate against this taxonomy rather than invent labels.
- Current fields are Archaeology & Egyptology; Conservation & heritage science; Collections & curatorial practice; Museum studies & cultural heritage; History, anthropology & material culture; Architecture & built heritage; Digital heritage & documentation; Education & public engagement; and Research, archives & publishing.
- Opportunity types and participation formats are also canonical values in `src/domain/taxonomy.ts`.
- Funding is three-state: confirmed support, explicitly unavailable, or unknown. Silence is unknown. Travel, accommodation, subsistence, registration, fee waivers, visa and access costs should be distinguished when source evidence allows.

## Sources and research pipeline

- Start from the established trusted network, including EEF NEWS, Heritage Research Hub, E-RIHS, ICOM, CIPEG, AIC, IIC, CRE, AHA Calls, IAE, ICE XIV and CRE Bonn 2027.
- Source retrieval and change detection are deterministic Worker jobs. Gemini is a separate analysis layer; it is not the crawler.
- The scheduled source sweep runs every 12 hours, at most six sources per sweep, within a daily scan budget of 12. Previously trusted sources without a monitor configuration are set up automatically in batches of at most three per sweep.
- The source scan meter is a deterministic app-owned UTC-day counter. Low-priority source checks stop before crossing 70% of the configured daily allowance; with a 12-scan allowance, eight scans are allowed and the ninth reservation is rejected. A manual update checks sources that are due first and does not rescan sources inside their cadence window.
- Monitoring setup checks the registered HTTPS host, source feeds/sitemaps and robots.txt. It does not follow arbitrary domains. Unfamiliar sources stay in the administrator review queue. A blocked, unreachable or unsupported source remains off; no limit is bypassed to force collection.
- Automatic monitoring setup must use a discovered feed, API, sitemap, or recognized collection path; do not fall back to treating a source homepage as the collection. HTML discovery must not create a candidate from a page title alone or from generic navigation links such as About, Contact, and Privacy.
- Gemini extraction and relevance triage must require a concrete opportunity on the exact candidate page, explicit relevance to a supported field, and an actionable current/future participation route. Organizational profiles, generic calendars, unrelated announcements, and source prestige alone are not sufficient. Gemini/OpenRouter share the same extraction prompt and evidence rules.
- Failed automatic source setup is recorded in the administrative audit and is skipped for seven days so one blocked source cannot starve the rest of the network. An administrator can retry a source from its row.
- RSS/Atom entries are discovery leads, never catalogue records by themselves. The daily Gemini URL Context task receives each candidate URL plus the feed title, publication time, summary/excerpt and an explicit evaluation date. Gemini judges relevance and freshness from the linked source page; publication age is not a pre-model rejection rule. Source-domain, URL-scope, evidence, budget and taxonomy checks remain deterministic. A second text-only Gemini call assesses relevance, confidence and disposition. The triage model has its own setting and falls back to the URL Context model until configured separately. If Gemini returns HTTP 429, the same stage may retry once through OpenRouter's `openrouter/free` router. This is a fallback only, not a primary provider or an arbitrary paid-model route. URL extraction fallback uses source text already fetched from the approved page; it does not let OpenRouter browse arbitrary URLs. Both providers use the same output schema, evidence binding, taxonomy checks, and app budget reservations.
- Candidate jobs are individual durable queue records, not individual provider requests. Extraction batches contain up to seven candidates from one source in a single Gemini URL Context request; each completed batch then receives one separate text-only triage request. The queue is ordered by source trust and candidate freshness. The daily schedule can process up to two full batches when the app’s 8,500-unit daily budget and 10,000-unit hard ceiling permit it. Gemini HTTP 429 quota responses trigger at most one OpenRouter free-router attempt for that stage. A second 429 or other OpenRouter failure defers or fails the stage without a hot retry loop. The Worker never changes to a paid model automatically.
- Administrator-triggered “Update opportunities” runs are durable D1 records. A one-minute Cron Trigger advances one monitored source or one Gemini batch per tick; the admin page polls saved progress and refreshes the candidate queue and operational counts at completion. Closing the page does not cancel the run. There is only one active run at a time. Existing scan and inference budgets, feature controls, reviewed source policies, Gemini classification, and publication safeguards remain in force. If a budget or service gate stops work, the run ends with a partial status and reason instead of appearing successful.
- A non-429 Gemini HTTP failure is retained as a safe status-only code, such as provider_http_403, and logged without the API key, source body, or provider response payload. The status code is needed to distinguish provider configuration, permission, model, and service failures.
- This adds one Worker Cron Trigger (three configured for this Worker, within the current Workers Free account allowance of five). Each progress tick is deliberately bounded for the Free plan’s 10 ms CPU limit. Source checks are spread across minutes rather than held in one long HTTP/background request. [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
- AI may auto-publish only high-confidence, evidence-backed opportunities that pass deterministic URL, date, taxonomy, source and duplicate checks. Ambiguous or lower-confidence candidates go to staff review. Only an evidence-supported finding that a candidate is not an opportunity may be suppressed automatically.
- AI publication provenance is separate from the green administrator-verified mark. Auto-publication never sets admin verification. Staff can correct, archive or verify a listing without losing the original evidence and source link.
- Retain original URLs and short matching evidence excerpts needed to support claims. Do not keep full copyrighted page copies longer than required for extraction and validation.

## Current production record (2026-12-04)

- Public site: **https://oppserve.pages.dev/**. The Worker API service is app.gemoppserve.workers.dev; the Pages app uses its service binding.
- Previous production checkpoint: commit `bf3da5f768823d296bfc57d611953e9e8dcc1124`, “Show Gemini quota retry delay in run status”. Worker `app` version 30 was live at that checkpoint; D1 migration 0026_manual_discovery_runs.sql is applied.
- Google administrator sign-in was observed working during the live manual-run check.
- The registry contains 12 trusted sources, eight enabled for monitoring. The live app catalogue was empty before this run.
- Manual run 352c4ec8-207a-4725-a5e2-c0e15d108ae1 ended partial: AIC added 47 candidates and CIPEG added none; six sources were deferred by the daily scan safeguard. AI inference failed before publishing or triaging any candidate.
- At that run’s end, the app-owned source counter was 8/12 scans and the inference counter was 3,447/8,500 units. These are exact D1 counters, separate from Cloudflare account usage and Google’s provider-side quota.
- Gemini is called through Google’s Generative Language API, not Cloudflare Workers AI. Oppserve’s D1 budgets are deterministic application guardrails and are separate from Google’s project/model quota. When Google returns an error, the Worker now safely records HTTP/provider status, a sanitized quota metric/id, and any retry delay Google supplied. The admin run status distinguishes daily request, per-minute request, token, and unidentified quota limits. It never stores the API key or raw provider error body.
- The latest manual run `bee2717e-dea9-43cf-9663-60b0a1549ae0` stopped with `candidate_page_unavailable` before the Gemini request. Therefore it did not establish whether Google quota was reached. The provider-quota diagnostics are deployed; the next run that reaches Gemini will provide that evidence.
- A successful Gemini extraction and an AI-published catalogue record remain unverified. Confirm the next provider result and resulting D1 state before calling the pipeline operational.

## OpenRouter free fallback (2026-12-04)

- A dedicated, non-expiring OpenRouter API key is stored only as the encrypted production Worker secret `OPENROUTER_API_KEY`. It is not stored in the repository, build configuration, or browser data.
- The OpenRouter account showed a $0.00 available balance and no payment method during setup. A strict $0 key ceiling would reject requests immediately in OpenRouter's key UI, so the dedicated key has no per-key credit limit. The application sends only model `openrouter/free`; it must never accept a model name from a request or user-controlled value. The free router currently advertises zero-cost models, but provider availability and free-tier limits can change.
- OpenRouter fallback runs only after Gemini HTTP 429. It receives public source text or evidence already in the candidate record, plus stable candidate IDs and the taxonomy prompt. No preferences, shortlist, email, or staff identity are sent. OpenRouter's selected downstream model provider may have its own data-handling terms.
- OpenRouter usage is measured from provider token metadata and settled against the same Oppserve daily and provider hard budgets. Provider throttle responses are deferred for a later scheduled run. No test inference or production extraction run was started as part of setup.
- Commit `7f5aaa2e940431e2cd2135e88a1b976653e547b4` is deployed to Pages deployment `adaa2456-9f57-418a-86b1-583679e064d6`; its build and deploy stages succeeded. Worker `app` version 34 is at 100% and includes the encrypted `OPENROUTER_API_KEY` binding. The production page and client bundle return HTTP 200 and include the fallback status UI.
- Production failover has not yet been observed because no Gemini 429 was intentionally triggered. The next genuine Gemini quota response will exercise the fallback; do not start an extra inference just to test it.

## Candidate relevance hardening (2026-12-04)

- Extraction now requires the exact candidate page to contain a concrete current/future opportunity and a material connection to a supported field. Generic organization profiles, About/contact pages, broad calendars, irrelevant news and source prestige alone are not enough. Triage separately rejects generic pages and cannot auto-publish an item with no supported fields.
- Automatic source setup no longer falls back to monitoring a homepage when no feed/API/sitemap/recognized collection endpoint was found. HTML parsing no longer creates a candidate from page title alone and filters generic navigation and sitemap links.
- Production Worker `app` was deployed with version `bf15228d-12c8-4df2-a032-8a469994a52f`; build and Worker upload succeeded. A real Gemini extraction and resulting candidate-quality review are still needed to confirm end-to-end behavior.
