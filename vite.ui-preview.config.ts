import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Frontend-only preview for machines where the local workerd runtime cannot start.
// This intentionally does not provide Worker routes or bindings.
export default defineConfig({ plugins: [react()] })
