import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = path.resolve(path.dirname(projectRoot))
const commitHash = execFileSync('git', ['-C', projectRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const workspaceDirty = execFileSync('git', ['-C', projectRoot, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }).trim().length > 0
const deployCwd = path.resolve(mkdtempSync(path.join(tempRoot, 'oppserve-pages-deploy-')))
const wranglerCli = path.join(projectRoot, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
const pagesAssets = path.join(projectRoot, 'dist', 'client')

if (!deployCwd.startsWith(`${tempRoot}${path.sep}`) || !path.basename(deployCwd).startsWith('oppserve-pages-deploy-')) {
  throw new Error('Refusing to use an unexpected temporary Pages deployment directory.')
}

try {
  const pagesConfig = JSON.parse(readFileSync(path.join(projectRoot, 'wrangler.jsonc'), 'utf8'))
  // The positional deploy directory is explicit. This temporary Pages config only needs a valid output-dir field.
  pagesConfig.pages_build_output_dir = '.'
  writeFileSync(path.join(deployCwd, 'wrangler.jsonc'), `${JSON.stringify(pagesConfig, null, 2)}\n`)

  const args = [
    wranglerCli,
    '--cwd', deployCwd,
    'pages', 'deploy', pagesAssets,
    '--project-name', 'oppserve',
    '--branch', 'main',
    '--commit-hash', commitHash,
  ]
  if (workspaceDirty) args.push('--commit-dirty=true')
  const result = spawnSync(process.execPath, args, { cwd: deployCwd, stdio: 'inherit', env: process.env })

  if (result.error) throw result.error
  if (result.status !== 0) process.exitCode = result.status ?? 1
} finally {
  rmSync(deployCwd, { recursive: true, force: true })
}
