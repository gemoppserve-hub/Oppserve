# AI provider usage and limits

Oppserve does not apply a shared daily inference budget or pause AI runs based on an app-generated usage estimate. Gemini, OpenRouter, and Cloudflare Workers AI are called independently and enforce their own account and model limits.

## What the admin panel reports

- **Gemini:** request outcomes and token counts reported by Gemini. A quota or rate-limit state appears only after Gemini returns an HTTP 429. Quota metric, quota ID, and retry delay are shown only when Gemini supplies them. The Gemini API does not provide Oppserve with a live remaining-quota balance.
- **OpenRouter:** request outcomes and reported token counts, plus the live key usage/remaining-spend values returned by OpenRouter's key-status endpoint. These are key-spend values, not a count of free-model requests.
- **Cloudflare Workers AI:** request outcomes and token counts returned by the Workers AI model response. Neuron usage is not estimated from token counts. Check the Cloudflare dashboard for the account's authoritative Workers AI allocation and consumption.

Each provider has separate counters and limit states. The dashboard never adds Gemini, OpenRouter, and Workers AI tokens or spend into one budget.

## Provider connectivity checks

Real provider calls are online-only. Local environments intentionally have no Gemini, OpenRouter, OpenAI, or other inference-provider credentials. Do not configure provider keys in `.dev.vars`, shell variables, or local tooling, and do not use local AI smoke workflows to establish provider connectivity. This is the intended setup, not a missing local configuration.

A provider connectivity check is a narrow request made through the online app using its already configured provider secrets. It sends a tiny fixed prompt separately to each provider, with no source pages, preferences, saved items, staff identity, candidate data, or catalogue data. OpenRouter must use only `openrouter/free`. Do not pass a user-selected model or use a paid fallback. OpenAI may be considered as a future adapter only when an intentionally configured key exists; do not send a request that could create paid usage.

Report not configured, connection failure, authentication/permission failure, model/request failure, provider-native HTTP 429 quota/rate limit, invalid response, or successful marker match as distinct states. Use provider response status and safe metadata only; never print keys or raw provider payloads. A successful marker match verifies provider connectivity only. It does not validate Oppserve's extraction prompt, taxonomy, candidate judgment, or publishing pipeline. Do not start a source crawl or full AI run for this check, and do not infer provider quota from app-side counters.

The current source includes a standalone connectivity action in the administrator Operations screen for Gemini, OpenRouter, and Groq. Each action sends one fixed marker prompt to only the selected provider, reads only that provider's configured key/model, and returns a status without reading or writing candidates, source records, catalogue content, provider-usage counters, or audit payloads. OpenRouter requests always use the literal `openrouter/free`; no user-controlled model, fallback, or paid route is accepted. The UI reports missing configuration, connection failure, authentication/permission failure, provider HTTP 429, other model/request failure, invalid/missing marker response, and success separately. Only the HTTP response and exact marker match determine the result. Existing candidate extraction and discovery-run actions are not substitutes because they exercise the pipeline. A local build or mocked fixture result does not establish live provider connectivity. The production bundle checked on 2026-12-04 did not yet include this action; deployment and live results remain pending.

OpenAI remains a future/unconfigured provider unless an intentionally configured key and adapter are added. The connectivity action does not call OpenAI.

## Evidence and unknown states

Provider events retain only provider/model IDs, task, timestamp, outcome, HTTP/provider error metadata, and provider-reported token counts. They do not retain prompts, source page text, model output, or API keys. A missing provider quota API or missing error response is displayed as unknown; it is not interpreted as exhausted or available.

The historical `resource_budget_windows` table may contain old AI counter rows. Current AI code does not read or update that table. Oppserve no longer applies a daily source-scan ceiling. Telegram delivery, Telegram linking, and shared-interest safeguards remain separate app controls.

## Limits that remain in code

Per-request payload limits, provider request-size constraints, Worker execution timeouts, approved-host and robots checks, source response-size limits, and provider-native rate/usage enforcement remain. These bound individual calls and runtime safety; they are not project-wide source or AI usage budgets. Overdue sources continue draining through minute ticks; AI work remains grouped into provider-sized requests.

## Prompt playground providers

- The administrator prompt playground can select Groq, OpenRouter, or Gemini. Models are fixed by provider: Groq `openai/gpt-oss-120b`, OpenRouter `openrouter/free`, and the configured Gemini model. Scheduled search stages try Groq first, then OpenRouter's native search tool with zero model and per-search request price caps. Scheduled text-only stages try Gemini, Groq, OpenRouter with zero model price, then direct Workers AI using `@cf/qwen/qwen3.8-27b` with per-request input/output bounds. Workers AI neuron use remains separate from OpenRouter and is not measured by application token counters.
- Search experiments use the selected provider's native option: Groq `browser_search`, OpenRouter `openrouter:web_search` with the `native` engine, or Gemini `google_search`. No search-engine fallback is requested by Oppserve. Search support and quota still depend on the selected provider, model, and account.
- The production Worker reads Groq, OpenRouter, and Gemini keys from encrypted secrets. Do not add them to local `.dev.vars`, source, or build configuration.
- Google currently lists Gemini 3.5 Flash-Lite as free for standard text input/output, but Google Search grounding as unavailable on the API Free Tier. For its paid tier, Google lists 5,000 free grounded search requests per month, then $14 per 1,000 queries, with a daily cap. A Gemini API key and model can therefore be configured correctly while live search remains unavailable to a free-tier project. Confirm the Google project's billing tier and safeguards before using Gemini Search; do not assume its search calls will stop without charge after a free allowance.
- Stage-result storage must accept the selected provider's fixed model and live-search evidence after the provider call. A storage rejection is an Oppserve workflow error, distinct from a provider response; it can occur after the provider has already handled the request.
- The standalone connectivity action uses a fixed marker prompt without browser search and checks only the selected provider's key/model connection. It does not call the discovery pipeline or infer provider quota from app counters.
