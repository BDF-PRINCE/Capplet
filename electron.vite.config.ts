import { copyFileSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'

function copySchema(): Plugin {
  return {
    name: 'capplet-copy-schema',
    apply: 'build',
    closeBundle() {
      mkdirSync(resolve('out/main'), { recursive: true })
      copyFileSync(resolve('src/main/db/schema.sql'), resolve('out/main/schema.sql'))
    }
  }
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin(), copySchema()],
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          'index-worker': resolve('src/main/indexer/worker.ts')
        },
        output: {
          entryFileNames: '[name].js'
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    plugins: [react()]
  }
})
