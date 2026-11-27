'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createTrackManager } = require('../plugin/track-manager')
const { buildTrackWindow, FRAME_COUNT, FRAME_STEP_MS } = require('../plugin/track-window')

const NOW = 1800000000000
const SELF = 'vessels.self'
const TARGET = 'vessels.urn:mrn:imo:mmsi:123456789'
const RADIUS = 6371008.8
const east = metres => metres / RADIUS * 180 / Math.PI

function fixture() {
  let time = NOW
  const manager = createTrackManager({ getConfig: () => ({ predictionHistorySeconds: 180 }), now: () => time, isExplicitStationKeeping: () => false })
  const send = (context, eventTime, values) => manager.consume({ context, updates: [{ timestamp: new Date(eventTime).toISOString(), values: Object.entries(values).map(([path, value]) => ({ path, value })) }] })
  return { manager, send, clock: value => { time = value }, build: (referenceTime = NOW, asOfTime = referenceTime) => buildTrackWindow({ own: manager.getVesselState(SELF), target: manager.getVesselState(TARGET), referenceTime, asOfTime }) }
}

test('TrackWindow v1 has shared increasing timestamps and bounded metric interpolation', () => {
  const f = fixture()
  f.clock(NOW - 20000)
  f.send(SELF, NOW - 20000, { 'navigation.position': { latitude: 0, longitude: 0 } })
  f.send(TARGET, NOW - 20000, { 'navigation.position': { latitude: 0, longitude: 0 } })
  f.clock(NOW)
  f.send(TARGET, NOW, { 'navigation.position': { latitude: 0, longitude: east(1000) } })
  const window = f.build()
  assert.equal(window.schema, 'ais-guard-track-window')
  assert.equal(window.version, 1)
  assert.equal(window.policy, 'track-window-v1')
  assert.equal(window.frameTimestamps.length, FRAME_COUNT)
  assert.equal(window.frameTimestamps.at(-1), NOW)
  assert.ok(window.frameTimestamps.every((time, i) => i === 0 || time - window.frameTimestamps[i - 1] === FRAME_STEP_MS))
  assert.deepEqual(window.own.frames.map(frame => frame.timestamp), window.target.frames.map(frame => frame.timestamp))
  assert.equal(window.target.frames.at(-2).position.origin, 'interpolated')
  assert.ok(Math.abs(window.target.frames.at(-2).position.value.longitude - east(500)) < 1e-8)
  assert.equal(window.target.frames.at(-1).position.origin, 'observed')
  assert.equal(window.target.quality.positionCoverage, 3 / FRAME_COUNT)
  assert.equal(window.target.quality.positionObservedFraction, 2 / FRAME_COUNT)
  assert.equal(window.target.quality.positionInterpolatedFraction, 1 / FRAME_COUNT)
  assert.equal(window.target.quality.latestPositionAgeMs, 0)
  assert.equal(window.target.quality.cadenceMedianMs, 20000)
  assert.equal(window.target.quality.cadenceMadMs, 0)
  assert.equal(window.target.quality.largestPositionGapMs, 220000)
  assert.equal(window.own.quality.positionCoverage, 1 / FRAME_COUNT)
  assert.equal(window.own.frames.at(-1).position.origin, 'missing')
  assert.equal(window.own.frames.at(-1).position.value, null)
  assert.equal(window.generation.targetLifecycleId, f.manager.getVesselState(TARGET).trackLifecycleId)
})

test('TrackWindow scalar and circular motion interpolation respects invalidation', () => {
  const f = fixture()
  const rad = degrees => degrees * Math.PI / 180
  f.clock(NOW - 20000)
  f.send(TARGET, NOW - 20000, {
    'navigation.position': { latitude: 0, longitude: 0 },
    'navigation.speedOverGround': 2,
    'navigation.courseOverGroundTrue': rad(350),
    'navigation.headingTrue': rad(350),
    'navigation.rateOfTurn': 0.1
  })
  f.clock(NOW)
  f.send(TARGET, NOW, {
    'navigation.position': { latitude: 0, longitude: east(100) },
    'navigation.speedOverGround': 4,
    'navigation.courseOverGroundTrue': rad(10),
    'navigation.headingTrue': rad(10),
    'navigation.rateOfTurn': 0.3
  })
  const frame = f.build().target.frames.at(-2)
  assert.equal(frame.sog.value, 3)
  assert.equal(frame.sog.origin, 'interpolated')
  assert.ok(Math.min(frame.cog.value, 2 * Math.PI - frame.cog.value) < 1e-10)
  assert.ok(Math.min(frame.heading.value, 2 * Math.PI - frame.heading.value) < 1e-10)
  assert.ok(Math.abs(frame.rot.value - 0.2) < 1e-12)
  f.send(TARGET, NOW - 10000, { 'navigation.speedOverGround': null })
  const invalidated = f.build().target.frames.at(-2)
  assert.equal(invalidated.sog.origin, 'missing')
  assert.equal(invalidated.sog.value, null)
})

