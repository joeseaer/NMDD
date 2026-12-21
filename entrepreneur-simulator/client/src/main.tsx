import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.tsx'
import './index.css'
import { BrowserRouter } from 'react-router-dom'
import AppErrorBoundary from './components/AppErrorBoundary'
import { DocumentNavigationGuardProvider } from './features/document-editor/navigation/DocumentNavigationGuard'
import AuthGate from './components/AuthGate'
import { registerHomeShell } from './registerHomeShell'

// Keep Excalidraw fonts same-origin and available offline. The editor itself
// remains route-level lazy loaded.
;(window as any).EXCALIDRAW_ASSET_PATH = '/excalidraw-assets/'
registerHomeShell()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <DocumentNavigationGuardProvider>
          <AuthGate session={window.__NMDD_SESSION__}>
            <App />
          </AuthGate>
        </DocumentNavigationGuardProvider>
      </BrowserRouter>
    </AppErrorBoundary>
  </React.StrictMode>,
)
