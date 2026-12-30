import type { Fill } from '../src/types.ts'
import { setImmediate } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { Engine } from '../src/engine.ts'
import { rulesReasoner } from '../src/reasoner.ts'
import { BinanceTestnetSource, hmacSha256Hex, mergeByOrder, signQuery, type RawTrade } from '../src/sources/binance.ts'
import { FakeClock, MemJournal, mkFill } from './helpers.ts'

// Expected values were produced independently with: printf '%s' <message> | openssl dgst -sha256 -hmac 'test-secret'
describe('HMAC SHA256 signing', () => {
  it('matches the openssl value for a known message', () => {
    expect(hmacSha256Hex('test-secret', 'abc')).toBe('e4c4dadd6571f81a7b019d216db1ef3877b0c88faabc56a66f8897ee32857593')
  })
  it('signs the query string in order and appends signature last', () => {
    const q = signQuery({ symbol: 'ETHUSDT', limit: 1000, recvWindow: 5000, timestamp: 1700000000000 }, 'test-secret')
    expect(q).toBe('symbol=ETHUSDT&limit=1000&recvWindow=5000&timestamp=1700000000000&signature=94fd09f972e0dcf3d84c7eea3b345e19ac909254cb6d4a56579e08cbc173b0a5')
  })
})

const trade = (id: number, orderId: number, price: string, qty: string, isBuyer: boolean, time = 1000 + id): RawTrade => ({
  id,
  orderId,
  price,
  qty,
  quoteQty: String(Number(price) * Number(qty)),
  time,
  isBuyer,
})

describe('mergeByOrder', () => {
  it('merges partial fills of one order into a VWAP fill', () => {
    const out = mergeByOrder('ETHUSDT', [trade(1, 77, '3000', '1', true), trade(2, 77, '3100', '1', true), trade(3, 78, '3200', '0.5', false)])
    expect(out).toHaveLength(2)
    expect(out[0]).toMatchObject({ side: 'BUY', qty: 2, price: 3050, id: 'bn-ETHUSDT-77-1' })
    expect(out[1]).toMatchObject({ side: 'SELL', qty: 0.5 })
  })
})

