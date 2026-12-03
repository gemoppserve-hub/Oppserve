import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const localTempPath = resolve(projectRoot, '.wrangler', 'runtime-tmp')
mkdirSync(localTempPath, { recursive: true })

const [tool, ...args] = process.argv.slice(2)
const toolEntrypoints = {
  vite: resolve(projectRoot, 'node_modules', 'vite', 'bin', 'vite.js'),
  wrangler: resolve(projectRoot, 'node_modules', 'wrangler', 'bin', 'wrangler.js'),
}
const entrypoint = toolEntrypoints[tool]
if (!entrypoint) {
  console.error('Choose either vite or wrangler for the local runtime.')
  process.exit(2)
}

const env = {
  ...process.env,
  TEMP: localTempPath,
  TMP: localTempPath,
  TMPDIR: localTempPath,
  LOCALAPPDATA: localTempPath,
}
const result = spawnSync(process.execPath, [entrypoint, ...args], {
  cwd: projectRoot,
  env,
  stdio: 'inherit',
})

if (result.error) {
  console.error(result.error.message)
  process.exit(1)
}
process.exit(result.status ?? 1)
