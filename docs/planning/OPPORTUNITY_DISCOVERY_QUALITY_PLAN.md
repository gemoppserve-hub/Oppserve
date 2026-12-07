# Opportunity discovery quality implementation plan

Status: the 2026-12-04 deployment notes below are historical. The refined current contract is recorded here on 2026-12-06 and is implemented in the shared prompt module in source; deployment and live behavior must be verified separately. Scheduled search uses Groq browser search. Scheduled text-only work tries Gemini first and falls back to Groq. The staged workflow retains future and status-uncertain concrete opportunities as clearly labeled potential leads, while excluding expired, explicitly closed, completed, or unverifiable records. Manual and scheduled Stage 4 responses are saved first and safely reconciled into staff review without repeating provider work.

## Refined workflow contract (2026-12-06)

All staff-run and scheduled stages use the same prompt definitions and carry the complete prior-stage result forward. Search-source priorities never restrict the search domains. No stage may silently shorten its input; prompts and responses can be saved up to 1,000,000 characters, and larger values must fail with an explicit message. Exact source URLs and short supporting quotes remain attached to each lead.

1. **Find leads:** use live search across the relevant disciplines and opportunity types. Prefer the established source list as a search aid, then search beyond it. Return specific announcements, not generic organization pages. Keep plausible future or status-unclear leads for verification.
2. **Verify opportunities:** inspect each lead's specific page and preserve one decision: `OPEN_NOW`, `OPENING_LATER`, `STATUS_UNCONFIRMED`, `CLOSED`, or `UNVERIFIABLE`. Reject a stated application deadline before the as-of date, explicit closure, completed events, and leads whose existence or source cannot be verified. Future deadlines and future opening dates remain eligible. A specific opportunity with uncertain application status remains a potential lead and must not be described as open.
3. **Classify:** apply canonical fields, interests, type, and format only from cited facts. Preserve the decision and source/trust distinctions. Do not upgrade uncertainty, infer missing details, or drop a concrete future lead solely because its application status is unclear.
4. **Prepare for staff review:** emit one exact-schema item for every retained lead, including its `leadStatus`, clear public wording, source role, exact source URL, and concise evidence. Only `CLOSED` and `UNVERIFIABLE` records are omitted. Save the full stage result before queueing; retries reconcile saved input and never repeat inference.
5. **Investigate accepted items:** after staff accepts a lead, search only that item for supported missing details. Apply evidence-backed updates as suggestions to its private draft; do not publish automatically.

Public cards distinguish `Open`, `Potential lead`, and `Closed`; summaries say “opening later” with a cited date or “application status unconfirmed” when appropriate. Source authority, Oppserve source trust, and application status remain separate. Pending or suggested sources can still be published under the existing editorial rules and display their not-vetted label.

## Objective

Make Oppserve reliably find and present timely, actionable opportunities across archaeology and Egyptology, conservation, collections, museums, heritage, architecture, digital heritage, history, education, and publishing. Each presented item should link to the specific announcement and distinguish sourced facts from unknowns. The workflow should find a useful pool without turning generic institutional pages into opportunities.

Oppserve should be an organized interface for a sequence of carefully designed inference prompts, each with a scoped task and a consistent output contract. Model judgment should drive lead discovery, qualification, classification, and targeted follow-up research. Retrieval, validation, taxonomy mapping, and app routing support those inference stages by supplying evidence and enforcing reliable boundaries; registered-source URL parsing is not the discovery strategy.

The production snapshot reviewed on 2026-12-04 is historical evidence for planning: the latest update reported zero new candidates, ten existing items assessed, six sent to staff review, four suppressed, and zero published. The ten candidates visible in the review queue were all AIC pages. Eight of twelve trusted sources were enabled; CRE Bonn and ICE XIV had failed latest checks. Recheck these states before implementation or deployment.

## Guiding constraints

