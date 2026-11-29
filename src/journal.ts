import fs from 'node:fs'
import path from 'node:path'

export type JournalEvent = 'uploaded' | 'patched' | 'failed'
export type JournalStage = 'refresh' | 'download' | 'upload' | 'patch'

export interface JournalEntry {
  ts: string
  runId: string
  blockId: string
  /** Identifies the Notion file the entry is about; a block whose image was replaced gets a new key. */
  fileKey: string
  event: JournalEvent
  /** Uploaded URL, for `uploaded` and `patched`. */
  url?: string
  stage?: JournalStage
  error?: string
  pageId?: string
  fileName?: string
}

export interface BlockState {
  /** URL already on the image host for this exact file; reuse it instead of uploading again. */
  uploadedUrl?: string
  patched: boolean
  lastError?: string
}

const keyOf = (blockId: string, fileKey: string): string => `${blockId}\n${fileKey}`

/**
 * Append-only JSONL log of every upload and Notion update. One line per event, written synchronously
 * so a crash loses at most the line being written; unreadable lines are ignored on load.
 * Re-running skips blocks that were updated, and blocks that were uploaded but not updated only redo the update.
 */
export class Journal {
  private readonly states = new Map<string, BlockState>()

  constructor (readonly file: string) {
    this.load()
  }

  private load (): void {
    if (!fs.existsSync(this.file)) {
      return
    }
    const text = fs.readFileSync(this.file, 'utf8')
    if (text.length > 0 && !text.endsWith('\n')) {
      // Terminate a line cut off by a crash, or the next append would be glued onto it and lost too.
      fs.appendFileSync(this.file, '\n')
    }
    const lines = text.split('\n')
    for (const line of lines) {
      if (!line.trim()) {
        continue
      }
      try {
        this.apply(JSON.parse(line) as JournalEntry)
      } catch {
        // partial line from an interrupted write
      }
    }
  }

  private apply (entry: JournalEntry): void {
    if (!entry?.blockId || !entry.event) {
      return
    }
    const key = keyOf(entry.blockId, entry.fileKey ?? '')
    const state = this.states.get(key) ?? { patched: false }
    switch (entry.event) {
      case 'uploaded':
        state.uploadedUrl = entry.url
        state.lastError = undefined
        break
      case 'patched':
        state.patched = true
        state.uploadedUrl = entry.url ?? state.uploadedUrl
        state.lastError = undefined
        break
      case 'failed':
        state.lastError = entry.error
        break
    }
    this.states.set(key, state)
  }

  get (blockId: string, fileKey: string): BlockState {
    return this.states.get(keyOf(blockId, fileKey)) ?? { patched: false }
  }

  append (entry: Omit<JournalEntry, 'ts'>): void {
    const full: JournalEntry = { ts: new Date().toISOString(), ...entry }
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    fs.appendFileSync(this.file, `${JSON.stringify(full)}\n`)
    this.apply(full)
  }
}
