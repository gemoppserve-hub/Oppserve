import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import StaffConsole from './admin/StaffConsole.tsx'
import { OperationsPreview } from './admin/OperationsPreview.tsx'
import './design-system.css'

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
    {showOperationsPreview
      ? <OperationsPreview onBack={() => window.location.assign('/')} />
      : window.location.pathname.startsWith('/admin') ? <StaffConsole /> : <App />}
  </StrictMode>,
)