- Treat each stage as a prompt-based inference request with versioned instructions, explicit inputs, and a validated output schema. Keep stage boundaries visible so each request has one job and its result can be reviewed.
- Every discovery run uses a model with live search and citation capability to find leads. Groq `openai/gpt-oss-120b` is primary for search and qualification. Record request time, the as-of date, freshness checks, provider, and prompt version.
- Feeds, search results, and links are leads. A specific announcement page and its evidence are required before an item can advance.
- Do not infer source trust from opportunity quality or opportunity quality from source trust.
- Preserve the registered-source safeguards for that legacy workflow. For model-cited URLs, use a separate one-time public-web retrieval policy with equivalent SSRF, redirect, robots, response, evidence, and publication protections; the trusted-host list must not act as the search allowlist.
- Funding silence remains unknown. AI publication remains separate from administrator verification.
- Later stages use ordinary prompts with the preceding stage's evidence and structured facts. The stages build on each other through explicit, validated outputs rather than one oversized prompt or a custom extraction feature.
- The existing extraction URL Context capability only reads candidate URLs already supplied to it; it does not discover new URLs. Search result text and model summaries remain leads, never evidence for catalogue claims.
- Search queries and provider calls run online. Do not add local provider credentials or call real AI providers locally.
- Keep provider connectivity, extraction quality, and source discovery as separate diagnostics. Do not infer provider quota from app counters.
- Groq is primary for live-search stages. OpenRouter `openrouter/free` may fall back only for text-only stages; it must not replace a live-search request unless it independently supports the required search capability. Do not route to a paid model. Future providers should plug into a shared stage interface.
- The established trusted-source list is prompt context: use it to prioritize search targets, query phrasing, and source diversity. It must not constrain results to those domains, and it is not polled or parsed as the lead-generation mechanism. Retire that legacy collection path; reuse only specific safety or provenance components if needed for model-discovered URLs.

## Current implementation and required changes

The legacy ingestion path is organized around trusted-source polling. A new manual prompt workflow covers lead discovery, qualification, classification, review formatting, and approved-item follow-up, with run/stage records persisted in D1. Exact-page retrieval and routing into the existing editorial/catalogue workflow remain future work.

