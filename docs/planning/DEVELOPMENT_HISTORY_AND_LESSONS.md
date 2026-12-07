# Development history and lessons

This is a milestone summary, not a complete commit ledger. Deployment IDs and run snapshots belong in the pipeline review and should be treated as historical evidence, not current state.

## Product direction

- Oppserve began as a public, mobile-friendly opportunity catalogue for researchers across cultural heritage disciplines, with field-based discovery, funding details, and optional messaging.
- The user chose minimal researcher data: preferences and saved IDs stay on the device by default; staff sign-in and roles are separate. WhatsApp was deferred; Telegram remains optional.
- A green administrator-verified mark was added as a distinct signal from AI classification or publication. Shared save counts represent community interest, not verification or quality.

## Research pipeline direction

- Collection uses conventional source retrieval and parsing. Gemini is a post-retrieval analysis layer, not the crawler. The established source network includes EEF NEWS, Heritage Research Hub, E-RIHS, ICOM, CIPEG, AIC, IIC, CRE, AHA Calls, IAE, ICE XIV, and CRE Bonn.
- The AI workflow was split by purpose: URL-context extraction of a same-source batch, followed by a separate text-only relevance/confidence triage. RSS and HTML links are leads; model judgment determines whether an actionable opportunity exists.
- Poor generic results, including organizational pages, led to stronger exact-page requirements: a concrete opportunity, supported-field relevance, actionable current/future route, and evidence. Generic About pages, calendars, and prestige-only relevance must be rejected.
- OpenRouter was added as a provider-interchangeable free-router fallback for eligible Gemini failures. Provider usage must remain separate and factual; unknown remaining quota is not estimated.
- App-owned usage caps and source-scan caps were removed in December 2026. Provider-native limits and technical per-request/runtime bounds remain. Source queue rows are not equivalent to provider requests; calls are batched by source.

## Verified implementation checkpoint

As of the documentation update on 2026-12-04, the repository contains cap-removal commits `0bd8a31` (nightly AI batch cap) and `01141da` (source scan caps), with D1 migration `0028_remove_source_scan_budgets_and_run_source_ceiling.sql`. The development record reports a successful local build and smoke checks for ingestion, operations, and AI after these changes. The production deployment snapshot is recorded in [pipeline implementation review](../PIPELINE_IMPLEMENTATION_REVIEW.md). This does not establish that a current live AI run succeeds or that resulting opportunity quality is acceptable.

## Lessons for future work

1. **Keep plans aligned with the user's chosen model.** Do not replace the agreed source network and Gemini-led judgment with a different manual policy/approval workflow without discussing the product-level change.
2. **Batch by source and purpose.** A durable queue can contain many candidates while the provider receives a small number of batch requests. Report both separately.
3. **Make status evidence explicit.** Distinguish collection failure, candidate-page retrieval failure, provider HTTP/quota response, model output validation failure, and publication/review outcome. Never label an unobserved provider quota as exhausted.
4. **Keep discovery, confidence, trust, and verification distinct.** Source credibility helps prioritize review; topical relevance and freshness determine candidate fit; admin verification is an explicit human action.
5. **Evidence every financial claim.** Funding unknown is not confirmed absence. Extract covered expenses and waivers separately when supported.
6. **Prefer focused documentation.** Keep product intent, architecture, repository navigation, operational behavior, and dated deployment history in separate documents. Update the owning document when a contract changes and keep the README as an entry point.
7. **Do not confuse local and live state.** A local build or smoke test verifies local behavior only. A deployment upload or HTTP 200 does not prove the pipeline produced high-quality opportunities.

## Current open validation

- A real Gemini extraction and resulting catalogue/review outcome still require a run that reaches Gemini; prior diagnostics cannot be treated as a successful inference.
- Evaluate the quality, freshness, supported taxonomy, and funding evidence of actual outputs before describing the discovery service as operationally successful.
- Keep these checks documented in the live operations section with timestamped evidence, and do not start a run as part of a docs-only task.
