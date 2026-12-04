/// <reference types="vite/client" />

import type { CappletApi } from '../../shared/types'

declare global {
  interface Window {
    capplet: CappletApi
  }
}

export {}
