# Discovery pipeline: implementation and live status

This is a current implementation map. Product and hosting decisions are recorded in [PROJECT_DECISIONS.md](PROJECT_DECISIONS.md).

## Scheduled path

1. **Prompt discovery.** Once daily at 01:00 UTC, the Worker creates a durable research run. The minute cron advances one saved prompt stage at a time. Stage 1 searches the live web with Groq `openai/gpt-oss-120b`; the trusted source list is included as a priority list, never as a search limit or URL parser input.
2. **Live verification.** Stage 2 searches the specific announcement/application page and classifies each lead as `OPEN_NOW`, `OPENING_LATER`, `STATUS_UNCONFIRMED`, `CLOSED`, or `UNVERIFIABLE`. Future deadlines are allowed; a deadline before the as-of date, an explicitly closed route, or a completed opportunity is rejected. A concrete opportunity with unclear current status is retained as a potential lead, never called open. A future event date is not a submission deadline.
3. **Classification and draft preparation.** Stage 3 maps supported facts to canonical taxonomy without changing the verification status. Stage 4 preserves the lead status, public-facing caveat, source authority, exact source URL and concise evidence, then saves each concrete lead directly to a private draft. Repairable input and evidence-host issues do not prevent draft creation: the publication checklist links to the affected field and gives a resolution hint. Publication retains its server-side source and record checks. Closed, expired, completed and unverifiable records do not proceed.
4. **Provider routing.** Search stages try Groq browser search, then OpenRouter `openrouter/free` with its native search engine and zero maximum model/search-request price; if no free native route can serve the request, the stage stops. Text-only classification and review-preparation stages try Gemini, Groq, OpenRouter `openrouter/free` with zero model price, then the direct Workers AI model `@cf/qwen/qwen3.8-27b`. The Workers AI fallback is text-only, has a 20,000-byte prompt ceiling and an 8,192-token output ceiling, and does not use AI Gateway or a paid-only model.
5. **Staff investigation.** The optional fifth prompt stage is available for draft items and searches for missing details, applying supported findings as unreviewed suggestions to matching private drafts.
6. **Monitored-source review.** An administrator-started collection run advances one source check or extraction batch per minute. High-confidence extraction creates an unreviewed private draft instead of publishing immediately. Those drafts use the same weekly publication gate and seven-day urgency exception as prompt-discovered drafts; lower-confidence items remain in the review path.
7. **Other scheduled work.** The 12-hour cron continues Telegram delivery and expired-link cleanup. Monitored-source collection remains administrator-started; its durable run is advanced by the minute cron and shares the scheduled publication gate after extraction.

## Funding and taxonomy rules

- Funding/fee support is `confirmed`, explicitly `unavailable`, or `unknown`; absence of a funding statement cannot become a negative funding claim.
- Preserve eligibility, deadline, amount/currency and covered expenses when supported by exact source evidence. Keep registration costs distinct from travel, accommodation and other participation costs.
- Built-in taxonomy values come from `src/domain/taxonomy.ts`; approved extensions and aliases are loaded from the D1 registry (migration 0048). Unknown source-supported labels are kept out of the active classification and captured with their source quote for administrator review. The draft remains saved if the suggestion store is unavailable. An administrator must explicitly add, map, or dismiss each suggestion; approval increments the registry version and makes the value available to downstream prompts and data paths.
- Each claim retains its original URL and short matched evidence. A model result does not overwrite verified administrator content.

## Resource and retry controls

