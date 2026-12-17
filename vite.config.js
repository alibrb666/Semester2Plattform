import { defineConfig } from 'vite'

export default defineConfig({
  base: process.env.GITHUB_ACTIONS ? '/Semester2Plattform/' : '/',
  server: {
    // `npm run api` serves /api/ics locally (same code as the production container)
    proxy: { '/api': { target: process.env.API_PROXY_TARGET || 'http://127.0.0.1:3001', changeOrigin: false } }
  },
  build: {
    outDir: 'dist',
    assetsDir: 'assets'
  },
  envDir: '.',
})
