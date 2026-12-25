import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { weeklyPattern } from '../src/analytics.ts'
import { Engine, UNDO_WINDOW_MS } from '../src/engine.ts'
import { NotionJournal } from '../src/journal.ts'
import { rulesReasoner } from '../src/reasoner.ts'
import type { FetchLike, JournalEntry } from '../src/types.ts'
import { FakeClock, FakeSource, mkFill, rmTmp, tmpDir } from './helpers.ts'

const T0 = new Date(2026, 10, 24, 12).getTime()

describe('Notion outbox', () => {
  let dir: string

  beforeEach(() => {
    dir = tmpDir()
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    rmTmp(dir)
  })

  function make(fetchImpl: FetchLike) {
    const clock = new FakeClock(T0)
    const journal = new NotionJournal(dir, { token: 'test-token', databaseId: 'test-db', fetchImpl })
    const engine = new Engine({ source: new FakeSource(), reasoner: rulesReasoner, transcriber: null, journal, limitUsd: 200, clock })
    const file = path.join(dir, 'journal.jsonl')
    const idsOnDisk = () => fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => (JSON.parse(line) as JournalEntry).fillId)
    const save = async (id: string, pnl = 10) => {
      await engine.ingest(mkFill({ id, time: clock.now(), pnl }))
      await engine.note({ fillId: id, text: id })
    }
    const expire = async () => {
      clock.advance(UNDO_WINDOW_MS)
      await engine.tick()
      await vi.advanceTimersByTimeAsync(0)
    }
    return { clock, journal, engine, file, idsOnDisk, save, expire }
  }

  function postedNote(init?: RequestInit): string {
    return JSON.parse(String(init?.body)).properties.Note.rich_text[0].text.content
  }

  function pendingResponse() {
    let resolve!: (response: Response) => void
    const promise = new Promise<Response>((done) => { resolve = done })
    return { promise, resolve }
  }

  it('writes three notes locally in order during a Notion outage', async () => {
    const fetch = vi.fn<FetchLike>(async () => new Response(null, { status: 503 }))
    const { engine, journal, clock, idsOnDisk, save, expire } = make(fetch)
    await save('f1', 40)
    await expire()
    await save('f2', -10)
    await expire()
    await save('f3', 6)
    await expire()

    expect(idsOnDisk()).toEqual(['f1', 'f2', 'f3'])
    expect(engine.getState().day).toMatchObject({ notes: 3, pnl: 36 })
    expect(weeklyPattern(await journal.readAll(), clock.now())).toEqual([
      { reason: 'custom', count: 3, wins: 2, losses: 1, avgPnl: 12 },
    ])
    expect(fetch).toHaveBeenCalled()
    expect(fetch.mock.calls.every(([, init]) => postedNote(init) === 'f1')).toBe(true)
  })

  it('retries only failed deliveries and sends queued notes in order after recovery', async () => {
    const delivered: string[] = []
    let available = 0
    const fetch = vi.fn<FetchLike>(async (_url, init) => {
      if (delivered.length >= available) return new Response(null, { status: 503 })
      delivered.push(postedNote(init))
      return new Response(null, { status: 201 })
    })
    const { engine, idsOnDisk, save, expire } = make(fetch)
    for (const id of ['f1', 'f2', 'f3']) {
      await save(id)
      await expire()
    }

    available = 1
    await engine.tick()
    await vi.advanceTimersByTimeAsync(0)
    expect(delivered).toEqual(['f1'])
    const attemptsBeforeRecovery = fetch.mock.calls.length
    available = 3
    await engine.tick()
    await vi.advanceTimersByTimeAsync(0)
    await engine.tick()
    await vi.advanceTimersByTimeAsync(0)

    expect(delivered).toEqual(['f1', 'f2', 'f3'])
    expect(fetch.mock.calls.slice(attemptsBeforeRecovery).map(([, init]) => postedNote(init))).toEqual(['f2', 'f3'])
    expect(idsOnDisk()).toEqual(['f1', 'f2', 'f3'])
  })

  it('keeps a slow Notion request single-flight across overlapping 250 ms ticks', async () => {
    const first = pendingResponse()
    const fetch = vi.fn<FetchLike>(async () => new Response(null, { status: 201 }))
    fetch.mockReturnValueOnce(first.promise)
    const { engine, clock, idsOnDisk, save } = make(fetch)
    await save('f1')
    clock.advance(UNDO_WINDOW_MS)
    const ticks = [engine.tick()]
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(250)
      clock.advance(250)
      ticks.push(engine.tick())
    }
    await save('f2')
    clock.advance(UNDO_WINDOW_MS)
    ticks.push(engine.tick())
    await vi.advanceTimersByTimeAsync(0)
    const attemptsWhileWaiting = fetch.mock.calls.length
    const localNotesWhileWaiting = idsOnDisk()
    first.resolve(new Response(null, { status: 201 }))
    await Promise.all(ticks)
    await vi.advanceTimersByTimeAsync(0)

    expect(attemptsWhileWaiting).toBe(1)
    expect(localNotesWhileWaiting).toEqual(['f1', 'f2'])
    expect(idsOnDisk()).toEqual(['f1', 'f2'])
    expect(fetch.mock.calls.map(([, init]) => postedNote(init))).toEqual(['f1', 'f2'])
    expect(engine.getState().day.notes).toBe(2)
  })

  it('flushes all local notes during a Notion outage and restores totals after restart', async () => {
    const fetch = vi.fn<FetchLike>(async () => new Response(null, { status: 503 }))
    const { engine, idsOnDisk, save, expire } = make(fetch)
    await save('f1', 40)
    await expire()
    await save('f2', -10)
    await expire()
    await save('f3', 6)
    await engine.flush()

    expect(idsOnDisk()).toEqual(['f1', 'f2', 'f3'])
    const restartedFetch = vi.fn<FetchLike>(async () => new Response(null, { status: 201 }))
    const restarted = make(restartedFetch)
    restarted.clock.advance(UNDO_WINDOW_MS * 2)
    await restarted.engine.init()
    expect(restarted.engine.getState().day).toMatchObject({ notes: 3, pnl: 36 })
    expect(weeklyPattern(await restarted.journal.readAll(), restarted.clock.now())).toEqual([
      { reason: 'custom', count: 3, wins: 2, losses: 1, avgPnl: 12 },
    ])
    await restarted.engine.tick()
    await vi.advanceTimersByTimeAsync(0)
    expect(restartedFetch).not.toHaveBeenCalled()
  })

  it('bounds shutdown with an unresponsive Notion request and still writes pending notes', async () => {
    const response = pendingResponse()
    const fetch = vi.fn<FetchLike>(() => response.promise)
    const { engine, idsOnDisk, save } = make(fetch)
    await save('f1')
    let finished = false
    const flushing = engine.flush().then(() => { finished = true })
    await vi.advanceTimersByTimeAsync(2_000)
    const finishedWhileUnresponsive = finished
    response.resolve(new Response(null, { status: 201 }))
    await flushing

    expect(finishedWhileUnresponsive).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    expect(idsOnDisk()).toEqual(['f1'])
  })

  it('retries a local write before delivering the note', async () => {
    const fetch = vi.fn<FetchLike>(async () => new Response(null, { status: 201 }))
    const { engine, file, idsOnDisk, save, expire } = make(fetch)
    fs.mkdirSync(file)
    await save('f1')
    await expire()
    expect(fetch).not.toHaveBeenCalled()
    expect(engine.getState().day.notes).toBe(1)
    fs.rmdirSync(file)
    await engine.tick()
    await vi.advanceTimersByTimeAsync(0)

    expect(idsOnDisk()).toEqual(['f1'])
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(engine.getState().day.notes).toBe(1)
  })

  it('removes a partial local append before retrying the note', async () => {
    const fetch = vi.fn<FetchLike>(async () => new Response(null, { status: 201 }))
    const { engine, idsOnDisk, save, expire } = make(fetch)
    await save('f1')
    await expire()
    const append = fs.appendFileSync
    vi.spyOn(fs, 'appendFileSync').mockImplementationOnce((file, data, options) => {
      append(file, String(data).slice(0, 10), options)
      throw new Error('simulated write failure after a partial append')
    })
    await save('f2')
    await expire()
    await engine.tick()
    await vi.advanceTimersByTimeAsync(0)

    expect(idsOnDisk()).toEqual(['f1', 'f2'])
    expect(fetch.mock.calls.map(([, init]) => postedNote(init))).toEqual(['f1', 'f2'])
  })

  it('keeps flushing local notes until a local write failure clears', async () => {
    const fetch = vi.fn<FetchLike>(async () => new Response(null, { status: 503 }))
    const { engine, file, idsOnDisk, save } = make(fetch)
    fs.mkdirSync(file)
    await save('f1')
    let finished = false
    const flushing = engine.flush().then(() => { finished = true })
    await vi.advanceTimersByTimeAsync(1_000)
    const finishedWhileLocalWriteFailed = finished
    fs.rmdirSync(file)
    await vi.advanceTimersByTimeAsync(1_000)
    await flushing

    expect(finishedWhileLocalWriteFailed).toBe(false)
    expect(idsOnDisk()).toEqual(['f1'])
  })

  it('reports how many notes were not sent to Notion when it stops', async () => {
    const fetch = vi.fn<FetchLike>(async () => new Response(null, { status: 400 }))
    const { engine, idsOnDisk, save, expire } = make(fetch)
    await save('f1')
    await expire()
    await save('f2')
    await engine.close()
    expect(idsOnDisk()).toEqual(['f1', 'f2'])
    expect(console.error).toHaveBeenLastCalledWith('[journal] stopping with 2 note(s) not sent to Notion')
  })

  it('gives up on an unanswered Notion request after ten seconds and tries again', async () => {
    const fetch = vi.fn<FetchLike>((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    }))
    const { engine, save, expire } = make(fetch)
    await save('f1')
    await expire()
    await vi.advanceTimersByTimeAsync(9_000)
    await engine.tick()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_500)
    await engine.tick()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('refuses a note that arrives while the server is stopping', async () => {
    const fetch = vi.fn<FetchLike>(() => new Promise(() => {}))
    const { engine, clock, idsOnDisk, save } = make(fetch)
    await save('f1')
    await engine.ingest(mkFill({ id: 'f2', time: clock.now(), pnl: 1 }))
    const closing = engine.close()
    await vi.advanceTimersByTimeAsync(500)
    await expect(engine.note({ fillId: 'f2', text: 'late' })).rejects.toThrow('shutting down')
    await vi.advanceTimersByTimeAsync(2_000)
    await closing
    expect(idsOnDisk()).toEqual(['f1'])
  })

  it('stops after about ten seconds and reports the loss when local writes never recover', async () => {
    const fetch = vi.fn<FetchLike>(async () => new Response(null, { status: 201 }))
    const { engine, file, save } = make(fetch)
    fs.mkdirSync(file)
    await save('f1')
    let finished = false
    const flushing = engine.flush().then(() => { finished = true })
    await vi.advanceTimersByTimeAsync(9_000)
    expect(finished).toBe(false)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(finished).toBe(true)
    await flushing
    expect(console.error).toHaveBeenLastCalledWith('[journal] stopping with 1 note(s) not saved')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('discards an undone note before either journal receives it', async () => {
    const fetch = vi.fn<FetchLike>(async () => new Response(null, { status: 201 }))
    const { engine, file, save, expire } = make(fetch)
    await save('f1')
    engine.undo()
    await expire()
    await engine.flush()

    expect(fs.existsSync(file)).toBe(false)
    expect(fetch).not.toHaveBeenCalled()
    expect(engine.getState().day.notes).toBe(0)
  })
})
