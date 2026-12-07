# Working on Oppserve

Before changing the application, read [the documentation index](docs/README.md), then the product brief and the architecture documents relevant to the task. Read [project decisions](docs/PROJECT_DECISIONS.md) and the [discovery pipeline review](docs/PIPELINE_IMPLEMENTATION_REVIEW.md) before changing collection, AI, publication, identity, or provider behavior.

## Project rules

- Oppserve is an independent public opportunity discovery service. Do not use GEM branding or imply institutional affiliation.
- Keep researcher preferences and saved items local by default. Do not send user identity or preferences to an inference provider.
- Keep the source registry, research taxonomy, and opportunity/funding enums grounded in their canonical implementation. Do not invent labels in AI output.
- Treat feeds and crawled links as discovery leads. Preserve original evidence and validate provider output before catalogue publication.
- Distinguish AI provenance from administrator verification. An AI-published item is not automatically admin-verified.
- Keep Gemini, OpenRouter, and Cloudflare Workers AI usage separate. Never add an Oppserve-wide inference or source-scan cap without an explicit product decision.
- Do not configure or invoke real AI providers from a local environment. Local AI/provider configuration is intentionally absent by design; any real AI work and provider connectivity check must run through the online app.
- Preserve the distinction between current behavior, historical deployment evidence, planned work, and unverified behavior in code, UI, and docs.
- Prefer a focused change in the right module. Do not broaden the task into unrelated implementation, deployment, account setup, or live runs.
- Keep secrets out of source, docs, logs, prompts, screenshots, and commits.

## Documentation maintenance

Update the focused document that owns a changed contract, then update the index or decision log only when its navigation or current decision changed. Keep the root README short and link to these documents instead of duplicating them. Date deployment and live-state claims and label snapshots as historical when they are no longer current.
