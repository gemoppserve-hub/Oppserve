/* eslint-disable react/only-export-components -- the entrypoint declares lazy route components and is not a Fast Refresh module. */
import { StrictMode, Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './design-system.css'

const App = lazy(() => import('./App.tsx'))
const StaffConsole = lazy(() => import('./admin/StaffConsole.tsx'))
const OperationsPreview = lazy(() => import('./admin/OperationsPreview.tsx').then(module => ({ default: module.OperationsPreview })))

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined)
  })
}

const showOperationsPreview = import.meta.env.DEV
  && window.location.pathname === '/'
  && new URLSearchParams(window.location.search).get('preview') === 'operations'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Suspense fallback={<main role="status" aria-live="polite">Loading Oppserve…</main>}>
      {showOperationsPreview
        ? <OperationsPreview onBack={() => window.location.assign('/')} />
        : window.location.pathname.startsWith('/admin') ? <StaffConsole /> : <App />}
    </Suspense>
  </StrictMode>,
)
