'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { FakeScheduler, FakeInferenceBackend } = require('./support/fake-inference-backend')

const descriptor = { modelId: 'test-only-onnx', modelVersion: '0.0.1' }

test('fake backend resolves manual batches out of order with raw trajectory only', async () => {
  const backend = new FakeInferenceBackend()
  await backend.start(descriptor)
  const first = backend.infer([{}, {}])
  const second = backend.infer([{}])
  assert.deepEqual(backend.pendingBatches(), [{ id: 1, size: 2 }, { id: 2, size: 1 }])
  backend.resolve(2, [{ status: 'ok', trajectory: Array(10).fill(2) }])
  assert.deepEqual(await second, [{ status: 'ok', trajectory: Array(10).fill(2) }])
  backend.resolve(1, [{ status: 'ok', trajectory: Array(10).fill(1) }, { status: 'error', reason: 'item-failed' }])
  const output = await first
  assert.equal(output[0].trajectory.length, 10)
  assert.equal(output[1].status, 'error')
  assert.equal(Object.hasOwn(output[0], 'cpaNm'), false)
  assert.equal(Object.hasOwn(output[0], 'confidence'), false)
  await backend.stop()
})

test('fake backend supports immediate success, non-finite output and whole-batch failure', async () => {
  const immediate = new FakeInferenceBackend({ mode: 'immediate' })
  await immediate.start(descriptor)
  assert.equal((await immediate.infer([{}]))[0].trajectory.length, 10)
  await immediate.stop()
  const manual = new FakeInferenceBackend()
  await manual.start(descriptor)
  const nonfinite = manual.infer([{}])
  manual.resolve(1, [{ status: 'ok', trajectory: [NaN, ...Array(9).fill(0)] }])
  assert.equal(Number.isNaN((await nonfinite)[0].trajectory[0]), true)
  const failed = manual.infer([{}])
  manual.reject(2, 'inference-failed')
  await assert.rejects(failed, /inference-failed/)
})

test('fake scheduler and health transitions require no sleeps', async () => {
  const scheduler = new FakeScheduler(1000)
  const backend = new FakeInferenceBackend({ scheduler, startupFailure: true })
  await assert.rejects(backend.start(descriptor), /fake-startup-failure/)
  assert.equal(backend.status().health, 'DEGRADED')
  await assert.rejects(backend.infer([{}]), /backend-not-ready/)
  backend.startupFailure = false
  await backend.start(descriptor)
  assert.equal(backend.status().health, 'READY')
  const events = []
  scheduler.setTimeout(() => events.push('timeout'), 50)
  scheduler.setTimeout(() => events.push('later'), 100)
  scheduler.advanceBy(50)
  assert.deepEqual(events, ['timeout'])
  scheduler.advanceBy(50)
  assert.deepEqual(events, ['timeout', 'later'])
  backend.setHealth('DEGRADED')
  await assert.rejects(backend.infer([{}]), /backend-not-ready/)
  backend.setHealth('READY')
  await backend.stop()
  assert.equal(backend.status().health, 'UNAVAILABLE')
})