| Current structure | Current contract | Required change for prompt-led discovery |
| --- | --- | --- |
| `sources`, `source_specialties`, `source_collection_policies`, `source_allowed_hosts` | The trusted list has ratings/specialties, while collection policies and host/path rules control retrieval. | Keep source metadata as prompt context. Do not use collection policy or approved hosts as a discovery allowlist. Add a one-time safe fetch path for cited URLs from any public domain. |
| `worker/index.ts`, `scheduler.ts`, `scheduled-source-setup.ts` | Cron configures and polls registered feeds/listings; the daily model stage processes candidates made by those jobs. | Replace polling as the discovery scheduler with durable prompt-led runs. Keep catalogue, identity, and alert schedules. Retire source setup/polling after cutover. |
| `manual_discovery_runs`, `manual_discovery_run_sources` | A staff run starts by queuing registered sources, then moves from `collecting` to `extracting`. | Reuse the durable run ID, lease, and progress pattern, but represent prompt stages and outcomes rather than source scans. Store date window, request time, prompt version, stage states, and counts. |
| `source_candidates`, `source_candidate_ai_jobs` | Each candidate requires a source and source-fetch run; parser kind is RSS/Atom/API/HTML. AI work is keyed to that candidate. | Do not force search leads into the parser schema. Add durable discovery-lead and stage-result records keyed to a discovery run, including citation metadata, URL identity, fetch result, evidence, and disposition. |
| `batch-url-inference.ts`, `gemini-triage.ts` | URL Context inspects supplied URLs; text triage assesses supplied facts and cannot browse. | Add separate versioned prompt modules for live-search discovery, exact-page qualification, taxonomy/classification, and approved-item enrichment. Give each a validated input/output schema. Do not turn URL Context into the search stage. |
| `safe-fetch.ts`, `source-policy-store.ts` | Retrieval is restricted to registered hosts and approved paths. | Reuse transport defenses, but add one-time public-web fetch validation for cited URLs: HTTPS only, no credentials, nonstandard ports, private/local destinations, revalidate redirects, enforce robots policy, MIME/size/time limits, and never create persistent source trust or monitoring from a fetch. |
| `src/domain/candidate.ts`, `candidate-store.ts`, `candidate-review-store.ts` | Source candidates use source-scoped identity and appear in the candidate review queue. | Add a separate lead/review representation for model-found URLs. Dedupe globally by canonical URL and likely opportunity identity, retaining multiple discovery paths. Keep source candidates compatible during migration. |
| `src/domain/opportunity.ts`, `extraction-contract.ts`, catalogue D1 tables | Catalogue records use canonical enums, claims, sources, and evidence. Publication validates the record and its evidence; source trust is a separate public signal. | Keep the existing catalogue contract as the final adapter target. Map validated claims to `opportunityRecordSchema`, `opportunity_claims`, `evidence_observations`, and taxonomy joins only after validation. Permit staff publication from trusted, pending, or suggested sources; mark untrusted-source cards clearly. |
| `opportunity-draft-store.ts`, `auto-publish-opportunity.ts`, editorial routes | Staff publication requires a prepared record and evidence; automated monitoring and publishing remain separate. | Send qualified leads to one publication review. Let an editor or administrator publish from that review when the prepared record passes the evidence checks. Preserve private drafts only for incomplete work. Source trust must not be inferred from staff publication. |
| `ai_provider_usage_events`, `OperationsPreview.tsx` | Usage events distinguish extraction, triage, and candidate review; run reporting is source/batch oriented. | Add task labels for search, qualification, classification, and enrichment. Report per-stage prompt attempts, leads, page retrievals, outcomes, failures, and provider-reported usage without combining providers or estimating quota. |
| `ai-provider-config.ts`, Gemini/OpenRouter adapters and services | The legacy pipeline uses Gemini first and OpenRouter for selected failures. | The prompt-led workflow uses Groq first for discovery and qualification. OpenRouter is fixed to `openrouter/free` and is eligible only for text stages unless its search capability is separately verified. Centralize provider selection behind stage policies with declared capabilities and normalized results. |

The canonical taxonomy is in `src/domain/taxonomy.ts`; prompts may propose only its IDs for fields, interests, opportunity types, and formats. Generate trusted prompt context from active source records and their specialties, trust rating, category, name, and homepage. Describe these as prioritized starting points and explicitly allow other sources. Never include staff identity, reader preferences, or saved items.

**Provider contract:** define a task request with task/version, validated input, required capabilities, and output schema. Each adapter declares capabilities such as `web_search`, `grounded_citations`, and structured-response support, and returns normalized output plus provider/model/usage metadata. The prompt-led workflow chooses Groq first, followed by eligible free adapters; the current UI permits the fixed OpenRouter free route only on text-only stages. Retry only on explicitly classified provider-native quota/rate-limit or transient outcomes. Validate every fallback against the same schema and evidence rules before advancing. If no fallback meets a stage's requirements, persist the provider outcome and leave that stage queued/deferred. No user-selected model and no automatic paid fallback.

**Compatibility rule:** never reinterpret an RSS-derived `source_candidate` as a model-discovered lead. Keep the lead identity, evidence trail, and stage status distinct until the final validated adapter. Existing candidate review and publication behavior should keep working during migration.

### Proposed durable records

Use an additive D1 migration rather than overloading `source_candidates` or dropping the existing manual-run history:

