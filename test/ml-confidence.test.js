'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { resolveMlTrajectory, POLICY } = require('../plugin/ml-confidence')
const { PredictionCache, makeInferenceKey } = require('../plugin/ml-cache')

const descriptor = { manifest: { compatibility: { postprocessor: 'piecewise-linear-v1' }, output: {
  name: 'relativeTrajectory', components: ['starboard', 'forward'], horizonsSeconds: [30, 60, 120, 180, 300], positionScaleM: 10000
} } }
const field = value => ({ value, origin: 'observed' })
function quality(overrides = {}) { return { positionCoverage: 1, positionObservedFraction: 1, latestPositionAgeMs: 0,
  diagnostics: { timestampFallbackFraction: 0 }, ...overrides } }
function window(ownQuality = quality(), targetQuality = quality()) {
  return { own: { frames: [{ position: field({ latitude: 0, longitude: 0 }), cog: field(0) }], quality: ownQuality },
    target: { frames: [{ position: field({ latitude: 0, longitude: 0 }) }], quality: targetQuality } }
}
const raw = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]

test('confidence factors are bounded, inspectable and do not alter CPA/TCPA', () => {
  const good = resolveMlTrajectory(raw, window(), descriptor)
  assert.equal(good.status, 'prediction')
  assert.equal(good.cpaNm, 0)
  assert.equal(good.tcpaMinutes, 0)
  assert.equal(good.diagnostics.policy, POLICY)
  assert.equal(good.diagnostics.calibrated, false)
  assert.equal(good.diagnostics.components.C_model, 1)
  const weaker = resolveMlTrajectory(raw, window(quality({ positionCoverage: 0.8, positionObservedFraction: 0.5 }),
    quality({ positionCoverage: 0.8, positionObservedFraction: 0.5, diagnostics: { timestampFallbackFraction: 0.5 } })), descriptor,
  { minimumConfidence: 0 })
  assert.equal(weaker.status, 'prediction')
  assert.equal(weaker.cpaNm, good.cpaNm)
  assert.equal(weaker.tcpaMinutes, good.tcpaMinutes)
  assert.ok(weaker.confidence < good.confidence)
  assert.ok(weaker.confidence >= 0 && weaker.confidence <= 1)
})

test('hard abstentions and low confidence have versioned reasons', () => {
  assert.equal(resolveMlTrajectory(raw, window(quality({ latestPositionAgeMs: 90001 })), descriptor).reason,
    `${POLICY}:insufficient-current-evidence`)
  assert.equal(resolveMlTrajectory(raw, window(quality({ positionCoverage: 0.1 })), descriptor).status, 'abstain')
  assert.equal(resolveMlTrajectory(raw, window(quality({ positionCoverage: NaN })), descriptor).reason,
    `${POLICY}:invalid-quality`)
  assert.equal(resolveMlTrajectory([NaN, ...raw.slice(1)], window(), descriptor).reason,
    `${POLICY}:invalid-trajectory-values`)
  const weak = resolveMlTrajectory(raw, window(quality({ positionCoverage: 0.5, positionObservedFraction: 0 }),
    quality({ positionCoverage: 0.5, positionObservedFraction: 0 })), descriptor)
  assert.equal(weak.reason, `${POLICY}:low-confidence`)
  assert.ok(weak.diagnostics.components.C_data < 1)
  const implausible = resolveMlTrajectory([1, 0, ...raw.slice(2)], window(), descriptor)
  assert.equal(implausible.reason, `${POLICY}:implausible-trajectory`)
})

test('exact-key cache retains immutable factor diagnostics for resolved results', () => {
  const own = { context: 'vessels.self', trackLifecycleId: 'a', canonical: { trackSequence: 1, contextSequence: 0 } }
  const target = { context: 'vessels.target', trackLifecycleId: 'b', canonical: { trackSequence: 1, contextSequence: 0 } }
  const key = makeInferenceKey({ own, target, referenceTime: 10000, modelId: 'model', modelVersion: '1.0.0' })
  const cache = new PredictionCache()
  const result = cache.set(key, resolveMlTrajectory(raw, window(), descriptor))
  assert.equal(result.diagnostics.components.C_model, 1)
  assert.equal(Object.isFrozen(result.diagnostics.components), true)
  assert.throws(() => cache.set(key, { ...result, diagnostics: { value: Infinity } }), /invalid-cache-diagnostics/)
})
