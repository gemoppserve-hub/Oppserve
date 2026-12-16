export type StaffRole = 'editor' | 'administrator'

/** Fine-grained server-side actions; UI visibility is never an authorization check. */
export type StaffCapability =
  | 'candidates.review'
  | 'sources.manage'
  | 'opportunities.publish'
  | 'operations.view'
  | 'operations.control'
  | 'staff.manage'
  | 'opportunities.verify'
  | 'taxonomy.manage'

const roleCapabilities: Record<StaffRole, ReadonlySet<StaffCapability>> = {
  editor: new Set(['candidates.review', 'sources.manage', 'opportunities.publish']),
  administrator: new Set([
    'candidates.review',
    'sources.manage',
    'opportunities.publish',
    'operations.view',
    'operations.control',
    'staff.manage',
    'opportunities.verify',
    'taxonomy.manage',
  ]),
}

export function roleHasStaffCapability(role: StaffRole, capability: StaffCapability): boolean {
  return roleCapabilities[role].has(capability)
}
