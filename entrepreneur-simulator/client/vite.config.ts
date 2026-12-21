import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// Start the home request while the main module graph is still downloading.
// Resolve the actual hashed filenames at build time, never on other routes.
function homeStartup(): Plugin {
  let home: string
  let user: string
  return {
    name: 'nmdd-home-startup',
    configResolved({ env }) {
      home = env.VITE_DEFAULT_HOME || 'planner'
      user = env.VITE_CURRENT_USER_ID?.trim() || 'user-1'
    },
    transformIndexHtml: {
      order: 'post',
      handler(html, { bundle }) {
        const planner = Object.values(bundle || {}).find(chunk =>
          chunk.type === 'chunk' && chunk.facadeModuleId?.replaceAll('\\', '/').endsWith('/pages/Planner.tsx'))
        const files = planner?.type === 'chunk'
          ? [planner.fileName, ...planner.imports].filter(file => !html.includes(`"/${file}"`))
          : []
        const options = JSON.stringify({ plannerHome: home === 'planner', user, files })
        return html.replace('/* home-config */ null', () => options.replaceAll('<', '\\u003c'))
      },
    },
  }
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), homeStartup()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          // Keep the framework cacheable across app releases. Group only
          // dependencies already required at boot, leaving feature code lazy.
          groups: [
            {
              name: 'framework',
              tags: ['$initial'],
              test: /[\\/]node_modules[\\/](?:react|react-dom|react-router-dom|react-router|scheduler|@remix-run[\\/]router)[\\/]/,
            },
            { name: 'shared', tags: ['$initial'], minShareCount: 2 },
            { name: 'icons', test: /[\\/]lucide-react[\\/]/, minShareCount: 2 },
          ],
        },
      },
    },
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://localhost:3000',
        ws: true,
        changeOrigin: true,
      },
    },
  },
})
