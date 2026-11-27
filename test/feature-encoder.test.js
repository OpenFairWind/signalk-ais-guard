'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createTrackManager } = require('../plugin/track-manager')
const { buildTrackWindow } = require('../plugin/track-window')
const { encodeEncounter, DYNAMIC_ORDER, STATIC_ORDER, QUALITY_ORDER } = require('../plugin/feature-encoder')
const golden = require('./fixtures/encounter-v1-golden.json')

const NOW = 1800000000000
const east = metres => metres / 6371008.8 * 180 / Math.PI

function scenario(ownSpeed = 0, targetSpeed = 5, ownCourse = 0, targetCourse = 0) {
  const manager = createTrackManager({ getConfig: () => ({ predictionHistorySeconds: 180 }), now: () => NOW, isExplicitStationKeeping: () => false })
  function send(context, values) {
    manager.consume({ context, updates: [{ timestamp: new Date(NOW).toISOString(), values: Object.entries(values).map(([path, value]) => ({ path, value })) }] })
  }
  send('vessels.self', { 'navigation.position': { latitude: 0, longitude: 0 }, 'navigation.speedOverGround': ownSpeed, 'navigation.courseOverGroundTrue': ownCourse })
  send('vessels.test', { 'navigation.position': { latitude: 0, longitude: east(1000) }, 'navigation.speedOverGround': targetSpeed, 'navigation.courseOverGroundTrue': targetCourse })
  return buildTrackWindow({ own: manager.getVesselState('vessels.self'), target: manager.getVesselState('vessels.test'), referenceTime: NOW })
}

function approximately(actual, expected, tolerance) {
  assert.equal(actual.length, expected.length)
  actual.forEach((value, index) => assert.ok(Math.abs(value - expected[index]) <= tolerance, `feature ${index}: ${value} != ${expected[index]}`))
}

test('encounter-v1 freezes tensor shapes, order and Python-readable golden vector', () => {
  const encoded = encodeEncounter(scenario())
  assert.equal(encoded.featureSet, golden.featureSet)
  assert.deepEqual(encoded.shapes, { dynamic: [25, 32], static: [14], quality: [10] })
  assert.equal(DYNAMIC_ORDER.length, 32)
  assert.equal(STATIC_ORDER.length, 14)
  assert.equal(QUALITY_ORDER.length, 10)
  assert.deepEqual(encoded.featureOrder.dynamic, DYNAMIC_ORDER)
  assert.equal(encoded.tensors.dynamic.length, 800)
  assert.ok(encoded.tensors.dynamic.slice(0, golden.zeroDynamicRowsBeforeLast * 32).every(value => value === 0))
  approximately(Array.from(encoded.tensors.dynamic.slice(-32)), golden.lastDynamicRow, golden.floatTolerance)
  approximately(Array.from(encoded.tensors.static), golden.static, golden.floatTolerance)
  approximately(Array.from(encoded.tensors.quality), golden.quality, golden.floatTolerance)
})

test('real zero motion has a validity mask distinct from missing motion', () => {
  const valid = encodeEncounter(scenario())
  assert.equal(valid.tensors.dynamic.at(-32 + 8), 0)
  assert.equal(valid.tensors.dynamic.at(-32 + 24), 1)
  const window = scenario()
  window.own.frames.at(-1).sog = { value: null, origin: 'missing' }
  const missing = encodeEncounter(window)
  assert.equal(missing.tensors.dynamic.at(-32 + 8), 0)
  assert.equal(missing.tensors.dynamic.at(-32 + 24), 0)
  assert.equal(missing.tensors.dynamic.at(-32 + 21), 0)
})

test('own-course rotation, clipping and unknown vessel class are deterministic', () => {
  const encoded = encodeEncounter(scenario(0, 50, Math.PI / 2, Math.PI / 2), { targetVesselClass: 'unrecognized' })
  const row = encoded.tensors.dynamic.slice(-32)
  assert.ok(Math.abs(row[0]) < 1e-6)
  assert.ok(Math.abs(row[1] - 0.1) < 1e-6)
  assert.equal(row[9], 1)
  assert.equal(encoded.tensors.static[6], 1)
  assert.equal(encoded.tensors.static[7], 0)
  assert.ok([...encoded.tensors.dynamic, ...encoded.tensors.static, ...encoded.tensors.quality].every(Number.isFinite))
})
