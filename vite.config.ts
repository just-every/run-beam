import { demoSockets } from './src/modules/demo/vite.mjs'
import { cloudflare } from '@cloudflare/vite-plugin'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { archiveOutputGuard } from '@runeditrun/rer/archive-output'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Only `vite dev` loads the local-only entry and the checkout's dev key; a build
// keeps src/server.ts and never sees either (rer build checks its output).
const local = (name: string) => process.env[name] ? { [name]: process.env[name] } : {}
const serve = { main: './src/server.dev.ts', vars: { ...local('RER_DEV_ORIGIN'), ...local('RER_DEV_KEY'), ...local('RER_DEV_IDENTITY'), ...local('RER_DEMO'), ...local('RER_DEMO_EXPIRES') } }

// `vite dev` serves only the folders the app is built from (and what they
// import), never the rest of the checkout: not rer's private folders (the dev
// key, installer state), export archives, settings or local data.
const server = { fs: { allow: ['src', 'public', 'node_modules'], deny: ['**/.rer/**', '**/.seed/**', '**/exports/**', '**/*.rer'] } }

// The pinned CLI's persona cookie is bound to an individual account session.
// Use its session reader only in dev so it can check the cookie with the session ID.
const copiedAuth = fileURLToPath(new URL('./src/modules/operator-auth/', import.meta.url))
const copiedSessions = resolve(copiedAuth, 'accounts/oa.mjs')
const pinnedSessions = fileURLToPath(new URL('./accounts/oa.mjs', import.meta.resolve('@runeditrun/rer/modules/operator-auth/dev-admission')))
const localPersonaSessions = {
  name: 'beam-local-persona-sessions',
  enforce: 'pre' as const,
  resolveId(source: string, importer?: string) {
    if (importer?.startsWith(copiedAuth) && source.startsWith('.') && resolve(dirname(importer), source) === copiedSessions) {
      return pinnedSessions
    }
  },
}

export default defineConfig(({ command, isPreview }) => {
  const dev = command === 'serve' && !isPreview
  return {
    server,
    // The session reader and dev entry must share a single admission registry.
    ...(dev ? {
      environments: {
        ssr: {
          optimizeDeps: {
            exclude: [
              '@runeditrun/rer/modules/operator-auth/dev',
              '@runeditrun/rer/modules/operator-auth/dev-admission',
            ],
          },
        },
      },
    } : {}),
    plugins: [
      demoSockets(),
      dev && localPersonaSessions,
      cloudflare({
        inspectorPort: false,
        viteEnvironment: { name: 'ssr' },
        persistState: { path: process.env.RER_STATE_DIR ?? '.wrangler/state' },
        ...(dev ? { config: serve } : process.env.RER_DEV_ORIGIN ? { config: { vars: local('RER_DEV_ORIGIN') } } : {}),
      }),
      tanstackStart(),
      react(),
      archiveOutputGuard(),
    ],
  }
})
