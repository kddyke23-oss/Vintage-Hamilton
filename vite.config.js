import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import { execSync } from 'child_process'

// Build stamp shown in the header so you can confirm a deploy: vYYYY.MM.DD-HHMM (Eastern time)
// plus the short git commit when available.
function buildVersion() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date()).map(p => [p.type, p.value])
  )
  let sha = (process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7)
  if (!sha) { try { sha = execSync('git rev-parse --short HEAD').toString().trim() } catch { /* no git */ } }
  return `v${parts.year}.${parts.month}.${parts.day}-${parts.hour}${parts.minute}${sha ? ` (${sha})` : ''}`
}

export default defineConfig({
  plugins: [react()],
  define: {
    'import.meta.env.VITE_APP_VERSION': JSON.stringify(buildVersion()),
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
})
