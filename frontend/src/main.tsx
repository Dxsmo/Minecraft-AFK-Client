import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

// After an update of the website the parts of the old version are gone. A page
// that was still open (phones keep them for days) fetches the new version
// instead of staying empty; the time guard prevents a reload loop.
window.addEventListener('vite:preloadError', event => {
  const key = 'afk.reloaded-at'
  try {
    if (Date.now() - Number(sessionStorage.getItem(key)) < 60_000) return
    sessionStorage.setItem(key, String(Date.now()))
  } catch { return }
  event.preventDefault()
  location.reload()
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