test('TrackWindow excludes late receipt after asOfTime and future event time', () => {
  const f = fixture()
  f.clock(NOW - 20000)
  f.send(TARGET, NOW - 20000, { 'navigation.position': { latitude: 0, longitude: 0 } })
  f.clock(NOW)
  f.send(TARGET, NOW - 10000, { 'navigation.position': { latitude: 0, longitude: east(100) } })
  f.send(TARGET, NOW + 10000, { 'navigation.position': { latitude: 0, longitude: east(200) } })
  const replay = f.build(NOW, NOW - 5000)
  assert.equal(replay.target.frames.at(-2).position.origin, 'missing')
  const live = f.build()
  assert.equal(live.target.frames.at(-2).position.origin, 'observed')
  assert.equal(live.target.frames.at(-1).position.origin, 'missing')
})

test('historical asOf replay stays unchanged after later-arriving evidence', () => {
  const f = fixture()
  f.clock(NOW - 10000)
  f.send(TARGET, NOW - 10000, { 'navigation.position': { latitude: 0, longitude: 0 } })
  const before = f.build(NOW, NOW - 10000)
  f.clock(NOW)
  f.send(TARGET, NOW - 20000, { 'navigation.position': { latitude: 0, longitude: east(100) } })
  const after = f.build(NOW, NOW - 10000)
  assert.deepEqual(after.target.frames, before.target.frames)
  assert.equal(f.build().target.frames.at(-3).position.origin, 'observed')
})

test('position interpolation is bounded and cannot cross explicit invalidation', () => {
  const f = fixture()
  f.clock(NOW - 40000)
  f.send(TARGET, NOW - 40000, { 'navigation.position': { latitude: 0, longitude: 0 } })
  f.clock(NOW)
  f.send(TARGET, NOW, { 'navigation.position': { latitude: 0, longitude: east(100) } })
  assert.equal(f.build().target.frames.at(-3).position.origin, 'missing')
  f.send(TARGET, NOW - 10000, { 'navigation.position': null })
  assert.equal(f.build().target.frames.at(-2).position.origin, 'missing')
})

test('implausible position jumps do not become interpolated evidence', () => {
  const f = fixture()
  f.clock(NOW - 20000)
  f.send(TARGET, NOW - 20000, { 'navigation.position': { latitude: 0, longitude: 0 } })
  f.clock(NOW)
  f.send(TARGET, NOW, { 'navigation.position': { latitude: 0, longitude: east(10000) } })
  assert.equal(f.build().target.frames.at(-2).position.origin, 'missing')
})

test('quality fractions remain finite for empty evidence and report receive fallback', () => {
  const f = fixture()
  f.clock(NOW)
  f.manager.consume({ context: TARGET, updates: [{ values: [{ path: 'navigation.position', value: { latitude: 0, longitude: 0 } }] }] })
  const window = f.build()
  assert.equal(window.target.quality.diagnostics.timestampFallbackFraction, 1)
  assert.equal(window.target.quality.diagnostics.eventCount, 1)
  assert.equal(window.own.quality.positionCoverage, 0)
  assert.equal(window.own.quality.cadenceVariability, 0)
  assert.equal(window.own.quality.latestPositionAgeMs, null)
  assert.equal(window.own.quality.largestPositionGapMs, 240000)
  assert.ok(Object.values(window.own.quality.diagnostics).every(value => Number.isFinite(value)))
})

test('same-time conflict and revision diagnostics respect historical asOfTime', () => {
  const f = fixture()
  const stamp = new Date(NOW - 10000).toISOString()
  const sendFrom = (source, longitude) => f.manager.consume({ context: TARGET, updates: [{ timestamp: stamp, source, values: [{ path: 'navigation.position', value: { latitude: 0, longitude } }] }] })
  f.clock(NOW - 10000)
  sendFrom('a', 0)
  const before = f.build(NOW, NOW - 10000)
  f.clock(NOW)
  sendFrom('z', east(100))
  const replay = f.build(NOW, NOW - 10000)
  assert.deepEqual(replay.target.frames, before.target.frames)
  assert.deepEqual(replay.target.quality, before.target.quality)
  const live = f.build()
  assert.equal(live.target.frames.at(-2).position.value.longitude, east(100))
  assert.equal(live.target.quality.diagnostics.conflictCount, 1)
  assert.equal(live.target.quality.diagnostics.revisionCount, 1)
})

test('cadence variability and late-insertion fractions use documented denominators', () => {
  const f = fixture()
  f.clock(NOW - 30000)
  f.send(TARGET, NOW - 30000, { 'navigation.position': { latitude: 0, longitude: 0 } })
  f.clock(NOW - 10000)
  f.send(TARGET, NOW - 10000, { 'navigation.position': { latitude: 0, longitude: east(10) } })
  f.clock(NOW)
  f.send(TARGET, NOW - 20000, { 'navigation.position': { latitude: 0, longitude: east(5) } })
  const quality = f.build().target.quality
  assert.equal(quality.cadenceMedianMs, 10000)
  assert.equal(quality.cadenceMadMs, 0)
  assert.equal(quality.diagnostics.eventCount, 3)
  assert.equal(quality.diagnostics.lateInsertionCount, 1)
  assert.equal(quality.diagnostics.lateInsertionFraction, 1 / 3)
  assert.equal(quality.positionObservedFraction, 3 / FRAME_COUNT)
})
