import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const commitHash = execFileSync('git', ['-C', projectRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const workspaceDirty = execFileSync('git', ['-C', projectRoot, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }).trim().length > 0
const wranglerCli = path.join(projectRoot, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
const pagesAssets = path.join(projectRoot, 'dist', 'client')

const args = [
  wranglerCli,
  'pages', 'deploy', pagesAssets,
  '--project-name', 'oppserve',
  '--branch', 'main',
  '--commit-hash', commitHash,
]
if (workspaceDirty) args.push('--commit-dirty=true')
const result = spawnSync(process.execPath, args, { cwd: projectRoot, stdio: 'inherit', env: process.env })

if (result.error) throw result.error
if (result.status !== 0) process.exitCode = result.status ?? 1
