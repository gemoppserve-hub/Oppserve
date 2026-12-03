import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

import { cloudflare } from "@cloudflare/vite-plugin";

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  plugins: [
    react(),
    mode === 'local-d1' ? cloudflare({
      configPath: './wrangler.local.jsonc',
      remoteBindings: false,
      persistState: { path: './.wrangler/local-d1' },
    }) : cloudflare({ configPath: './wrangler.worker.jsonc' }),
  ],
}))
