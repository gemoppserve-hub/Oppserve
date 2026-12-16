# Weekly research automation

Updated 2026-12-16. This document describes the scheduled workflow implemented in the current source tree. It does not claim that these changes are deployed.

## Calendar and task records

- The administrator Weekly Tasks tab shows saved tasks, status, retry date and attempts, and opens the task's saved prompt/result/citations in the AI Playground.
- Administrators can set one core task and one optional follow-up for each weekday. The initial calendar schedules discovery on Sunday and Thursday, refinement on Monday and Friday, verification on Tuesday, older-record updates on Wednesday, and publication on Saturday. Classification is the text-only optional follow-up each day. A follow-up waits for its core task to finish, except classification can proceed while a search core waits for quota. Publication also gets a task when an open draft has a deadline within seven days.
- Each task is a durable D1 row. Its prompt, response, citations, provider/model, outcome and retry metadata survive closing the admin page or a Worker restart.
- The Playground opens a task-specific workspace for every task except discovery, which resumes the four saved lead-finding stages. Verification, refinement, and updates accept the same structured findings format as scheduled work and apply factual changes only after the linked official-page quote checks pass. Classification returns only taxonomy proposals and changes fields, interests, or formats only after the administrator presses the explicit apply action. Publication runs the deterministic eligibility gate directly; it does not rely on a model-generated readiness claim.
- A discovery task resumes from the first stage without a saved result and regenerates that stage's prompt from its saved predecessor response. The task monitor reports that next stage and opens its matching prompt, rather than showing a stale earlier stage.
- The current day's core task is selected before older queued work. A quota-blocked task is eligible again on the next Cairo date, with at most three additional retry days. Successful completed stages remain saved and are not repeated on retry.
- Each research task saves its selected opportunity IDs before work begins. Retries reuse that scope while loading fresh card details, so a retry cannot silently switch records. Verify, refine, classify and update tasks select up to 30 records, prioritizing promised checks and consequential gaps, then records least recently checked; completed checks feed a per-task rotation register so untouched records enter later task scopes.
- Successful source-focused tasks refresh the existing opportunity `checked_at` timestamp for every allowed record listed in `checkedOpportunityIds`, including records with no changed facts. Discovery and text-only classification do not count as source checks. The public API exposes this timestamp as `checkedAt`; cards and details display it as “Last checked.” This reuses the existing D1 column and does not add a second freshness field.
- Factual task results must echo the selected ID and record version. Only IDs the model says it actually checked count as reviewed; a no-change result must list those IDs and use an empty `updates` array. Classification proposes add/remove deltas and preserves existing taxonomy unless a removal is explicitly reviewed and applied.
- Provider limits are not estimated from Oppserve counters. Search stages use Groq and then the free OpenRouter search route. Text-only stages use Gemini, Groq, OpenRouter's zero-cost route, then Cloudflare Workers AI. The provider's own response decides whether the next fallback is attempted.

## Discovery and research updates

- Discovery asks for at most 10 new leads and includes draft, published, in-review and archived identities first observed or evidenced in the three calendar months through the run's as-of date. Older catalogue records are omitted from the prompt; exact identity checks still run against the full catalogue before a new draft is created. Stage 4 rejects more than 10 records instead of silently dropping extras.
- Verification, refinement and update tasks return strict JSON with stable opportunity IDs, exact provider-cited URLs, exact excerpts, and separately stated source authority. Supported changes include application status, event/deadline dates, eligibility, participation fees, participant cost support and location. Before applying a change or resolving a promised-detail check, the worker safely fetches the exact HTTPS page on a host linked to that opportunity and confirms the quote appears in its extracted text. A finding must also be attributed to an official source. Exact official evidence may fill an unknown value or replace an outdated value; the previous evidence remains attached to the claim history. Page text is processed transiently and is not stored by this check.
- Automated additions preserve source evidence. Draft additions remain visible as AI findings; published additions refresh the last-checked timestamp. Unparseable or unsupported results stay in the Playground as `manual_required`.
- Stage 4 records a future detail only when an exact evidence quote explicitly says it will be announced, confirmed, published, released, or opened later. Due items are included in update-day prompts. A recheck resolves only after the supported field has been added; otherwise it remains queued for the next weekly pass.
- Official `opening_later` records also get an application-status recheck on the stated opening date. If that date passes without confirmation, the public card remains visible as “Opening unconfirmed”; when an official check confirms the route is open or closed, the stale opening message is removed.
- Classification tasks produce canonical taxonomy recommendations for Playground review. They do not change fields, topics or formats automatically.

## Monitored sources

- Administrator-started source-collection runs advance one source check or one extraction batch per minute tick and remain resumable after the staff page closes.
- High-confidence monitored-source results are saved as private, unreviewed drafts. They do not go public during extraction; the same weekly and seven-day urgency publication gate evaluates them alongside prompt-discovery drafts. Lower-confidence results remain available for staff review, and suppression requires exact evidence that the page is not an opportunity.

## Duplicate handling

- New discovery results are deduplicated against review items and all catalogue states, and can enrich a matching existing card rather than creating another.
- Update tasks investigate possible duplicates. A merge requires an official-source result cited by the provider and a second deterministic identity match. The records must have compatible editorial states, opportunity types and claims; neither may be Keep private. The canonical card retains both evidence sets, sources, taxonomy and summaries. The duplicate is archived and made private.
- Conflicting dates, costs, eligibility, location, status, incompatible publication states, or waiting promised-detail checks stop the automatic merge and leave the pair for manual review. This favors retaining both records over discarding potentially distinct opportunities.

## Scheduled publication

- The weekly publication task applies a deterministic gate to private drafts. A card must not be Keep private, must have a current or future-opening signal, essential identity/taxonomy/format details, source-backed title and organizer, official status evidence, supported dates where dates are present, safe evidence URLs, and no possible duplicate or conflicting claim.
- `open_now` and explicitly dated `opening_later` drafts can qualify. Unconfirmed status cannot. Source authority is separate from the registry's trust rating; an official announcement need not be on a trusted monitoring list. Paused or rejected sources and unsafe evidence still fail validation.
- The seven-day urgency path evaluates eligible drafts sooner. The system records an audit event for each automatic publication; it does not mark the card administrator-verified.

## Validation boundaries

Local provider behavior is validated with synthetic responses only. The local scheduled smoke covers retry limits, task persistence, monitored-source draft handoff to the shared publication gate, official-source enrichment, promised-detail resolution and duplicate consolidation. The local weekly-playground smoke covers task-specific manual completion, persisted and capped record scopes, rotation to untouched records, taxonomy deltas, blocking unsupported factual changes, and reopening discovery at its next incomplete stage. Editorial/operations smokes cover their existing local routes. These checks do not establish live provider quota, real source accuracy, or production deployment.
