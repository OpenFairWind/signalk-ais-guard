'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { createTrackManager } = require('../plugin/track-manager')
const { MlInferenceCoordinator } = require('../plugin/ml-coordinator')
const { FakeScheduler, FakeInferenceBackend } = require('./support/fake-inference-backend')

const NOW = 1800000000000
const packageDirectory = path.join(__dirname, 'fixtures/onnx-test-model')
const context = 'vessels.urn:mrn:imo:mmsi:123456789'

function harness() {
  const scheduler = new FakeScheduler(NOW)
  const backend = new FakeInferenceBackend({ scheduler })
  const trackManager = createTrackManager({ now: () => scheduler.now(),
    getConfig: () => ({ predictionHistorySeconds: 180, targetExpireSeconds: 600 }),
    isExplicitStationKeeping: () => false })
  const coordinator = new MlInferenceCoordinator({ trackManager, backend, scheduler,
    resolveRaw: () => ({ status: 'prediction', cpaNm: 0.5, tcpaMinutes: 2, confidence: 0.8 }) })
  function position(vessel, latitude = 40) {
    trackManager.consume({ context: vessel, updates: [{ timestamp: new Date(scheduler.now()).toISOString(), values: [
      { path: 'navigation.position', value: { latitude, longitude: 14 } },
      { path: 'navigation.speedOverGround', value: 2 },
      { path: 'navigation.courseOverGroundTrue', value: 0 }
    ] }] })
  }
  function tick() { coordinator.tick(); scheduler.advanceBy(0) }
  return { scheduler, backend, trackManager, coordinator, position, tick }
}

async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve() }

test('coordinator batches eligible targets and commits only exact current keys', async () => {
  const h = harness()
  h.position('vessels.self')
  h.position(context, 40.01)
  h.position('vessels.other', 40.02)
  await h.coordinator.start(packageDirectory)
  h.scheduler.advanceBy(0)
  await settle()
  assert.deepEqual(h.backend.pendingBatches(), [{ id: 1, size: 2 }])
  const key = h.coordinator.desired.get(context)
  h.backend.resolve(1)
  await settle()
  assert.equal(h.coordinator.cache.get(key).status, 'prediction')
  assert.equal(h.coordinator.lookup(context, NOW).status, 'prediction')
  assert.equal(h.coordinator.lookup(context, NOW + 10000), null)
  h.backend.setHealth('DEGRADED')
  assert.equal(h.coordinator.lookup(context, NOW), null)
  assert.equal(h.coordinator.status().inFlightCount, 0)
  await h.coordinator.shutdown()
})

test('changed evidence coalesces behind in-flight work and rejects stale completion', async () => {
  const h = harness()
  h.position('vessels.self')
  h.position(context, 40.01)
  await h.coordinator.start(packageDirectory)
  h.scheduler.advanceBy(0)
  await settle()
  const oldKey = h.coordinator.desired.get(context)
  h.position(context, 40.02)
  h.tick()
  await settle()
  assert.equal(h.backend.pendingBatches().length, 1)
  h.backend.resolve(1)
  await settle()
  assert.equal(h.coordinator.cache.get(oldKey), null)
  h.scheduler.advanceBy(0)
  await settle()
  assert.deepEqual(h.backend.pendingBatches(), [{ id: 2, size: 1 }])
  const newKey = h.coordinator.desired.get(context)
  h.backend.resolve(2)
  await settle()
  assert.equal(h.coordinator.cache.get(newKey).status, 'prediction')
  await h.coordinator.shutdown()
})

test('timeout and late result cannot commit or busy-retry', async () => {
  const h = harness()
  h.position('vessels.self')
  h.position(context)
  await h.coordinator.start(packageDirectory)
  h.scheduler.advanceBy(0)
  await settle()
  const key = h.coordinator.desired.get(context)
  h.scheduler.advanceBy(5000)
  assert.equal(h.coordinator.status().inFlightCount, 0)
  assert.deepEqual(h.backend.pendingBatches(), [{ id: 1, size: 1 }])
  h.backend.resolve(1)
  await settle()
  assert.equal(h.coordinator.cache.get(key), null)
  assert.deepEqual(h.backend.pendingBatches(), [])
  await h.coordinator.shutdown()
})

test('batch failure commits nothing and shutdown invalidates late result', async () => {
  const h = harness()
  h.position('vessels.self')
  h.position(context)
  await h.coordinator.start(packageDirectory)
  h.scheduler.advanceBy(0)
  await settle()
  const key = h.coordinator.desired.get(context)
  h.backend.reject(1)
  await settle()
  assert.equal(h.coordinator.cache.get(key), null)
  assert.deepEqual(h.backend.pendingBatches(), [])
  h.tick()
  await settle()
  assert.deepEqual(h.backend.pendingBatches(), [{ id: 2, size: 1 }])
  await h.coordinator.shutdown()
  assert.equal(h.coordinator.status().health, 'UNAVAILABLE')
  assert.equal(h.coordinator.cache.size, 0)
  await settle()
  assert.equal(h.coordinator.cache.size, 0)
})

test('per-item invalid output is isolated and degraded health gates inference', async () => {
  const h = harness()
  h.position('vessels.self')
  h.position(context)
  h.position('vessels.other', 40.02)
  await h.coordinator.start(packageDirectory)
  h.scheduler.advanceBy(0)
  await settle()
  const key = h.coordinator.desired.get(context)
  const otherKey = h.coordinator.desired.get('vessels.other')
  h.backend.resolve(1, [{ status: 'ok', trajectory: [NaN, ...Array(9).fill(0)] }, { status: 'ok', trajectory: Array(10).fill(0) }])
  await settle()
  assert.equal(h.coordinator.cache.get(key), null)
  assert.equal(h.coordinator.cache.get(otherKey).status, 'prediction')
  h.backend.setHealth('DEGRADED')
  h.tick()
  assert.equal(h.coordinator.status().health, 'DEGRADED')
  assert.deepEqual(h.backend.pendingBatches(), [])
  h.backend.setHealth('READY')
  h.tick()
  await settle()
  assert.deepEqual(h.backend.pendingBatches(), [{ id: 2, size: 1 }])
  await h.coordinator.shutdown()
})

test('expiry triggered outside the coordinator evicts its lifecycle cache and desired entry', async () => {
  const h = harness()
  h.position('vessels.self')
  h.position(context, 40.01)
  await h.coordinator.start(packageDirectory)
  h.scheduler.advanceBy(0)
  await settle()
  const key = h.coordinator.desired.get(context)
  h.backend.resolve(1)
  await settle()
  assert.equal(h.coordinator.cache.get(key).status, 'prediction')
  const ended = h.trackManager.expireTargets(NOW + 600000)
  assert.equal(ended.length, 1)
  assert.equal(h.coordinator.cache.get(key), null)
  assert.equal(h.coordinator.desired.has(context), false)
  await h.coordinator.shutdown()
  h.position(context, 40.01)
  h.trackManager.expireTargets(NOW + 1200000)
})