describe('BinanceTestnetSource with an injected fetch', () => {
  function setup(responses: RawTrade[][]) {
    const calls: { url: string; method: string; key: string | null }[] = []
    let i = 0
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? 'GET', key: new Headers(init?.headers).get('x-mbx-apikey') })
      return new Response(JSON.stringify(responses[Math.min(i++, responses.length - 1)]), { status: 200 })
    }
    const src = new BinanceTestnetSource({ apiKey: 'test-key', apiSecret: 'test-secret', symbols: ['ETHUSDT'], pollMs: 5000, fetchImpl, clock: new FakeClock(1700000000000) })
    return { src, calls }
  }

  it('first poll is a baseline: no prompts, but it builds cost basis; later polls emit with pnl', async () => {
    const { src, calls } = setup([[trade(1, 10, '3000', '1', true)], [trade(2, 11, '3300', '0.5', false)]])
    expect(await src.pollOnce()).toEqual([])
    const second = await src.pollOnce()
    expect(second).toHaveLength(1)
    expect(second[0]).toMatchObject({ side: 'SELL', qty: 0.5, price: 3300, pnl: 150, source: 'binance-testnet' })
    // request shape
    expect(calls[0]!.url).toMatch(/^https:\/\/testnet\.binance\.vision\/api\/v3\/myTrades\?symbol=ETHUSDT&limit=1000&recvWindow=5000&timestamp=1700000000000&signature=[0-9a-f]{64}$/)
    expect(calls[0]!.key).toBe('test-key')
    expect(calls[1]!.url).toContain('fromId=2')
  })

  it.each(['BTCUSDT', 'ETHUSDT'])('delivers fills for healthy symbols when %s refuses a poll', async (failedSymbol) => {
    const symbols = ['BTCUSDT', 'ETHUSDT']
    const healthySymbol = symbols.find((symbol) => symbol !== failedSymbol)!
    let reject = false
    const fetchImpl = async (url: string) => {
      const { searchParams } = new URL(url)
      if (!searchParams.has('fromId')) return Response.json([trade(1, 10, '3000', '1', true)])
      if (reject && searchParams.get('symbol') === failedSymbol) return new Response(null, { status: 503 })
      return Response.json(searchParams.get('fromId') === '2' ? [trade(2, 11, '3200', '1', false)] : [])
    }
    const src = new BinanceTestnetSource({ apiKey: 'k', apiSecret: 's', symbols, pollMs: 5000, fetchImpl })
    const fills: unknown[] = []
    try {
      await src.start((fill) => fills.push(fill))
      expect(fills).toHaveLength(0)
      reject = true
      await expect(src.pollOnce()).rejects.toThrow(/503/)
      const duringFailure = [...fills]

      reject = false
      await src.pollOnce()
      expect({ duringFailure, afterRecovery: fills }).toEqual({
        duringFailure: [expect.objectContaining({ symbol: healthySymbol, pnl: 200 })],
        afterRecovery: [
          expect.objectContaining({ symbol: healthySymbol, pnl: 200 }),
          expect.objectContaining({ symbol: failedSymbol, pnl: 200 }),
        ],
      })
    } finally {
      src.stop()
    }
  })

  it('keeps the next fill after a repeated symbol succeeds later in the startup poll', async () => {
    let firstRequest = true
    let sold = false
    const source = new BinanceTestnetSource({
      apiKey: '', apiSecret: '', symbols: ['BTCUSDT', 'BTCUSDT'], pollMs: 5000,
      fetchImpl: async (url) => {
        if (firstRequest) {
          firstRequest = false
          return new Response(null, { status: 503 })
        }
        const params = new URL(url).searchParams
        const history = [trade(1, 10, '3000', '1', true)]
        if (sold) history.push(trade(2, 11, '3250', '1', false))
        return Response.json(history.filter((t) => t.id >= Number(params.get('fromId'))))
      },
    })
    const received: Fill[] = []
    try {
      await source.start((fill) => received.push(fill))
      expect(received).toEqual([])
      sold = true
      await source.pollOnce()
      expect(received).toMatchObject([{ side: 'SELL', pnl: 250 }])
    } finally {
      source.stop()
    }
  })

  it('returns later-symbol fills to a polling caller after an earlier symbol recovers', async () => {
    const symbols = ['BTCUSDT', 'ETHUSDT']
    let rejectBtc = false
    const fetchImpl = async (url: string) => {
      const { searchParams } = new URL(url)
      const symbol = searchParams.get('symbol')
      if (!searchParams.has('fromId')) return Response.json([trade(1, 10, '3000', '1', true)])
      if (rejectBtc && symbol === 'BTCUSDT') return new Response(null, { status: 503 })
      return Response.json(searchParams.get('fromId') === '2' ? [trade(2, 11, '3250', '1', false)] : [])
    }
    const source = new BinanceTestnetSource({ apiKey: 'k', apiSecret: 's', symbols, pollMs: 5000, fetchImpl })
    expect(await source.pollOnce()).toEqual([])
    rejectBtc = true
    await expect(source.pollOnce()).rejects.toThrow(/503/)
    rejectBtc = false

    expect((await source.pollOnce()).map((fill) => [fill.symbol, fill.pnl])).toEqual([
      ['BTCUSDT', 250],
      ['ETHUSDT', 250],
    ])
  })

  it('returns earlier fills once with their original cost basis after a later poll fails', async () => {
    let fail = true
    const source = new BinanceTestnetSource({
      apiKey: 'k', apiSecret: 's', symbols: ['BTCUSDT', 'ETHUSDT'], pollMs: 5000,
      fetchImpl: async (url) => {
        const params = new URL(url).searchParams
        if (!params.has('fromId')) return Response.json([trade(1, 10, '3000', '1', true)])
        if (fail && params.get('symbol') === 'ETHUSDT') return new Response(null, { status: 503 })
        return Response.json(params.get('fromId') === '2' ? [trade(2, 11, '2750', '1', false)] : [])
      },
    })
    await source.pollOnce()
    await expect(source.pollOnce()).rejects.toThrow(/ETHUSDT.*503/)
    await expect(source.pollOnce()).rejects.toThrow(/ETHUSDT.*503/)
    fail = false
    expect((await source.pollOnce()).map((f) => [f.symbol, f.pnl])).toEqual([
      ['BTCUSDT', -250], ['ETHUSDT', -250],
    ])
    expect(await source.pollOnce()).toEqual([])
  })

  it('establishes a healthy baseline even when an earlier symbol fails on startup', async () => {
    let first = true
    const source = new BinanceTestnetSource({
      apiKey: 'k', apiSecret: 's', symbols: ['BTCUSDT', 'ETHUSDT'], pollMs: 5000,
      fetchImpl: async (url) => {
        const params = new URL(url).searchParams
        if (first && params.get('symbol') === 'BTCUSDT') return new Response(null, { status: 503 })
        const history = [trade(1, 10, '3000', '1', true)]
        if (!first) history.push(trade(2, 11, '3200', '1', false))
        return Response.json(history.filter((t) => t.id >= Number(params.get('fromId'))))
      },
    })
    await expect(source.pollOnce()).rejects.toThrow(/BTCUSDT.*503/)
    first = false
    expect((await source.pollOnce()).map((f) => [f.symbol, f.pnl])).toEqual([['ETHUSDT', 200]])
  })

  it('keeps a later direct poll from overtaking a pending baseline', async () => {
    let reachedSecondSymbol!: () => void
    const waiting = new Promise<void>((resolve) => { reachedSecondSymbol = resolve })
    let releaseSecondSymbol!: () => void
    const reply = new Promise<void>((resolve) => { releaseSecondSymbol = resolve })
    let btcCalls = 0
    let ethCalls = 0
    const source = new BinanceTestnetSource({
      apiKey: '', apiSecret: '', symbols: ['BTCUSDT', 'ETHUSDT'], pollMs: 5000,
      fetchImpl: async (url) => {
        const params = new URL(url).searchParams
        if (params.get('symbol') === 'ETHUSDT') {
          if (++ethCalls === 1) {
            reachedSecondSymbol()
            await reply
          }
          return Response.json([])
        }
        const history = [trade(5, 80, '3000', '1', true)]
        if (++btcCalls > 1) history.push(trade(6, 81, '3100', '1', false))
        return Response.json(history.filter((t) => t.id >= Number(params.get('fromId'))))
      },
    })
    const baseline = source.pollOnce()
    await waiting
    const next = source.pollOnce()
    await setImmediate()
    releaseSecondSymbol()

    const [first, second] = await Promise.all([baseline, next])
    expect(first).toEqual([])
    expect(second).toMatchObject([{ side: 'SELL', pnl: 100 }])
    expect(await source.pollOnce()).toEqual([])
  })

  it('does not offer cancellation before both fills from a successful poll are accounted for', async () => {
    const clock = new FakeClock(new Date(2026, 10, 24, 12).getTime())
    let respond!: (response: Response) => void
    const slowResponse = new Promise<Response>((resolve) => { respond = resolve })
    let requested!: () => void
    const requestedSlowSymbol = new Promise<void>((resolve) => { requested = resolve })
    const cancellations: string[] = []
    const fetchImpl = async (url: string, init?: RequestInit) => {
      const { searchParams } = new URL(url)
      const symbol = searchParams.get('symbol')!
      if (init?.method === 'DELETE') {
        cancellations.push(symbol)
        return Response.json([{ orderId: 42 }])
      }
      if (!searchParams.has('fromId')) {
        return Response.json([trade(1, 10, '3000', '1', true, clock.now())])
      }
      if (symbol === 'BTCUSDT') {
        return Response.json([trade(2, 11, '2750', '1', false, clock.now())])
      }
      requested()
      return slowResponse
    }
    const source = new BinanceTestnetSource({
      apiKey: 'k', apiSecret: 's', symbols: ['BTCUSDT', 'ETHUSDT'], pollMs: 60_000, fetchImpl, clock,
    })
    const engine = new Engine({ source, reasoner: rulesReasoner, transcriber: null, journal: new MemJournal(), limitUsd: 200, clock })
    const ingests: Promise<void>[] = []
    await source.start((fill) => { ingests.push(engine.ingest(fill)) })
    const poll = source.pollOnce()
    try {
      await requestedSlowSymbol
      const initial = engine.getState()
      if (initial.prompt) {
        await engine.note({ fillId: initial.prompt.fillId, reasonIndex: 0 })
        clock.advance(5000)
        await engine.tick()
      }
      const whileWaiting = engine.getState()
      if (whileWaiting.mode === 'limit') await engine.cancelAll()
      expect({ mode: whileWaiting.mode, pnl: whileWaiting.day.pnl, cancellations }).toEqual({
        mode: 'idle', pnl: 0, cancellations: [],
      })
    } finally {
      respond(Response.json([trade(2, 12, '3250', '1', false, clock.now())]))
      source.stop()
      await poll
      await Promise.all(ingests)
    }
    expect(engine.getState()).toMatchObject({
      mode: 'prompt', day: { pnl: 0, limitHit: false }, prompt: { symbol: 'BTCUSDT', queued: 1 },
    })
    await expect(engine.cancelAll()).rejects.toThrow('daily limit not reached')
  })

  it('cancel-all uses DELETE /openOrders per symbol and counts cancelled orders', async () => {
    const calls: { url: string; method: string }[] = []
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? 'GET' })
      return new Response(JSON.stringify([{ orderId: 1 }, { orderId: 2 }]), { status: 200 })
    }
    const src = new BinanceTestnetSource({ apiKey: 'k', apiSecret: 'test-secret', symbols: ['ETHUSDT'], pollMs: 1, fetchImpl, clock: new FakeClock(1) })
    expect(await src.cancelAllOpenOrders()).toBe(2)
    expect(calls[0]!.method).toBe('DELETE')
    expect(calls[0]!.url).toContain('/api/v3/openOrders?symbol=ETHUSDT')
  })

  it('counts a repeated cancellation ID only once within its symbol and kind', async () => {
    const source = new BinanceTestnetSource({
      apiKey: 'k', apiSecret: 's', symbols: ['BTCUSDT', 'ETHUSDT'], pollMs: 5000,
      fetchImpl: async () => Response.json([
        { orderId: 7, orderListId: -1 }, { orderId: 7 }, { orderListId: 7 }, { orderListId: 7 },
      ]),
    })
    expect(await source.cancelAllOpenOrders()).toBe(4)
  })

  it('shows the total cancelled today after retrying a partially successful cancellation', async () => {
    const clock = new FakeClock(new Date(2026, 10, 24, 12).getTime())
    let retry = false
    const source = new BinanceTestnetSource({
      apiKey: 'k', apiSecret: 's', symbols: ['BTCUSDT', 'ETHUSDT'], pollMs: 5000, clock,
      fetchImpl: async (url) => {
        if (new URL(url).searchParams.get('symbol') === 'BTCUSDT') {
          return retry ? Response.json({ code: -2011 }, { status: 400 }) : Response.json([{ orderId: 1 }])
        }
        return retry ? Response.json([{ orderId: 2 }]) : new Response(null, { status: 503 })
      },
    })
    const engine = new Engine({ source, reasoner: rulesReasoner, transcriber: null, journal: new MemJournal(), limitUsd: 200, clock })
    await engine.ingest(mkFill({ id: 'loss', time: clock.now(), pnl: -250 }))
    await engine.note({ reasonIndex: 0 })
    await engine.flush()
    await expect(engine.cancelAll()).rejects.toThrow(/ETHUSDT.*503/)
    expect(engine.getState()).toMatchObject({ mode: 'limit', limit: { cancelled: false, cancelledCount: 0 } })
    retry = true
    await expect(engine.cancelAll()).resolves.toMatchObject({
      cancelled: 1, state: { limit: { cancelled: true, cancelledCount: 2 } },
    })
  })

  it('treats Binance -2011 (nothing to cancel) as zero', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ code: -2011, msg: 'Unknown order sent.' }), { status: 400 })
    const src = new BinanceTestnetSource({ apiKey: 'k', apiSecret: 's', symbols: ['ETHUSDT'], pollMs: 1, fetchImpl, clock: new FakeClock(1) })
    expect(await src.cancelAllOpenOrders()).toBe(0)
  })

  it('accepts a cancellation response that includes an order list', async () => {
    const source = new BinanceTestnetSource({
      apiKey: 'k', apiSecret: 's', symbols: ['ETHUSDT'], pollMs: 1, clock: new FakeClock(1),
      fetchImpl: async () => Response.json([{ orderId: 1 }, { orderListId: 12, orders: [{ orderId: 2 }, { orderId: 3 }] }]),
    })
    expect(await source.cancelAllOpenOrders()).toBe(2)
  })

  it.each([{ error: 'temporarily unavailable' }, 'temporarily unavailable', [[null, { error: 'unavailable' }]]])(
    'does not mark orders cancelled after an unexpected successful response: %j',
    async (unexpected) => {
      const clock = new FakeClock(Date.UTC(2026, 10, 24, 12))
      let body: unknown = unexpected
      const attempted: string[] = []
      let btcOpen = true
      const fetchImpl = async (url: string) => {
        const symbol = new URL(url).searchParams.get('symbol')!
        attempted.push(symbol)
        if (symbol === 'ETHUSDT') return Response.json(body)
        if (!btcOpen) return Response.json({ code: -2011 }, { status: 400 })
        btcOpen = false
        return Response.json([{ orderId: 19 }])
      }
      const source = new BinanceTestnetSource({ apiKey: 'k', apiSecret: 's', symbols: ['ETHUSDT', 'BTCUSDT'], pollMs: 5000, fetchImpl, clock })
      const engine = new Engine({ source, reasoner: rulesReasoner, transcriber: null, journal: new MemJournal(), limitUsd: 200, clock })
      await engine.ingest(mkFill({ id: 'loss', time: clock.now(), pnl: -250 }))
      await engine.note({ fillId: 'loss', reasonIndex: 0 })
      await engine.flush()

      await expect(engine.cancelAll()).rejects.toThrow(/invalid.*response/i)
      expect(engine.getState()).toMatchObject({ mode: 'limit', limit: { cancelled: false, cancelledCount: 0 } })
      expect(attempted).toEqual(['ETHUSDT', 'BTCUSDT'])

      body = [{ orderId: 42 }]
      await expect(engine.cancelAll()).resolves.toMatchObject({ cancelled: 1, state: { limit: { cancelled: true } } })
    },
  )
})