- `opportunity_discovery_runs`: run ID, trigger (`staff` or `scheduled`), optional staff principal, explicit date window, requested/started/finished timestamps, state, lease, prompt-version set, and per-stage counts. Replace the source-scan meaning of the current manual-run UI; retain `manual_discovery_runs` rows for historical reporting until migration is complete.
- `opportunity_discovery_leads`: run ID, stable lead ID, normalized cited URL, reported URL/title/snippet, query family, citation/grounding metadata, surfaced time, optional matched trusted `source_id`, duplicate link, current stage/disposition, fetch status/final URL/content type, and short evidence excerpts. Enforce uniqueness by run plus normalized URL and keep cross-run dedupe identity.
- `opportunity_discovery_stage_results`: lead/run ID, stage name, prompt version, provider/model, state, attempt/retry/lease fields, validated structured result JSON, safe error code, and timestamps. Store outputs and short quotes, not full page bodies or raw provider payloads.
- `opportunity_enrichment_proposals`: existing opportunity/draft ID, approved investigation request, missing field paths, proposed patch JSON, evidence references, state (`proposed`, `accepted`, `rejected`, `applied`), reviewer, and timestamps. Never update staff-verified claims directly from the model.

Add indexes for active-run leasing, due-stage selection, lead status/date, normalized URL identity, and outstanding enrichment proposals. Keep provider usage in `ai_provider_usage_events`; add task enum values through a new migration and preserve provider-specific accounting. The current `manual_discovery_runs` counters and `manual_discovery_run_sources` table are source-centric, so do not silently reuse their columns to mean model searches or qualified leads.

**Source association:** if a cited domain matches an existing source, link it and record that source's trust state at discovery time. If it does not match, retain the URL/evidence in the discovery record and create a `suggested` source profile only when needed to route a qualified item into existing catalogue foreign keys. Never create it as trusted or enabled. A source's trust decision remains a separate staff action.

## Phase 0 — Establish the quality baseline

1. Create a dated benchmark of opportunities a researcher can still act on. Use the manually curated comparison as a seed only after checking that each item is open, upcoming, or rolling at evaluation time.
2. Cover relevant fields and opportunity types without geographic quotas. Record exact announcement URL, current application/open state, future event/deadline dates, eligibility, format, fee/funding evidence, supported field, and a human relevance/actionability label. Past events and closed calls are not positive results and are not an archive target for this release.
3. Run current discovery at a recorded observation time. Label results as actionable now, closed/past, generic, unrelated, duplicate, or retrieval/provider failure. Closed/past examples may be retained only as negative checks for stale-result rejection.
4. Measure precision, recall of currently actionable benchmark items, exact-page fetch success, field/date accuracy, trusted-source coverage versus new-source yield, source diversity, and staff-review burden. Keep the benchmark private and retain only short verification excerpts.

**Exit check:** a reviewer can reproduce why each benchmark item qualifies and compare current output to it without relying on model scores.

**Code touchpoints:** benchmark artifacts and reporting only. Do not change `source_candidates` or the live scheduler in this baseline step.

## Phase 1 — Groq searches and returns leads

1. Use Groq's built-in browser search for the discovery request. Give the prompt the established trusted-source list as prioritized context, not an allowlist. Apply the staff-selected as-of date rule: the application/submission route must be open or rolling on that date, and any stated deadline must not have passed; future deadlines remain eligible while the route is open. Exclude expired or closed calls. Do not impose geographic quotas.
2. Request only a structured lead list: cited URL, result title, brief reason it may fit, query family, and observation time. Do not ask this stage to create catalogue records or assert eligibility, funding, dates, or taxonomy as verified facts.
3. Accept only URLs present in the search citation metadata. Do not accept model-invented URLs or treat the model's summary as evidence. The next stage fetches the exact announcement page and determines whether it is a current, qualifying opportunity.
4. Preserve search queries, citation metadata, request time, and requested date window for provenance and freshness debugging. Do not interpret surfaced query metadata as a complete list of searches or a billing counter.
5. Deduplicate by normalized URL and likely announcement identity across batches and existing source leads, retaining all discovery paths.
6. Start with staff-triggered shadow runs while verifying the production project/key uses the intended free plan and stops at provider quota without paid usage. Do not enable billing or paid fallback. Recheck Google's [current pricing](https://ai.google.dev/gemini-api/docs/pricing) and grounding terms against the production model/key before activation; one prompt may issue multiple searches, so app request counts are not a quota meter.

**Exit check:** one Groq browser-search stage produces a traceable lead list across the target areas; every lead has a provider citation URL and remains separate from qualified opportunity candidates.

