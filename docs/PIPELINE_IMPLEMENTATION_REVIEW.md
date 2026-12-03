# Source-to-opportunity pipeline review map

This note maps the approved discovery design to the current implementation. It is a review aid, not a deployment checklist or a claim of production validation.

## Pipeline path

1. **Source registry.** Migration `0023_seed_priority_source_network.sql` adds the initial set: ICOM, CIPEG, AIC, IIC, CRE, E-RIHS, EEF NEWS, Heritage Research Hub, and AHA Calls. Migration `0024_seed_ice_xiv_priority_source.sql` adds the International Association of Egyptologists and the user's named ICE XIV event site with archaeology, history, collections, and publishing tags. ICE XIV's official RSS endpoint is prefilled but disabled pending an administrator's policy/robots review. Trust does not generally enable collection. The ICOM RSS policy is separately seeded because earlier migrations already treated it as reviewed.

   **ICE provenance:** The [IAE ICE page](https://www.iae-egyptology.org/ice-international-congresses-of-egyptologists) identifies ICE XIV in Paris in 2027 and links to the [official event site](https://ice14.sciencesconf.org/). The event site links its [RSS feed](https://ice14.sciencesconf.org/feeds/rss); these URLs are seeded as disabled until an administrator reviews the collection policy.
2. **Collection policy setup.** Administrators can set exact host and path rules. The policy editor can inspect an already-trusted source's `robots.txt` and homepage for declared feeds, sitemap entries, and common sitemap paths. This returns suggestions only. It does not certify terms, approve item-page paths, save a policy, or turn collection on.
3. **Bounded retrieval.** `worker/ingestion/scheduler.ts` runs a maximum of three due sources per sweep. `worker/ingestion/safe-fetch.ts` enforces HTTPS, exact hosts, reviewed paths, response and time limits, redirect limits, and live `robots.txt` decisions. RSS, JSON Feed, HTML listings, sitemap documents, and a bounded sitemap-index depth are handled by `worker/ingestion/collect-source.ts` and its parsers.
4. **Candidate and source discovery.** Announcement links become deduplicated `source_candidates`. Links to unfamiliar domains create disabled `suggested` source records with a referring-source audit entry. Their candidates remain review-only until the domain is approved and its collection policy is configured.
5. **AI extraction.** New eligible candidates enter `source_candidate_ai_jobs`. A provider interface in `worker/ingestion/batch-url-inference.ts` currently has a Gemini URL Context adapter. Each request contains at most 10 exact candidate URLs. The scheduled queue admits at most 50 new jobs per sweep and caps active queued/processing work at 100.
6. **Evidence and editorial review.** The Worker independently fetches each candidate page under the approved source policy, caps the page at 128 KB, and keeps extracted text transient for quote checks. Gemini output must match the structured schema, including quoted actionability assessment and the app's canonical research-field IDs. Each suggested field has to include a matching source quote. Claims without exact quote matches become unknown; failed URL retrievals produce unknown claims. A date receives `iso_date` only when the quoted source text contains exactly one unambiguous date matching the normalized ISO date; ranges, ambiguous formats, and mismatches remain `needs_review`. The default staff queue hides candidates with evidence-confirmed expired deadlines, or expired event dates without a future deadline; those records remain available through “Show older announcements.” Candidates without publication dates age from their first observed timestamp, and explicit future years or verified future dates keep them visible. The staff review view still flags past dates, with an extension reminder for expired deadlines. Results are stored as suggestions and are never published or dismissed automatically.

## Resource and safety gates

- Source scans have an aggregate daily budget and a three-source-per-sweep cap.
- AI work requires the deployment environment settings, an API key, and the D1 `ai_extraction` control. The checked-in Gemini URL Context flag is disabled; no API key is included in the repository.
- AI budget is reserved before candidate-page fetches. Gemini rate-limit responses defer work until the next UTC day. The 180-day/future-year freshness rule is applied when enqueueing and again before claiming queued jobs; aged queued jobs are marked stale and skipped.
- The source catalogue is public, but editor and administrator actions remain protected. The provider receives approved public page URLs and retrieves those pages itself; the Worker's locally extracted text, reader preferences, and reader identity are not included in the inference request.
- Google's current documentation lists URL Context support for `gemini-3.5-flash-lite` and a limit of 20 URLs per request; Oppserve uses a lower cap of 10. The implementation uses `generateContent`, which Google now calls legacy but says remains fully supported. URL Context itself has no separate fee, but retrieved tokens count as model input. The Gemini free tier says submitted content may be used to improve Google products; the adapter sends only public announcement URLs and generic extraction instructions, never reader preferences or identity. These limits, terms, and prices can change and must be checked again before provider setup: [URL Context documentation](https://ai.google.dev/gemini-api/docs/url-context), [Interactions API overview](https://ai.google.dev/gemini-api/docs/interactions), [Gemini pricing](https://ai.google.dev/gemini-api/docs/pricing).

## Review state

- `npm run build`: passed during implementation.
- `npm run lint`: passed after correcting a hook-rule violation in the endpoint picker; existing non-blocking warnings remain in the repository.
- `git diff --check`: passed; Git emitted only working-tree line-ending notices.
- Local smoke scripts now compare the applied migration count with the migration directory, so the new migrations do not leave their startup assertions stale. The shared count helper passed `node --check`; the smoke scripts themselves were not run.
- Automated test suites were not run in this implementation pass.
- The new D1 migrations have not been applied to a local or production database in this pass.
- No Gemini API key or production credentials were configured, and no deployment change was made in this pass.

## Remaining validation before deployment

- Apply migrations `0022`, `0023`, and `0024` to a disposable local D1 database and inspect the seeded source/policy rows.
- Exercise feed, HTML, sitemap, robots, unknown-domain, and date-freshness cases with controlled fixtures.
- Make one explicit, budget-limited Gemini request with an approved test URL and inspect URL retrieval metadata, quote matching, date labels, and rate-limit handling.
- Review the admin source-policy flow at mobile and desktop sizes, including path scoping for item pages.
- Only after that review, decide whether to enable live source collection or configure provider credentials.
