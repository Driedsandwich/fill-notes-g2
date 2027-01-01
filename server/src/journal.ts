import fs from 'node:fs'
import path from 'node:path'
import type { FetchLike, Journal, JournalEntry } from './types.ts'

const NOTION_REQUEST_TIMEOUT_MS = 10_000
const NOTION_SHUTDOWN_TIMEOUT_MS = 2_000

export class JsonlJournal implements Journal {
  readonly file: string
  private appendStart?: number

  constructor(dir: string, private options: { recoverPartialAppends?: boolean } = {}) {
    this.file = path.join(dir, 'journal.jsonl')
  }

  async append(entry: JournalEntry): Promise<void> {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    this.rollbackAppend()
    const size = fs.statSync(this.file, { throwIfNoEntry: false })?.size ?? 0
    const separator = size > 0 && this.needsSeparator(size) ? '\n' : ''
    const line = separator + JSON.stringify(entry) + '\n'
    if (this.options.recoverPartialAppends !== false) this.appendStart = size
    try {
      fs.appendFileSync(this.file, line, { encoding: 'utf8', mode: 0o600 })
      this.appendStart = undefined
    } catch (err) {
      this.rollbackAppend()
      throw err
    }
  }

  private needsSeparator(size: number): boolean {
    let fd: number
    try {
      fd = fs.openSync(this.file, 'r')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      // A write-only journal can still accept entries, but its trailing byte cannot be checked.
      // A blank line is harmless; joining a partial row would lose the new entry.
      if (code === 'EACCES' || code === 'EPERM') return true
      throw err
    }
    try {
      const last = Buffer.alloc(1)
      return fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a
    } finally {
      fs.closeSync(fd)
    }
  }

  private rollbackAppend(): void {
    if (this.appendStart === undefined) return
    // A failed append can leave a partial line. Keep the offset if truncation also fails.
    const size = fs.statSync(this.file, { throwIfNoEntry: false })?.size ?? 0
    if (size > this.appendStart) fs.truncateSync(this.file, this.appendStart)
    this.appendStart = undefined
  }

  async readAll(): Promise<JournalEntry[]> {
    return readJournalFile(this.file)
  }
}

export function readJournalFile(file: string): JournalEntry[] {
  if (!fs.existsSync(file)) return []
  const out: JournalEntry[] = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line) as JournalEntry)
    } catch {
      // skip a damaged line rather than lose the rest
    }
  }
  return out
}

/**
 * Notion DB schema this expects (property name: type):
 * Symbol: title, Time: date, Side: select, Qty: number, Price: number,
 * PnL: number, Reason: select, Note: rich_text, Source: select.
 */
export function notionProperties(e: JournalEntry): Record<string, unknown> {
  const props: Record<string, unknown> = {
    Symbol: { title: [{ text: { content: e.symbol } }] },
    Time: { date: { start: new Date(e.time).toISOString() } },
    Side: { select: { name: e.side } },
    Qty: { number: e.qty },
    Price: { number: e.price },
    Reason: { select: { name: e.reason } },
    Note: { rich_text: e.note ? [{ text: { content: e.note.slice(0, 1900) } }] : [] },
    Source: { select: { name: e.source } },
  }
  if (e.pnl !== null) props.PnL = { number: e.pnl }
  return props
}

export interface NotionOptions {
  token: string
  databaseId: string
  fetchImpl?: FetchLike
}

/** Saves notes to local JSONL and queues them for ordered delivery to Notion. */
export class NotionJournal implements Journal {
  private local: JsonlJournal
  private doFetch: FetchLike
  private pending: JournalEntry[] = []
  private delivery?: Promise<void>
  private request?: AbortController
  private shutdownTimedOut = false

  constructor(
    dir: string,
    private opts: NotionOptions,
  ) {
    this.local = new JsonlJournal(dir)
    this.doFetch = opts.fetchImpl ?? ((u, i) => fetch(u, i))
  }

  async append(entry: JournalEntry): Promise<void> {
    await this.local.append(entry)
    this.pending.push(entry)
  }

  sync(): Promise<void> {
    if (this.shutdownTimedOut || !this.pending.length) return Promise.resolve()
    this.delivery ??= Promise.resolve().then(() => this.deliver()).finally(() => {
      this.delivery = undefined
    })
    return this.delivery
  }

  async flush(): Promise<void> {
    const delivery = this.sync()
    if (!this.delivery) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          this.shutdownTimedOut = true
          this.request?.abort()
          resolve()
        }, NOTION_SHUTDOWN_TIMEOUT_MS)
      })
      await Promise.race([delivery, deadline])
    } finally {
      clearTimeout(timer)
    }
    if (this.pending.length) console.error(`[journal] stopping with ${this.pending.length} note(s) not sent to Notion`)
  }

  private async deliver(): Promise<void> {
    while (!this.shutdownTimedOut && this.pending.length) {
      const controller = new AbortController()
      this.request = controller
      const timer = setTimeout(() => controller.abort(), NOTION_REQUEST_TIMEOUT_MS)
      try {
        await this.send(this.pending[0]!, controller.signal)
        this.pending.shift()
      } catch (err) {
        console.error(`[journal] Notion delivery failed: ${(err as Error).message}`)
        return
      } finally {
        clearTimeout(timer)
        this.request = undefined
      }
    }
  }

  private async send(entry: JournalEntry, signal: AbortSignal): Promise<void> {
    const res = await this.doFetch('https://api.notion.com/v1/pages', {
      method: 'POST',
      signal,
      headers: {
        authorization: `Bearer ${this.opts.token}`,
        'notion-version': '2022-06-28',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        parent: { database_id: this.opts.databaseId },
        properties: notionProperties(entry),
      }),
    })
    if (!res.ok) throw new Error(`Notion HTTP ${res.status}`)
  }

  readAll(): Promise<JournalEntry[]> {
    return this.local.readAll()
  }
}
