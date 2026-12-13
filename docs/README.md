# Oppserve documentation

This documentation is divided by purpose so a reader or coding assistant can load the relevant context without treating a long README as the whole specification.

## Read first

1. [Product brief](product/PRODUCT_BRIEF.md) — purpose, audience, principles, and product boundaries.
2. [System overview](architecture/SYSTEM_OVERVIEW.md) — runtime components, data flow, trust boundaries, and AI roles.
3. [Repository guide](architecture/REPOSITORY_GUIDE.md) — source layout, dependencies, commands, and where changes belong.
4. [Project decisions](PROJECT_DECISIONS.md) — current decisions and important constraints.

## By topic

- [Development history and lessons](planning/DEVELOPMENT_HISTORY_AND_LESSONS.md) — major design changes, verified milestones, and failure patterns to avoid.
- [Opportunity discovery quality plan](planning/OPPORTUNITY_DISCOVERY_QUALITY_PLAN.md) — staged Gemini search, exact-page qualification, taxonomy mapping, app routing, approved-item enrichment, and evaluation.
- [Pipeline implementation review](PIPELINE_IMPLEMENTATION_REVIEW.md) — detailed collection, extraction, validation, publication, provider, and deployment behavior.
- [AI provider usage and limits](AI_PROVIDER_USAGE_AND_LIMITS.md) — what usage data is provider-reported, what is unknown, and which technical limits remain.
- [Weekly research automation](architecture/WEEKLY_RESEARCH_AUTOMATION.md) — editable task calendar, retries, provider fallbacks, record updates, duplicate consolidation, automatic publication, and validation boundaries.
- The same provider guide records that real AI work and provider connectivity checks are online-only.

## Source of truth

Code and migrations define implemented behavior. The product brief describes intended product behavior; project decisions record chosen constraints. Pipeline and provider documents describe implementation details and dated operational evidence. When these disagree, verify the current code and migration state, then update the stale document rather than silently assuming it is correct.
