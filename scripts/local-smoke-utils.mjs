import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'

export function localMigrationCount(projectRoot) {
  return readdirSync(resolve(projectRoot, 'migrations'), { withFileTypes: true })
    .filter(entry => entry.isFile() && /^\d{4}_.+\.sql$/.test(entry.name))
    .length
}
