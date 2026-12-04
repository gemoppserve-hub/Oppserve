# AI provider usage and limits

Oppserve does not apply a shared daily inference budget or pause AI runs based on an app-generated usage estimate. Gemini, OpenRouter, and Cloudflare Workers AI are called independently and enforce their own account and model limits.

## What the admin panel reports

- **Gemini:** request outcomes and token counts reported by Gemini. A quota or rate-limit state appears only after Gemini returns an HTTP 429. Quota metric, quota ID, and retry delay are shown only when Gemini supplies them. The Gemini API does not provide Oppserve with a live remaining-quota balance.
- **OpenRouter:** request outcomes and reported token counts, plus the live key usage/remaining-spend values returned by OpenRouter's key-status endpoint. These are key-spend values, not a count of free-model requests.
- **Cloudflare Workers AI:** request outcomes and token counts returned by the Workers AI model response. Neuron usage is not estimated from token counts. Check the Cloudflare dashboard for the account's authoritative Workers AI allocation and consumption.

Each provider has separate counters and limit states. The dashboard never adds Gemini, OpenRouter, and Workers AI tokens or spend into one budget.

## Evidence and unknown states

Provider events retain only provider/model IDs, task, timestamp, outcome, HTTP/provider error metadata, and provider-reported token counts. They do not retain prompts, source page text, model output, or API keys. A missing provider quota API or missing error response is displayed as unknown; it is not interpreted as exhausted or available.

The historical `resource_budget_windows` table may contain old AI counter rows. Current AI code does not read or update that table. Oppserve no longer applies a daily source-scan ceiling. Telegram delivery, Telegram linking, and shared-interest safeguards remain separate app controls.

## Limits that remain in code

Per-request payload limits, provider request-size constraints, Worker execution timeouts, approved-host and robots checks, source response-size limits, and provider-native rate/usage enforcement remain. These bound individual calls and runtime safety; they are not project-wide source or AI usage budgets. Overdue sources continue draining through minute ticks; AI work remains grouped into provider-sized requests.
