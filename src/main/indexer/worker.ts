import { parentPort, workerData } from 'node:worker_threads'
import { openDb } from '../db/connection'
import { ScanCancelledError, scanRoot, type ScanOptions } from './scanner'

interface WorkerPayload {
  dbPath: string
  root: string
  options: Omit<ScanOptions, 'onProgress' | 'shouldCancel'>
  cancelBuffer: SharedArrayBuffer
}

const payload = workerData as WorkerPayload
const cancelState = new Int32Array(payload.cancelBuffer)

if (!parentPort) {
  throw new Error('Index worker requires a parent port')
}

let db
try {
  db = openDb(payload.dbPath)
  const result = scanRoot(db, payload.root, {
    ...payload.options,
    shouldCancel: () => Atomics.load(cancelState, 0) === 1,
    onProgress: (progress) => {
      parentPort?.postMessage({ type: 'progress', progress })
    }
  })
  parentPort.postMessage({ type: 'done', result })
} catch (error) {
  if (error instanceof ScanCancelledError) {
    parentPort.postMessage({ type: 'cancelled' })
  } else {
    parentPort.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : String(error)
    })
  }
} finally {
  db?.close()
}
