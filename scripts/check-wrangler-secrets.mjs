import { readFileSync } from 'node:fs'

const configFiles = ['wrangler.jsonc', 'wrangler.local.jsonc', 'wrangler.worker.jsonc']
const forbiddenNames = ['GEMINI_API_KEY']
const violations = []

for (const path of configFiles) {
  const contents = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
  for (const name of forbiddenNames) {
    if (new RegExp(`(?:[\"']?${name}[\"']?)\\s*[:=]`).test(contents)) {
      violations.push(`${path}: ${name} must be configured as a Cloudflare Secret, not checked-in Wrangler data.`)
    }
  }
}

if (violations.length) {
  console.error(violations.join('\n'))
  process.exitCode = 1
} else {
  console.log('Wrangler secret configuration check passed.')
}