- Cloudflare Worker cron: staged prompt discovery once daily at 01:00 UTC, advanced one stage per minute tick; Telegram delivery and expired-link cleanup every 12 hours.
- Opportunity discovery uses model live search. The trusted source registry does not gate discovered results.
- Source setup: up to three trusted sources per 12-hour tick. Failed automatic setup is audit-logged and cooled down for seven days so a blocked source does not repeatedly occupy the setup batch.
- AI: no Oppserve-wide daily inference cap or queue-count ceiling. Provider-native limits decide whether each Gemini, OpenRouter or Workers AI call succeeds. HTTP/provider responses and reported token usage are recorded separately. Scheduled text stages use the fallback chain above; OpenRouter's model and native-search request price caps are zero, so the search fallback fails closed when no zero-price native route is available. OpenRouter key spend is fetched separately and is not treated as its free-model request quota. Workers AI neuron usage is not estimated from token counts. Cloudflare currently documents 10,000 free neurons per account per day; on a Workers Paid account, usage above that allocation is billed. This change does not inspect remaining account neurons or impose a shared daily cap, so the live account plan and available quota remain operational checks.
- If a feature control, provider key or required database is unavailable, that stage stops; source collection, the public site and the catalogue remain independently usable.

- Stage 4 saves its prepared response before creating private drafts. Draft handoff retries transient network, timeout, rate-limit, and server failures up to three times; request/schema, source-evidence, authorization, and storage-rule errors stop immediately with a specific message. Canonical taxonomy mismatches on optional labels are omitted per lead; source-linked proposals are captured separately and cannot block draft creation. The workflow verifies each draft’s exact source quote before recording taxonomy proposals. Opening a saved run replays the complete saved Stage 4 response into Drafts after recoverable partial writes, without another provider call. Evidence URLs use the lowercase JSON key `url`; legacy manual output using `URL` is normalized as a key alias without changing the URL value. Repeated opportunities update only evidence-backed missing dates, location, or application status on the existing draft or published card; they never create a second card. Published-card additions retain AI provenance. Unknown `locationLabel` values may be `null`.
- At Stage 4, staff may explicitly save the final JSON array from the copied full external-agent workflow even when Stages 1–3 were not run inside Oppserve or the prompt was copied in another tab/session. That manual action records an import marker and uses the same Stage 4 response validation, Draft creation checks and duplicate handling. Internal provider runs and ordinary per-stage manual results still require the preceding stage.
- Staff-run and scheduled stage prompts come from the same prompt module. The Worker and D1 accept complete prompt and result strings up to 1,000,000 characters each; there is no silent truncation. Larger material is rejected and reported. Review items support up to 100,000 characters each, preserving concise evidence without the former 10,000-character D1 constraint. These new D1 limits require migrations 0036 and 0037.

There is no Oppserve-owned daily source-scan ceiling, daily inference budget, or candidate queue-count ceiling. Do not reintroduce one by interpreting technical per-request batch sizes as total-run caps. See [AI provider usage and limits](AI_PROVIDER_USAGE_AND_LIMITS.md) for provider-specific accounting.

## Provider connectivity check

Real provider calls are online-only. Local provider credentials are intentionally absent; do not configure them or use local tooling to call an inference provider. A connectivity check is limited to a tiny fixed prompt sent through the online app and verifies only that the provider returned a response. It must not use source pages, candidates, preferences, staff identity, or catalogue data, and it does not assess extraction, taxonomy, candidate judgment, or publishing.

The current source has a dedicated standalone connectivity action in the administrator Operations screen for Gemini and OpenRouter. It sends a tiny fixed marker prompt separately through the selected provider's configured online secret, with no source or pipeline data, and reports configuration, connection, authentication, HTTP 429, model/request, invalid-response, and marker-match states separately. OpenRouter is fixed to `openrouter/free`; no user-selected model or paid fallback is accepted. It does not read or update provider-usage counters. The production bundle checked on 2026-12-04 did not yet include this action, so deployment and live provider results remain pending. Do not use extraction or discovery controls as a substitute for the isolated check. Provider-native responses determine quota/rate-limit states; app-side counters do not.

## Security and data handling