**Code touchpoints:** the current staff UI uses Groq's `browser_search` tool and a versioned prompt. Next, persist run and lead records in a new store and migration; add safe cited-page retrieval and route search only to a provider that declares live search and citations. Do not call `collectConfiguredSource`, insert into `source_candidates`, or fall back to RSS collection for this stage.

## Phase 2 — Retrieve and qualify each exact announcement

1. Fetch the supplied lead URL, capture final URL/status/content type/title/time, and extract main/article text where possible. This exact page becomes the evidence base for the next stage.
2. Preserve URL, redirect, response-size, and robots protections. A search result from an unregistered host cannot currently pass `source-policy-store.ts` and `source_allowed_hosts`. The target is a constrained one-time lead fetch with HTTPS/SSRF/redirect/robots protections that does not trust or monitor that domain on an ongoing basis. Record blocked, failed, and successful retrieval distinctly from opportunity relevance.
3. Ask a separate qualification/extraction stage whether the exact page describes a specific current or future participation route, and extract initial facts with short exact quotes. Reject generic pages, organization profiles, calendars, service directories, expired calls, and items that only link elsewhere.
4. Treat page retrieval errors as per-lead outcomes with precise reason codes and retry rules. One blocked or malformed URL must not prevent unrelated leads from continuing.
5. Keep borderline or not-yet-retrievable leads in the discovery lead queue, not the qualified-opportunity queue. Do not require the source domain to be in the trusted list to show a lead to staff.

**Exit check:** each qualified opportunity is supported by its exact announcement page and has an actionable current/future route; all other leads carry a review/rejection/fetch-failure reason.

**Code touchpoints:** factor reusable transport checks from `safe-fetch.ts`; add a separate discovered-URL policy path rather than weakening `checkSourceUrl`; store fetched evidence and qualification results in lead-stage records, not `source_candidates`; add a qualification prompt over transient page text. Persist only short supporting quotes and structured facts.

## Phase 3 — Normalize, deduplicate, and classify

1. Convert extracted values into canonical internal claims. Validate URL identity, dates, open state, amounts/currency, taxonomy IDs, duplicate state, and evidence bindings deterministically. Preserve both discovery-page evidence and any directly linked official announcement evidence with their authority roles.
2. Let the configured text-stage provider propose relevant research fields, interests, opportunity type, event scope, and participation format only from canonical enums. Reject invented labels and unsupported tags.
3. Separate opportunity relevance, source trust, freshness, and confidence. High source trust cannot compensate for weak topical fit or non-actionability.
4. Keep funding, eligibility, costs, dates, and other unstated facts unknown. Conflicting evidence must be represented as conflicting and sent for review.

**Exit check:** every qualified record has canonical, validated values or an explicit unknown/conflict state; duplicates and stale items have deterministic dispositions.

**Code touchpoints:** add a taxonomy/classification prompt and strict output schema using `src/domain/taxonomy.ts` and validate against `src/domain/opportunity.ts`. Implement cross-run URL/opportunity deduplication before final record creation. Report source trust, freshness, topical fit, and model confidence as separate dimensions.

## Phase 4 — Map clean records to Oppserve and route them

1. Add a versioned adapter from the normalized internal record to the exact Oppserve candidate/draft/catalogue API schema. Model output must never write database rows or app wire objects directly.
2. Route incomplete or uncertain taxonomy/actionability results to the appropriate staff review queue, with source evidence and reason. Route qualified items from non-trusted domains to staff review even when model confidence is high. Only items meeting the existing trusted-source and publication safeguards can enter the auto-publication route.
3. Keep search leads, extraction candidates, taxonomy-review items, private drafts, published records, and administrator-verified records as visibly distinct states.
4. Preserve provenance from retrieval result and query family through exact page, extracted claim, editorial decision, and final app record.

**Exit check:** every routed record validates against the existing application schema, appears in the right queue, and can be traced back to its source evidence.

