import { handleCatalogueRequest, handleDiscoveryRequest, type CatalogueApiEnv } from './catalogue-api.js'
import type { SourceSchedulerEnv } from './ingestion/scheduler.js'
import { advanceScheduledPromptWorkflow, createScheduledPromptWorkflowRun } from './identity/scheduled-prompt-workflow.js'
import { withWorkerSecurityHeaders } from './security-headers.js'
import type { Ai } from '@cloudflare/workers-types'
import {
  cleanupExpiredTelegramLinkChallenges,
  handleTelegramOptInRequest,
  handleTelegramWebhookRequest,
  type TelegramOptInEnv,
} from './notifications/telegram-opt-in.js'
import { handleEditorialCandidatesRequest } from './editorial/routes.js'
import { handlePublicSourceLogoRequest, handleSourceRegistryRequest } from './editorial/source-registry.js'
import { handleSourcePolicyRequest } from './editorial/source-policy-route.js'
import { handleManualSourceCollectionRequest } from './editorial/manual-source-collection-route.js'
import { handleManualDiscoveryRunRequest } from './editorial/manual-discovery-run-route.js'
import { handleStaffAdminRequest } from './identity/admin-routes.js'
import { handleInitialAdminBootstrap } from './identity/initial-admin-bootstrap.js'
import { handleAdminOperationsRequest } from './identity/operations-route.js'
import { isConfiguredGoogleClientId, isConfiguredStaffIdentityKey } from './identity/google-id-token.js'
import { runScheduledTelegramDigests, type TelegramDeliveryEnv } from './notifications/telegram-delivery.js'
import { handleInterestRequest } from './interest-route.js'
import { handleOpportunityVerificationRequest } from './identity/opportunity-verification.js'
import { handleAdminResearchWorkflowRequest } from './identity/research-workflow-route.js'
import { processManualDiscoveryRun } from './ingestion/manual-discovery-run.js'
import { handleAdminTaxonomyRequest, handlePublicTaxonomyRequest } from './identity/taxonomy-route.js'

type AppEnv = CatalogueApiEnv & SourceSchedulerEnv & TelegramOptInEnv & TelegramDeliveryEnv & {
  AI?: Ai
  AI_EXTRACTION_ENABLED?: string
  GEMINI_URL_CONTEXT_ENABLED?: string
  GEMINI_API_KEY?: string
  GEMINI_URL_CONTEXT_MODEL?: string
  GEMINI_TRIAGE_MODEL?: string
  OPENROUTER_API_KEY?: string
  GROQ_API_KEY?: string
  INITIAL_ADMIN_BOOTSTRAP_TOKEN?: string
  GOOGLE_OAUTH_CLIENT_ID?: string
  STAFF_IDENTITY_HMAC_KEY?: string
  SHARED_INTEREST_DAILY_MARK_BUDGET?: string
}