- Public opportunity data is not confidential, but the Worker still validates user-supplied URLs and never follows arbitrary external links during extraction.
- Gemini receives public source URLs or public structured facts; OpenRouter fallback receives public page text or public structured facts. Neither provider receives reader preferences, saved items or user identity. OpenRouter's free router chooses among downstream providers, whose retention and privacy practices may differ.
- Staff APIs require Google identity authorization and server-side role checks. Source setup is limited to trusted registered hosts and robots-allowed URLs.
- Full copyrighted page text is not stored as a lasting research archive; retain only useful metadata, structured facts and short evidence excerpts.

## Earlier production status (2026-12-03)

- Public site: **https://oppserve.pages.dev/**. Cloudflare Pages and Worker service `app` are connected by the `OPPSERVE_API` service binding. The `app.gemoppserve.workers.dev` host is a Worker endpoint, not the public app URL.
- Pages and Worker deployments both show commit `e45cbdb` as Ready. Production D1 contains migration `0025_ai_triage_and_publication_origin.sql` structures.
- Google sign-in at `oppserve.pages.dev` was verified with an approved administrator account.
- The registry contains 12 trusted sources; only ICOM, CIPEG and E-RIHS were monitored at the last read. Public catalogue was empty at the last page check.
- One attempt to monitor AHA Calls returned HTTP 422. This is a source-specific setup failure, not a Pages/Worker connectivity failure. The earlier UI hid the response behind a generic message; source-specific messaging and retry-cooldown improvements are being implemented.
- The first scheduled Gemini run and any resulting AI-published record are still unverified. Check the next scheduled run, admin candidate/review queues, catalogue and provider-reported status before calling the discovery pipeline live-operational.
- The deployment build passed. Automated test suites were not run in that pass.

## Earlier live manual-run diagnosis (2026-12-04)

