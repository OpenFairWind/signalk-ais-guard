'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { postprocessTrajectory } = require('../plugin/ml-postprocessor')

const descriptor = { manifest: { compatibility: { postprocessor: 'piecewise-linear-v1' }, output: {
  name: 'relativeTrajectory', components: ['starboard', 'forward'], horizonsSeconds: [30, 60, 120, 180, 300], positionScaleM: 10000
} } }
const longitudePerMeter = 180 / (Math.PI * 6371008.8)
function windowAt(x, y = 0, cog = 0) {
  const field = value => ({ value, origin: 'observed' })
  return { own: { frames: [{ position: field({ latitude: 0, longitude: 0 }), cog: field(cog) }] },
    target: { frames: [{ position: field({ latitude: y * longitudePerMeter, longitude: x * longitudePerMeter }) }] } }
}
function trajectory(...points) { return points.flat().map(value => value / 10000) }

test('crossing minimum is solved inside the first linear segment including t=0', () => {
  const result = postprocessTrajectory(trajectory([-1000, 0], [-2000, 0], [-3000, 0], [-4000, 0], [-5000, 0]), windowAt(1000), descriptor)
  assert.equal(result.status, 'ok')
  assert.ok(result.cpaM < 1e-6)
  assert.ok(Math.abs(result.tcpaSeconds - 15) < 1e-9)
  assert.equal(result.diagnostics.segmentIndex, 0)
  assert.ok(Math.abs(result.diagnostics.segmentFraction - 0.5) < 1e-12)
})

test('diverging trajectory selects t=0 and earliest equal minimum wins', () => {
  const diverging = postprocessTrajectory(trajectory([2000, 0], [3000, 0], [4000, 0], [5000, 0], [6000, 0]), windowAt(1000), descriptor)
  assert.equal(diverging.tcpaSeconds, 0)
  assert.equal(diverging.diagnostics.boundary, 'start')
  const equal = postprocessTrajectory(trajectory([1000, 0], [1000, 0], [1000, 0], [1000, 0], [1000, 0]), windowAt(1000), descriptor)
  assert.equal(equal.tcpaSeconds, 0)
  assert.equal(equal.diagnostics.segmentIndex, 0)
})

test('non-monotonic and final-boundary minima never extrapolate', () => {
  const middle = postprocessTrajectory(trajectory([2000, 0], [100, 0], [2000, 0], [3000, 0], [4000, 0]), windowAt(1000), descriptor)
  assert.equal(middle.tcpaSeconds, 60)
  assert.ok(Math.abs(middle.cpaM - 100) < 1e-9)
  const final = postprocessTrajectory(trajectory([900, 0], [800, 0], [700, 0], [600, 0], [500, 0]), windowAt(1000), descriptor)
  assert.equal(final.tcpaSeconds, 300)
  assert.equal(final.diagnostics.boundary, 'end')
})

test('zero-length segment and orientation use the declared starboard-forward frame', () => {
  const rotated = postprocessTrajectory(trajectory([0, 0], [0, 0], [0, 0], [0, 0], [0, 0]), windowAt(1000, 0, Math.PI / 2), descriptor)
  assert.equal(rotated.status, 'ok')
  assert.ok(rotated.cpaM < 1e-6)
  assert.equal(rotated.tcpaSeconds, 30)
})

test('invalid output or missing current position abstains without fabricated CPA', () => {
  assert.equal(postprocessTrajectory([NaN, ...Array(9).fill(0)], windowAt(0), descriptor).status, 'abstain')
  assert.equal(postprocessTrajectory(Array(9).fill(0), windowAt(0), descriptor).status, 'abstain')
  assert.equal(postprocessTrajectory(Array(10).fill(0), {}, descriptor).reason, 'missing-current-relative-position')
  assert.equal(postprocessTrajectory(Array(10).fill(0), windowAt(0), { manifest: {} }).status, 'abstain')
})
