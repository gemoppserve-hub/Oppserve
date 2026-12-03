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
- Failed automatic source setup is recorded in the administrative audit and is skipped for seven days so one blocked source cannot starve the rest of the network. An administrator can retry a source from its row.
- RSS/Atom entries are discovery leads, never catalogue records by themselves. The daily Gemini URL Context task receives each candidate URL plus the feed title, publication time, summary/excerpt and an explicit evaluation date. Gemini judges relevance and freshness from the linked source page; publication age is not a pre-model rejection rule. Source-domain, URL-scope, evidence, budget and taxonomy checks remain deterministic. A second text-only Gemini call assesses relevance, confidence and disposition. The triage model has its own setting and falls back to the URL Context model until configured separately. The provider adapter is replaceable so OpenRouter can be considered later.
- Candidate jobs are individual durable queue records, not individual Gemini requests. Extraction batches contain up to seven candidates from one source in a single Gemini URL Context request; each completed batch then receives one separate text-only triage request. The queue is ordered by source trust and candidate freshness. The daily Gemini schedule can process up to two full batches when the app’s 8,500-unit daily budget and 10,000-unit hard ceiling permit it. It stops or defers work at the budget boundary; it must not silently create paid usage.
- Administrator-triggered “Update opportunities” runs are durable D1 records. A one-minute Cron Trigger advances one monitored source or one Gemini batch per tick; the admin page polls saved progress and refreshes the candidate queue and operational counts at completion. Closing the page does not cancel the run. There is only one active run at a time. Existing scan and inference budgets, feature controls, reviewed source policies, Gemini classification, and publication safeguards remain in force. If a budget or service gate stops work, the run ends with a partial status and reason instead of appearing successful.
- A non-429 Gemini HTTP failure is retained as a safe status-only code, such as provider_http_403, and logged without the API key, source body, or provider response payload. The status code is needed to distinguish provider configuration, permission, model, and service failures.
- This adds one Worker Cron Trigger (three configured for this Worker, within the current Workers Free account allowance of five). Each progress tick is deliberately bounded for the Free plan’s 10 ms CPU limit. Source checks are spread across minutes rather than held in one long HTTP/background request. [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
- AI may auto-publish only high-confidence, evidence-backed opportunities that pass deterministic URL, date, taxonomy, source and duplicate checks. Ambiguous or lower-confidence candidates go to staff review. Only an evidence-supported finding that a candidate is not an opportunity may be suppressed automatically.
- AI publication provenance is separate from the green administrator-verified mark. Auto-publication never sets admin verification. Staff can correct, archive or verify a listing without losing the original evidence and source link.
- Retain original URLs and short matching evidence excerpts needed to support claims. Do not keep full copyrighted page copies longer than required for extraction and validation.

## Current production record (2026-12-04)

- Public site: **https://oppserve.pages.dev/**. The Worker API service is app.gemoppserve.workers.dev; the Pages app uses its service binding.
- Current Pages deployment: commit `bf3da5f768823d296bfc57d611953e9e8dcc1124`, “Show Gemini quota retry delay in run status”. Worker `app` version 30 is deployed; D1 migration 0026_manual_discovery_runs.sql is applied.
- Google administrator sign-in was observed working during the live manual-run check.
- The registry contains 12 trusted sources, eight enabled for monitoring. The live app catalogue was empty before this run.
- Manual run 352c4ec8-207a-4725-a5e2-c0e15d108ae1 ended partial: AIC added 47 candidates and CIPEG added none; six sources were deferred by the daily scan safeguard. AI inference failed before publishing or triaging any candidate.
- At that run’s end, the app-owned source counter was 8/12 scans and the inference counter was 3,447/8,500 units. These are exact D1 counters, separate from Cloudflare account usage and Google’s provider-side quota.
- Gemini is called through Google’s Generative Language API, not Cloudflare Workers AI. Oppserve’s D1 budgets are deterministic application guardrails and are separate from Google’s project/model quota. When Google returns an error, the Worker now safely records HTTP/provider status, a sanitized quota metric/id, and any retry delay Google supplied. The admin run status distinguishes daily request, per-minute request, token, and unidentified quota limits. It never stores the API key or raw provider error body.
- The latest manual run `bee2717e-dea9-43cf-9663-60b0a1549ae0` stopped with `candidate_page_unavailable` before the Gemini request. Therefore it did not establish whether Google quota was reached. The provider-quota diagnostics are deployed; the next run that reaches Gemini will provide that evidence.
- A successful Gemini extraction and an AI-published catalogue record remain unverified. Confirm the next provider result and resulting D1 state before calling the pipeline operational.