- Production Pages and Worker are at commit 865b189848fdbba7dce58ee81d26b466554c602b; D1 migration 0026 is applied. The public URL remains https://oppserve.pages.dev/.
- The admin started run 352c4ec8-207a-4725-a5e2-c0e15d108ae1. AIC added 47 candidates, CIPEG added none, and six source checks were deferred. The run ended partial with a generic provider_error.
- At that historical checkpoint, the app’s persisted UTC-day counters showed 8 of 12 source scans and 3,447 of 8,500 inference units used. Migration 0028 removes the source-scan counter and its gate. The old inference counter is historical only; it is no longer read or written by AI calls.
- The manual run was configured to rescan sources before their cadence expired and selected them alphabetically. It therefore checked AIC and then CIPEG despite CIPEG already being checked, while CRE Bonn and EEF NEWS remained unscanned. Source selection must be due-first and cadence-aware.
- The AI queue contained per-candidate D1 records, but the provider call batches up to seven candidates from one source. The first failed batch contained seven IAE candidates; 40 AIC candidate jobs remained queued. A queue record is not a provider request.
- The Worker calls Google Gemini API directly at generativelanguage.googleapis.com; Cloudflare Workers AI is not used for this inference. The configured Gemini 3.5 Flash-Lite model is listed as supporting URL Context in [Google’s URL Context model list](https://ai.google.dev/gemini-api/docs/url-context#supported-models).
- The failure status was discarded by the current error mapper, so its provider-side cause is not yet known. The source changes add status-only error reporting, due-first manual source checks, and source-grouped AI batching. They have passed a production build and lint; deployment and a new live Gemini result are still pending.

## Latest production check (2026-12-04)

- Repository commit `bf3da5f768823d296bfc57d611953e9e8dcc1124` is live on Pages deployment `11121d92-8d39-4492-8abb-c03bd5def88b`; `https://oppserve.pages.dev/` returns HTTP 200 and serves the updated frontend bundle.
- Worker `app` version 30 is live at 100% on deployment `7bed93fa-52e4-42d9-8dae-8f233cf490d4`. The deployment replaced script content while preserving Worker configuration and bindings.
- Admin run `bee2717e-dea9-43cf-9663-60b0a1549ae0` ended partial with `candidate_page_unavailable`; source-page retrieval stopped the batch before Google Gemini. No Google quota response was received during that run.

## Current provider-accounting change (2026-12-04)

The application-wide AI budget has been removed from extraction, triage, candidate review, scheduling, configuration, and the admin dashboard. The nightly scheduler now keeps processing provider-sized batches until the due queue is empty or a provider call returns a non-success state; there is no two-batch daily cap. D1 stores provider-isolated response telemetry. Gemini quota metadata is shown only when returned by Google; OpenRouter key spend is read live from its key-status API and is not equated with free-model rate limits; Workers AI token usage is reported as returned while neuron usage remains a Cloudflare dashboard value. See [AI provider usage and limits](AI_PROVIDER_USAGE_AND_LIMITS.md).

Migration `0027` is applied in production. Worker version `62adfddc-5ba3-45df-82a1-0d64af10718b` is live at `https://app.gemoppserve.workers.dev`; the public catalogue API responds and the admin operations API rejects anonymous requests with HTTP 401. The live Pages HTML references the provider-isolated dashboard bundle; that bundle contains the new provider-status UI and no legacy combined AI inference meter. The production telemetry table currently has no AI provider events, so provider remaining quota is correctly unknown until a real inference response is recorded. No live provider inference was run as part of this deployment.
- From this deployment, Gemini HTTP errors retain only safe diagnostic fields: HTTP status, normalized provider status, sanitized quota metric/id, and provider retry delay when supplied. Admin run status reports which known quota category was reached. Telegram and shared-save controls remain separate app features; they do not gate source scans or AI inference.
- `npm run build` passed before deployment. No tests were run in this pass. A successful live Gemini request and resulting catalogue record remain unverified; the next run that reaches the provider is needed to distinguish Google quota from request/model/configuration failures.

## OpenRouter fallback setup (2026-12-04)

- Created the dedicated OpenRouter key `Oppserve free fallback`, with no expiration, and saved it as encrypted Worker secret `OPENROUTER_API_KEY` for the production `app` Worker only. The value was not placed in source control or revealed in chat.
- The OpenRouter account showed $0.00 available and no payment method. OpenRouter's UI rejects requests when a key has a $0 limit, so this key has no per-key credit limit. The application hardcodes `openrouter/free`, and no user-controlled model or paid model fallback exists. Recheck the account before adding credits or changing provider configuration.
- Both OpenRouter extraction and triage require valid structured JSON and measured token metadata. Source extraction uses previously fetched approved page content, not external URL browsing, then passes results through the existing quote binding, date verification, taxonomy, review-confidence, and publishing gates.
- Commit `7f5aaa2e940431e2cd2135e88a1b976653e547b4` is live on Pages deployment `adaa2456-9f57-418a-86b1-583679e064d6`; Cloudflare reports successful build and deploy stages. Worker `app` version 34 is active at 100%, with `OPENROUTER_API_KEY` present as an encrypted production secret.
- The production page and its client bundle return HTTP 200; the live bundle includes the fallback status UI. No provider inference was initiated to avoid consuming quota. Actual 429 failover remains unobserved until a future Gemini quota response.

## Cap-removal deployment checkpoint (2026-12-04)

- Commits `0bd8a31` and `01141da` removed the nightly AI batch cap and app-owned source scan caps. D1 migration `0028_remove_source_scan_budgets_and_run_source_ceiling.sql` was applied.
- Worker `app` version `68878fdd-b9dc-49dc-96fc-b9c44eb62440` was deployed. The Pages public site returned HTTP 200 and the served frontend bundle reflected removal of the source-scan panel and retired cap messaging.
- Local build plus ingestion, operations, and AI smoke checks passed. These results validate the local implementation. The Pages/Worker deployment confirms delivery of the change, not successful live Gemini inference.
- No inference run was started for this documentation update. Do not use an older live-run snapshot as the present run state; verify the admin run record before reporting current activity.
