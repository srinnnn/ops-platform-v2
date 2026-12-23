import assert from 'node:assert/strict'
import {createDeviceClient, installWorker} from '@ops-platform/plugin-sdk'

const [loopback, origin] = process.argv.slice(2)
assert.match(loopback, /^http:\/\/127\.0\.0\.1:\d+$/)
const transport = globalThis.fetch
const calls = []
globalThis.fetch = async (url, options) => {
  const target = new URL(url)
  assert.equal(target.origin, origin)
  assert.ok(target.pathname.startsWith('/api/core/v1/'))
  assert.equal(options.credentials, 'omit')
  assert.equal(options.redirect, 'error')
  assert.equal(options.cache, 'no-store')
  const reply = await transport(loopback + target.pathname + target.search, options)
  calls.push([target.pathname.split('/').at(-1), reply.status])
  // Preserve the extension's expected origin while using only the test server.
  return {url, status: reply.status, redirected: reply.redirected, headers: reply.headers, text: () => reply.text()}
}

// Browser events and persistence are synthetic. The installed worker encrypts
// its own state, makes all device requests and validates the server's replies.
const rows = new Map()
globalThis.indexedDB = {
  open() {
    const request = {result: {
      createObjectStore() {}, close() {},
      transaction() {
        const tx = {objectStore: () => ({
          get: key => ({result: structuredClone(rows.get(key))}),
          put(value, key) { rows.set(key, structuredClone(value)); return {result: key} },
          delete(key) { rows.delete(key); return {} }
        })}
        queueMicrotask(() => tx.oncomplete())
        return tx
      }
    }}
    queueMicrotask(() => { request.onupgradeneeded(); request.onsuccess() })
    return request
  }
}
function event() {
  return {addListener(listener) { this.emit = listener }}
}
const getURL = file => 'chrome-extension://fixture/' + file
const page = getURL('options.html')
const sender = {id: 'fixture', url: page, frameId: 0, tab: {id: 1, url: page}}
const runtime = {
  id: sender.id, getURL, onMessage: event(), onStartup: event(), onInstalled: event(),
  getManifest: () => ({version: '1.2.0', options_ui: {page: 'options.html', open_in_tab: true}}),
  sendMessage(message) {
    return new Promise(resolve => {
      if (!runtime.onMessage.emit(message, sender, resolve)) resolve(undefined)
    })
  }
}
const timers = new Map(), opened = []
const alarms = {
  onAlarm: event(), get: async key => timers.get(key),
  create: async (key, options) => timers.set(key, options),
  clear: async key => timers.delete(key)
}
installWorker({runtime, alarms, tabs: {create: async ({url}) => opened.push(new URL(url))}})
const device = createDeviceClient(runtime)
assert.equal((await device.view()).mode, 'empty')
const pending = await device.connect()
assert.equal(pending.state, 'approving')
assert.equal(opened.length, 1)
assert.equal(opened[0].origin, origin)
assert.equal(opened[0].pathname, '/downloads')
assert.equal((await device.check(pending.handle)).state, 'approving')
assert.deepEqual(calls, [['redeem', 404]])

const query = opened[0].searchParams
assert.equal(query.get('scheduled_reviews'), '1')
process.stdout.write(JSON.stringify({
  code_challenge: query.get('device_challenge'), device_name: query.get('device_name'), client: query.get('client')
}) + '\n')
let approval = ''
for await (const chunk of process.stdin) approval += chunk
assert.equal(approval, 'approved')

const active = await device.check(pending.handle)
assert.equal(active.state, 'connected')
assert.equal(active.scheduled, true)
assert.ok(active.heartbeat)
assert.equal(timers.size, 1)
const [name] = timers.keys()
const beforePause = calls.length
assert.equal((await device.pause(active.handle)).state, 'paused')
assert.equal(timers.size, 0)
alarms.onAlarm.emit({name})
assert.equal((await device.view()).mode, 'paused')
assert.equal(calls.length, beforePause)
assert.equal((await device.resume(active.handle)).state, 'connected')
assert.equal(timers.size, 1)
assert.equal((await device.revoke(active.handle)).state, 'revoked')
assert.equal((await device.view()).mode, 'empty')
assert.equal(timers.size, 0)
assert.equal(rows.size, 0)
assert.ok(calls.slice(1).every(([, status]) => status === 200))
assert.equal(calls.filter(([item]) => item === 'heartbeats').length, 2)
assert.equal(calls.at(-1)[0], 'device-revocation')
