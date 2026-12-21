import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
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
