import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { OsEventTypeList } from '@evenrealities/even_hub_sdk'

// Load the SDK above before providing the window used by the app's background hooks.
globalThis.window = {}
const { Api } = await import('../src/api.ts')
const { startApp } = await import('../src/app.ts')

const server = 'http://server.invalid'
const otherServer = 'http://other-server.invalid'
const pcm = new Uint8Array(3200).fill(42)

function setup(t, stopAudio = Promise.resolve(), {
  rebuild = async () => true,
  getState = async () => new Response(null, { status: 503 }),
} = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const streams = new Map()
  const uploads = []
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input)
    if (url.pathname === '/api/events') {
      return new Response(new ReadableStream({
        start(controller) {
          streams.set(url.origin, controller)
          init.signal.addEventListener('abort', () => controller.close(), { once: true })
        },
      }))
    }
    if (url.pathname === '/api/state') return getState()
    assert.equal(url.pathname, '/api/voice')
    uploads.push({ server: url.origin, fillId: url.searchParams.get('fillId'), audio: init.body })
    return Response.json({ error: 'no pending prompt for that fill' }, { status: 404 })
  })

  let receive
  let version = 0
  const bridge = {
    async createStartUpPageContainer() { return 0 },
    rebuildPageContainer: rebuild,
    async textContainerUpgrade() { return true },
    async audioControl(enabled) {
      if (!enabled) await stopAudio
      return true
    },
    onEvenHubEvent(callback) {
      receive = callback
      return () => { receive = undefined }
    },
  }
  const start = () => startApp(bridge, { server, pair: '424242' }, { status() {} })
  let app = start()
  t.after(() => app.dispose())

  async function prompt(origin, fillId) {
    const state = {
      version: ++version, mode: 'prompt', testnet: true, now: 0,
      day: { notes: 0, pnl: 0, limit: 200, limitHit: false },
      prompt: { fillId, line: fillId, reasons: [{ tag: 'rebalance' }], queued: 0 },
      saved: null, limit: { cancelled: false, cancelledCount: 0 },
    }
    streams.get(origin).enqueue(new TextEncoder().encode(`event: state\ndata: ${JSON.stringify(state)}\n\n`))
    await setImmediate()
    return state
  }

  async function record() {
    receive({ sysEvent: { eventType: OsEventTypeList.LONG_PRESS_EVENT } })
    await setImmediate()
    receive({ audioEvent: { audioPcm: pcm } })
  }

  return {
    app, prompt, record, uploads,
    restart() {
      app.dispose()
      app = start()
    },
    release() { receive({ sysEvent: { eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT } }) },
  }
}

test('sends a voice note only for the fill shown when recording began', async (t) => {
  const { prompt, record, release, uploads } = setup(t)
  await prompt(server, 'first-fill')
  await record()
  await prompt(server, 'next-fill')
  release()
  await setImmediate()

  assert.deepEqual(uploads.map(({ server, fillId }) => ({ server, fillId })), [{ server, fillId: 'first-fill' }])
  assert.deepEqual(uploads[0].audio, pcm)
})

test('discards a recording still stopping when the server is changed', async (t) => {
  const stopped = Promise.withResolvers()
  const { app, prompt, record, release, uploads } = setup(t, stopped.promise)
  await prompt(server, 'old-server-fill')
  await record()
  release()
  app.updateSettings({ server: otherServer, pair: '424242' })
  await prompt(otherServer, 'new-server-fill')
  stopped.resolve()
  await setImmediate()

  assert.deepEqual(uploads.map(({ server, fillId }) => ({ server, fillId })), [])
})

test('uses live state when a snapshot from the previous server is restored', async (t) => {
  const { app, prompt, record, release, uploads } = setup(t)
  await prompt(server, 'old-server-fill')
  const snapshot = window.__getStateSnapshot()

  app.updateSettings({ server: otherServer, pair: '424242' })
  window.__restoreState(snapshot)
  await record()
  release()
  await setImmediate()
  assert.deepEqual(uploads, [])

  await prompt(otherServer, 'new-server-fill')
  window.__restoreState(snapshot)
  await record()
  release()
  await setImmediate()

  assert.deepEqual(uploads.map(({ server, fillId }) => ({ server, fillId })), [{ server: otherServer, fillId: 'new-server-fill' }])
})

test('keeps a recording when the same connection settings are saved again', async (t) => {
  const { app, prompt, record, release, uploads } = setup(t)
  await prompt(server, 'same-fill')
  await record()
  app.updateSettings({ server, pair: '424242' })
  await prompt(server, 'same-fill')
  release()
  await setImmediate()

  assert.deepEqual(uploads.map(({ server, fillId }) => ({ server, fillId })), [{ server, fillId: 'same-fill' }])
  assert.deepEqual(uploads[0].audio, pcm)
})

test('records for the displayed fill while a new glasses page is still loading', async (t) => {
  const nextPage = Promise.withResolvers()
  const rebuilding = Promise.withResolvers()
  const { prompt, record, release, uploads } = setup(t, undefined, {
    async rebuild(page) {
      if (page.textObject[0].content.startsWith('next-fill')) {
        rebuilding.resolve()
        await nextPage.promise
      }
      return true
    },
  })
  t.after(() => nextPage.resolve())
  await prompt(server, 'visible-fill')
  await prompt(server, 'next-fill')
  await rebuilding.promise
  await record()
  await prompt(server, 'visible-fill')
  release()
  await setImmediate()

  assert.deepEqual(uploads.map(({ server, fillId }) => ({ server, fillId })), [{ server, fillId: 'visible-fill' }])
  assert.deepEqual(uploads[0].audio, pcm)
})

test('the voice client still allows the server to choose the first pending fill', async (t) => {
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.equal(input, `${server}/api/voice`)
    assert.equal(init.method, 'POST')
    assert.deepEqual(init.body, pcm)
    return Response.json({ text: '利確' })
  })
  const api = new Api({ server, pair: '424242' })
  assert.deepEqual(await api.voice(pcm), { text: '利確' })
})

test('can record a restored fill when HTTP is ready and the event stream is still waiting', async (t) => {
  let liveState
  const { prompt, restart, record, release, uploads } = setup(t, undefined, {
    getState: async () => Response.json(liveState),
  })
  liveState = await prompt(server, 'restored-fill')
  const snapshot = window.__getStateSnapshot()

  restart()
  window.__restoreState(snapshot)
  await setImmediate()
  await record()
  release()
  await setImmediate()

  assert.deepEqual(uploads.map(({ server, fillId }) => ({ server, fillId })), [{ server, fillId: 'restored-fill' }])
  assert.deepEqual(uploads[0].audio, pcm)
})