**Code touchpoints:** create one adapter from validated stage records to existing opportunity/draft stores and evidence/claim rows. Extend editorial routes/stores so a qualified item with an untrusted or not-yet-registered source can enter staff review while trusted-source-only auto-publication stays intact. If the source foreign key requires a row, create it only as `suggested`/`pending` through source-registry semantics; never trust it solely because a model cited it. Show source trust separately from opportunity judgment in the review UI.

## Phase 5 — Find missing details for approved items

1. Run a deterministic completeness detector only on items explicitly approved for deeper investigation. It should identify which important fields are missing, unknown, conflicting, or stale and why each field matters.
2. Investigate only those gaps, preferring the same official announcement and directly linked official application/funding/eligibility pages. Do not restart broad discovery or re-extract every lead.
3. Return proposed updates as a schema-valid patch containing field path, proposed value/state, exact source URL, quote, retrieval time, and confidence/provenance. Never silently replace an existing staff-verified claim.
4. Validate and merge only supported claims. If no reliable source states the detail, preserve `unknown`; the enrichment stage must not fill gaps by inference.
5. Route the patch back to the matching review/approval state. Enrichment is not itself approval to publish or administrator verification.

**Exit check:** approved items are enriched only where authoritative evidence exists, every changed claim has its own citation/quote, and unsupported gaps remain visibly unknown.

**Code touchpoints:** use existing editorial drafts and evidence as input, add a targeted investigate action for approved items, and persist proposed field patches before applying them. Reuse the one-time safe fetch path. Enrichment may investigate only the item's named gaps, not restart discovery.

## Phase 6 — Measure, stage, and release

1. Run the benchmark through the full staged flow and compare currently actionable opportunities at the same observation time; do not count past events as catalogue successes.
2. Report a funnel by search query family, source, and stage: search calls; cited leads; unique pages fetched; qualified/rejected leads; rejection/fetch reasons; classification outcomes; enrichment changes; review decisions; publications; and stale/duplicate suppression.
3. Report quality metrics without setting numeric release thresholds at first. Decide precision/recall targets only after the full staged flow has been exercised across a representative actionable benchmark and reviewed by staff. Evidence matching, canonical schema validity, and exclusion of closed/past opportunities remain correctness requirements throughout.
4. Stage the flow: benchmark; prompt-led lead selection in shadow mode; exact-page qualification; classification and app mapping; approved-item enrichment; then feed ranking.
5. Compare Groq's lead selection with staff-labeled results before broadening automation. Confirm browser-search behavior, provider-native limits, capability routing, and cited-URL safety before enabling scheduled processing.
6. Deploy only after the relevant source, migration, UI, and runtime checks pass. Verify the live lead funnel, exact-page evidence, queues, public feed, and provider telemetry separately. Connectivity success is not a quality sign-off.

## Decisions to settle before implementation

- Search runs are staff-triggered first. No scheduled cadence is authorized until the staged results are evaluated.
- For the initial prompt benchmark, apply the user's explicit deadline rule: the route is open/rolling on the as-of date and any stated application/submission deadline is on or before it. Future event dates do not change that test.
- Do not add geographic quotas or build a past-event/proceedings archive in this release.
- Defer precision/recall release targets until the staged flow has been evaluated against a sufficiently representative actionable benchmark.

## Suggested work sequence

1. Baseline and benchmark.
2. Persist Groq live-search lead discovery in shadow mode, with citation validation and capability-aware free fallback routing for text-only stages.
3. Add safe exact-page retrieval and separate qualification/extraction.
4. Normalize, deduplicate, and classify against canonical taxonomy.
5. Map valid records to Oppserve schemas and route them to the correct editorial states.
6. Add targeted missing-detail investigation for approved items only.
7. Evaluate ranking, stage, deploy, and verify production quality. Retire legacy RSS/registered-source polling and parsing as lead generation; reuse only specific safety or provenance components needed to fetch model-cited URLs. Add future providers through the shared adapter/capability contract and stage policy, without rewriting prompt stages.
