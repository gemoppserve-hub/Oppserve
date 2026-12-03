import { copyFile, access } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url))
const clientDirectory = path.resolve(scriptDirectory, '../dist/client')
const source = path.resolve(scriptDirectory, '../worker/pages-proxy.js')
const destination = path.join(clientDirectory, '_worker.js')

await access(clientDirectory)
await copyFile(source, destination)
console.log('Prepared Cloudflare Pages advanced-mode Worker in dist/client/_worker.js')
