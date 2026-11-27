'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { makeInferenceKey, equalInferenceKeys, PredictionCache } = require('../plugin/ml-cache')

function state(context, lifecycleId, trackSequence = 1, contextSequence = 0) {
  return { context, trackLifecycleId: lifecycleId, canonical: { trackSequence, contextSequence } }
}

function key(overrides = {}) {
  return makeInferenceKey({
    own: state('vessels.self', 'track-1'), target: state('vessels.target', 'track-2'),
    referenceTime: 1800000000000, modelId: 'gru-v0', modelVersion: '0.0.1', ...overrides
  })
}

test('InferenceKey is exact, immutable, and excludes backend/runtime generation', () => {
  const first = key({ backendGeneration: 1, coordinatorGeneration: 4 })
  const second = key({ backendGeneration: 9, coordinatorGeneration: 12 })
  assert.equal(Object.isFrozen(first), true)
  assert.equal(equalInferenceKeys(first, second), true)
  assert.equal(Object.hasOwn(first, 'backendGeneration'), false)
  const changes = [
    { own: state('vessels.self', 'track-99') },
    { own: state('vessels.self', 'track-1', 2) },
    { own: state('vessels.self', 'track-1', 1, 1) },
    { target: state('vessels.target', 'track-99') },
    { target: state('vessels.target', 'track-2', 2) },
    { target: state('vessels.target', 'track-2', 1, 1) },
    { referenceTime: 1800000010000 },
    { windowPolicy: 'track-window-v2' },
    { featureSet: 'encounter-v2' },
    { modelId: 'other-model' },
    { modelVersion: '0.0.2' }
  ]
  for (const change of changes) assert.equal(equalInferenceKeys(first, key(change)), false)
})

test('PredictionCache requires exact key and supports resolved prediction and abstention', () => {
  const cache = new PredictionCache(2)
  const first = key()
  const prediction = cache.set(first, { status: 'prediction', cpaNm: 0, tcpaMinutes: 2, confidence: 0.7 })
  assert.deepEqual(cache.get(first), prediction)
  assert.equal(Object.isFrozen(prediction), true)
  assert.equal(cache.get(key({ referenceTime: 1800000010000 })), null)
  const second = key({ referenceTime: 1800000010000 })
  assert.deepEqual(cache.set(second, { status: 'abstain', reason: 'insufficient-evidence' }), { status: 'abstain', reason: 'insufficient-evidence' })
  assert.equal(cache.get(second).status, 'abstain')
  const third = key({ referenceTime: 1800000020000 })
  cache.set(third, { status: 'abstain', reason: 'low-confidence' })
  assert.equal(cache.size, 2)
  assert.equal(cache.get(first), null)
  assert.equal(cache.deleteTargetLifecycle('track-2'), 2)
  assert.equal(cache.size, 0)
  cache.set(first, prediction)
  cache.clear()
  assert.equal(cache.get(first), null)
})

test('cache refuses invalid or fabricated resolved outputs', () => {
  const cache = new PredictionCache()
  assert.throws(() => cache.set(key(), { status: 'prediction', cpaNm: NaN, tcpaMinutes: 1, confidence: 1 }), /invalid-cache-prediction/)
  assert.throws(() => cache.set(key(), { status: 'prediction', cpaNm: 1, tcpaMinutes: 1, confidence: 2 }), /invalid-cache-prediction/)
  assert.throws(() => cache.set(key(), { status: 'abstain', reason: '' }), /invalid-cache-abstention/)
  assert.throws(() => makeInferenceKey({}), /invalid-inference-key-input/)
})
