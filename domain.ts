import { toOpportunityView } from './domain/catalogue'
import { illustrativeCatalogue } from './data/illustrativeCatalogue'

export * from './domain/taxonomy'
export * from './domain/opportunity'
export * from './domain/catalogue'
export * from './domain/preferences'
export * from './domain/source'
export { illustrativeCatalogue, requestedMonitoringTargets } from './data/illustrativeCatalogue'

// View models keep the prototype UI separate from the validated, normalized records.
export const opportunities = illustrativeCatalogue.opportunities.map(record => toOpportunityView(record, illustrativeCatalogue))

export * from './domain/candidate'