export default {
  async fetch(request, env: AppEnv, ctx: ExecutionContext) {
    const url = new URL(request.url);

    if (url.pathname === '/api/auth/config' && request.method === 'GET') {
      const configured = isConfiguredGoogleClientId(env.GOOGLE_OAUTH_CLIENT_ID) &&
        isConfiguredStaffIdentityKey(env.STAFF_IDENTITY_HMAC_KEY)
      return withWorkerSecurityHeaders(Response.json({
        provider: configured ? 'google' : null,
        googleClientId: configured ? env.GOOGLE_OAUTH_CLIENT_ID : null,
      }, { headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' } }))
    }
    if (url.pathname === '/api/catalogue') return withWorkerSecurityHeaders(await handleCatalogueRequest(request, env))
    if (url.pathname.startsWith('/api/source-logos/')) return withWorkerSecurityHeaders(await handlePublicSourceLogoRequest(request, env.CATALOGUE_DB))
    if (url.pathname === '/api/discovery') return withWorkerSecurityHeaders(await handleDiscoveryRequest(request, env))
    if (url.pathname === '/api/interests') return withWorkerSecurityHeaders(await handleInterestRequest(request, env))
    if (url.pathname === '/api/taxonomy') return withWorkerSecurityHeaders(await handlePublicTaxonomyRequest(request, env.CATALOGUE_DB))
    if (url.pathname.startsWith('/api/admin/opportunities/')) return withWorkerSecurityHeaders(await handleOpportunityVerificationRequest(request, env, ctx.access))
    if (url.pathname === '/api/alerts/telegram/link') return withWorkerSecurityHeaders(await handleTelegramOptInRequest(request, env))
    if (url.pathname === '/api/telegram/webhook') return withWorkerSecurityHeaders(await handleTelegramWebhookRequest(request, env))
    if (url.pathname === '/api/admin/bootstrap') {
      return withWorkerSecurityHeaders(await handleInitialAdminBootstrap(request, env, ctx.access))
    }
    if (url.pathname === '/api/admin/staff' || url.pathname.startsWith('/api/admin/staff/')) {
      return withWorkerSecurityHeaders(await handleStaffAdminRequest(request, env, ctx.access))
    }
    if (url.pathname === '/api/admin/discovery-run' || url.pathname.startsWith('/api/admin/discovery-run/')) {
      return withWorkerSecurityHeaders(await handleManualDiscoveryRunRequest(request, env, ctx.access))
    }
    if (url.pathname === '/api/admin/research-workflow' || url.pathname.startsWith('/api/admin/research-workflow/')) {
      return withWorkerSecurityHeaders(await handleAdminResearchWorkflowRequest(request, env, ctx.access))
    }
    if (url.pathname === '/api/admin/taxonomy' || url.pathname.startsWith('/api/admin/taxonomy/')) {
      return withWorkerSecurityHeaders(await handleAdminTaxonomyRequest(request, env, ctx.access))
    }
    if (url.pathname === '/api/admin/operations' || url.pathname.startsWith('/api/admin/operations/')) {
      return withWorkerSecurityHeaders(await handleAdminOperationsRequest(request, env, ctx.access))
    }
    if (url.pathname === '/api/editorial/session' || url.pathname === '/api/editorial/candidates' || url.pathname === '/api/editorial/extract-url-batch' ||
      url.pathname === '/api/editorial/drafts' || url.pathname.startsWith('/api/editorial/drafts/') ||
      url.pathname === '/api/editorial/published' || url.pathname.startsWith('/api/editorial/published/') ||
      url.pathname === '/api/editorial/archived' || url.pathname.startsWith('/api/editorial/archived/') ||
      url.pathname.startsWith('/api/editorial/candidates/')) {
      return withWorkerSecurityHeaders(await handleEditorialCandidatesRequest(request, env, ctx.access))
    }
    if (url.pathname.startsWith('/api/editorial/sources/') && (url.pathname.endsWith('/policy') || url.pathname.endsWith('/discover-policy') || url.pathname.endsWith('/monitor'))) {
      return withWorkerSecurityHeaders(await handleSourcePolicyRequest(request, env, ctx.access))
    }
    if (url.pathname.startsWith('/api/editorial/sources/') && url.pathname.endsWith('/collect')) {
      return withWorkerSecurityHeaders(await handleManualSourceCollectionRequest(request, env, ctx.access))
    }
    if (url.pathname === '/api/editorial/sources' || url.pathname.startsWith('/api/editorial/sources/')) {
      return withWorkerSecurityHeaders(await handleSourceRegistryRequest(request, env, ctx.access))
    }
    if (url.pathname.startsWith('/api/')) return withWorkerSecurityHeaders(Response.json({ error: 'not_found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } }))
    return withWorkerSecurityHeaders(new Response(null, { status: 404 }));
  },
  async scheduled(controller, env: AppEnv) {
    if (controller.cron === '* * * * *') {
      await advanceScheduledPromptWorkflow(env)
      await processManualDiscoveryRun(env)
      return
    }
    if (controller.cron === '0 1 * * *') {
      await createScheduledPromptWorkflowRun(env)
      await advanceScheduledPromptWorkflow(env)
      return
    }
    await cleanupExpiredTelegramLinkChallenges(env)
    await runScheduledTelegramDigests(env)
  },
} satisfies ExportedHandler<AppEnv>;
