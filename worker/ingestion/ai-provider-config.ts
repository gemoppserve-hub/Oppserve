export interface AiProviderConfiguration {
  masterEnabled?: string
  workersAiBinding?: unknown
  geminiEnabled?: string
  geminiApiKey?: string
  geminiModel?: string
}

/** Keep the operations UI and feature-control route aligned on provider readiness. */
export function isAiExtractionProviderConfigured(config: AiProviderConfiguration): boolean {
  if (config.masterEnabled !== 'enabled') return false
  const geminiConfigured = config.geminiEnabled === 'enabled' &&
    typeof config.geminiApiKey === 'string' && config.geminiApiKey.trim().length > 0 &&
    typeof config.geminiModel === 'string' && /^[a-z0-9.-]{3,100}$/i.test(config.geminiModel)
  return Boolean(config.workersAiBinding) || geminiConfigured
}
