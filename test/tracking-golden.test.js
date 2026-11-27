'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const factory = require('../plugin')
const { createTrackManager } = require('../plugin/track-manager')

const EPOCH = 1800000000000
const RADIUS = 6371000
const SELF = 'vessels.self'
const TARGET = 'vessels.urn:mrn:imo:mmsi:123456789'

function position(east, north) {
  return { latitude: north / RADIUS * 180 / Math.PI, longitude: east / RADIUS * 180 / Math.PI }
}

function delta(context, time, values) {
  return { context, updates: [{ timestamp: new Date(time).toISOString(), values: Object.entries(values).map(([path, value]) => ({ path, value })) }] }
}

function harness(config = {}) {
  let callback
  const app = {
    debug() {}, error() {}, setPluginStatus() {}, setPluginError() {},
    notifications: { raise() { return 'notification' }, clear() {} },
    subscriptionmanager: { subscribe(_request, unsubs, _error, cb) { callback = cb; unsubs.push(() => {}) } }
  }
  const plugin = factory(app)
  plugin.start({ predictiveAiEnabled: true, ...config })
  return { plugin, emit: data => callback(data), stop: () => plugin.stop() }
}

function withClock(fn) {
  const original = Date.now
  let time = EPOCH
  Date.now = () => time
  try { return fn(next => { time = next }) } finally { Date.now = original }
}

function motion(positionMeters, speed, course) {
  return {
    'navigation.position': position(...positionMeters),
    'navigation.speedOverGround': speed,
    'navigation.courseOverGroundTrue': course
  }
}

function runScenario(ownAt, targetAt) {
  return withClock(clock => {
    const h = harness()
    try {
      for (let i = 0; i < 5; i++) {
        const seconds = (i - 4) * 10
        const t = EPOCH + seconds * 1000
        clock(t)
        h.emit(delta(SELF, t, ownAt(seconds)))
        h.emit(delta(TARGET, t, targetAt(seconds)))
      }
      const target = h.plugin._test.getTargets().get(TARGET)
      return {
        ownHistory: h.plugin._test.getOwn().history,
        targetHistory: target.history,
        assessment: h.plugin._test.assessTarget(target, EPOCH),
        snapshot: h.plugin._test.targetSnapshot(EPOCH).targets[0]
      }
    } finally { h.stop() }
  })
}

test('golden: metric crossing with known zero CPA and 100-second TCPA', () => withClock(clock => {
  const h = harness()
  try {
    for (let i = 0; i < 5; i++) {
      const t = EPOCH - (4 - i) * 10000
      clock(t)
      h.emit(delta(SELF, t, {
        'navigation.position': position(-500 + (i - 4) * 50, 0),
        'navigation.speedOverGround': 5,
        'navigation.courseOverGroundTrue': Math.PI / 2
      }))
      h.emit(delta(TARGET, t, {
        'navigation.position': position(0, 500 - (i - 4) * 50),
        'navigation.speedOverGround': 5,
        'navigation.courseOverGroundTrue': Math.PI
      }))
    }
    const own = h.plugin._test.getOwn()
    const target = h.plugin._test.getTargets().get(TARGET)
    assert.deepEqual(own.history.map(s => s.t), [EPOCH - 40000, EPOCH - 30000, EPOCH - 20000, EPOCH - 10000, EPOCH])
    assert.deepEqual(target.history.map(s => s.t), own.history.map(s => s.t))
    assert.equal(own.positionAt, EPOCH)
    assert.equal(target.motionAt, EPOCH)
    const assessment = h.plugin._test.assessTarget(target, EPOCH)
    assert.ok(assessment.metrics.cpaNm < 1e-8)
    assert.ok(Math.abs(assessment.metrics.tcpaMinutes - 100 / 60) < 1e-3)
    const snapshot = h.plugin._test.targetSnapshot(EPOCH)
    assert.equal(snapshot.targetCount, 1)
    assert.equal(snapshot.targets[0].cpaNm, 0)
    assert.equal(snapshot.targets[0].tcpaMinutes, 1.67)
    assert.deepEqual(snapshot.targets[0].predictorReports.map(r => r.predictor.id),
      ['constant-velocity', 'constant-turn-rate', 'adaptive-turn-acceleration'])
  } finally { h.stop() }
}))

test('golden: fragmented motion, metadata freshness, skew and history ordering', () => withClock(clock => {
  const h = harness()
  try {
    h.emit(delta(SELF, EPOCH, { 'navigation.position': position(0, 0) }))
    assert.equal(h.plugin._test.getOwn().history, undefined)
    h.emit(delta(SELF, EPOCH, { 'navigation.speedOverGround': 2 }))
    h.emit(delta(SELF, EPOCH, { 'navigation.courseOverGroundTrue': 0 }))
    assert.deepEqual(h.plugin._test.getOwn().history.map(s => s.t), [EPOCH])
    clock(EPOCH + 1000)
    h.emit(delta(SELF, EPOCH + 60000, { name: 'SELF' }))
    assert.equal(h.plugin._test.getOwn().navLastSeen, EPOCH)
    assert.equal(h.plugin._test.getOwn().lastSeen, EPOCH + 1000)
    h.emit(delta(SELF, EPOCH - 1000, { 'navigation.position': position(0, 1) }))
    assert.deepEqual(h.plugin._test.getOwn().history.map(s => s.t), [EPOCH])
    h.emit(delta(SELF, EPOCH + 60000, { 'navigation.position': position(0, 2) }))
    assert.deepEqual(h.plugin._test.getOwn().history.map(s => s.t), [EPOCH, EPOCH + 1000])
    assert.equal(h.plugin._test.getOwn().positionAt, EPOCH + 1000)
  } finally { h.stop() }
}))

test('golden: analytically generated starboard constant turn retains predictor distinction', () => {
  const omega = Math.PI / 180 / 10
  const speed = 5
  const turning = seconds => {
    const angle = Math.PI / 2 + omega * seconds
    const east = 600 + speed / omega * (Math.cos(Math.PI / 2) - Math.cos(angle))
    const north = speed / omega * (Math.sin(angle) - Math.sin(Math.PI / 2))
    return motion([east, north], speed, angle)
  }
  const result = runScenario(() => motion([0, 0], 0, 0), turning)
  assert.deepEqual(result.targetHistory.map(s => s.t), [EPOCH - 40000, EPOCH - 30000, EPOCH - 20000, EPOCH - 10000, EPOCH])
  assert.equal(result.targetHistory.at(-1).course, Math.PI / 2)
  assert.equal(result.targetHistory.at(-1).position.longitude, position(600, 0).longitude)
  assert.equal(result.snapshot.predictorReports.length, 3)
  assert.ok(result.assessment.predictorReports.some(r => r.predictor.id === 'constant-turn-rate' && r.status === 'ok'))
})

test('golden: analytically generated eastbound acceleration preserves sampled speed', () => {
  const acceleration = 0.1
  const moving = seconds => motion([500 + 4 * seconds + acceleration * seconds * seconds / 2, 0], 4 + acceleration * seconds, Math.PI / 2)
  const result = runScenario(() => motion([0, 0], 0, 0), moving)
  assert.deepEqual(result.targetHistory.map(s => s.speed), [0, 1, 2, 3, 4])
  assert.equal(result.targetHistory.at(-1).position.longitude, position(500, 0).longitude)
  assert.equal(result.snapshot.predictorReports.length, 3)
  assert.ok(result.assessment.predictorReports.some(r => r.predictor.id === 'adaptive-turn-acceleration' && r.status === 'ok'))
})

test('golden: parallel constant velocity has fixed CPA and zero relative speed', () => {
  const result = runScenario(
    seconds => motion([5 * seconds, 0], 5, Math.PI / 2),
    seconds => motion([5 * seconds, 500], 5, Math.PI / 2)
  )
  assert.deepEqual({ risk: result.snapshot.risk, source: result.snapshot.riskSource, votes: result.snapshot.predictionVotes },
    { risk: 'alarm', source: 'prediction-ensemble', votes: { alarm: 3, warn: 0, none: 0 } })
  assert.deepEqual(result.snapshot.predictorReports.map(r => ({ id: r.predictor.id, status: r.status, eligible: r.eligible, risk: r.risk, cpaNm: r.cpaNm, tcpaMinutes: r.tcpaMinutes, confidence: r.confidence })), [
    { id: 'constant-velocity', status: 'ok', eligible: true, risk: 'alarm', cpaNm: 0.27, tcpaMinutes: 17.08, confidence: 1 },
    { id: 'constant-turn-rate', status: 'ok', eligible: true, risk: 'alarm', cpaNm: 0.27, tcpaMinutes: 17.08, confidence: 1 },
    { id: 'adaptive-turn-acceleration', status: 'ok', eligible: true, risk: 'alarm', cpaNm: 0.27, tcpaMinutes: 17.08, confidence: 1 }
  ])
  assert.ok(Math.abs(result.assessment.metrics.cpaM - 500) < 0.001)
  assert.equal(result.assessment.metrics.tcpaSeconds, 0)
  assert.equal(result.snapshot.tcpaMinutes, 0)
  assert.equal(result.snapshot.cpaNm, 0.27)
})

test('golden: station-keeping appends duplicate-time legacy samples', () => withClock(clock => {
  const h = harness()
  try {
    h.emit(delta(SELF, EPOCH, {
      'navigation.state': 'anchored',
      'navigation.position': position(0, 0)
    }))
    h.emit(delta(SELF, EPOCH, { 'navigation.position': position(1, 0) }))
    const own = h.plugin._test.getOwn()
    assert.deepEqual(own.history.map(s => s.t), [EPOCH, EPOCH])
    assert.deepEqual(own.history.map(s => s.speed), [0, 0])
    clock(EPOCH + 1000)
    h.emit(delta(SELF, EPOCH + 1000, { name: 'UNCHANGED NAV' }))
    assert.equal(own.navLastSeen, EPOCH)
    assert.equal(own.lastSeen, EPOCH + 1000)
  } finally { h.stop() }
}))

test('TrackManager owns records and reset preserves its ownship view identity', () => {
  const manager = createTrackManager({
    getConfig: () => ({ predictionHistorySeconds: 180 }),
    now: () => EPOCH,
    isExplicitStationKeeping: () => false
  })
  const own = manager.getOwn()
  manager.consume(delta(SELF, EPOCH, motion([0, 0], 2, 0)))
  manager.consume(delta(TARGET, EPOCH, motion([100, 0], 3, Math.PI)))
  assert.equal(manager.getOwn(), own)
  assert.equal(own.history.length, 1)
  assert.equal(manager.getTarget(TARGET), manager.getTargets().get(TARGET))
  const ownState = manager.getVesselState(SELF)
  const targetState = manager.getVesselState(TARGET)
  assert.equal(ownState.legacy, own)
  assert.equal(targetState.legacy, manager.getTarget(TARGET))
  assert.equal(ownState.role, 'own')
  assert.equal(targetState.role, 'target')
  assert.notEqual(ownState.trackLifecycleId, targetState.trackLifecycleId)
  assert.notEqual(manager.getCanonicalOwn().history, own.history)
  assert.notEqual(manager.getCanonicalTarget(TARGET).history, targetState.legacy.history)
  assert.equal(manager.getCanonicalOwn().history.length, 1)
  assert.equal(manager.getCanonicalOwn().history[0].schema, 'ais-guard-track-sample')
  manager.reset()
  assert.equal(manager.getOwn(), own)
  assert.deepEqual(own, {})
  assert.equal(manager.getTargets().size, 0)
  assert.equal(manager.getVesselState(TARGET), undefined)
  assert.notEqual(manager.getVesselState(SELF).trackLifecycleId, ownState.trackLifecycleId)
})

test('plugin retains stale target lifecycle until separate expiry threshold', () => withClock(clock => {
  const h = harness({ targetStaleSeconds: 10, targetExpireSeconds: 20 })
  try {
    h.emit(delta(SELF, EPOCH, motion([0, 0], 0, 0)))
    h.emit(delta(TARGET, EPOCH, motion([100, 0], 2, Math.PI)))
    const manager = h.plugin._test.getTrackManager()
    const firstId = manager.getVesselState(TARGET).trackLifecycleId
    clock(EPOCH + 11000)
    h.plugin._test.evaluate()
    assert.equal(manager.getVesselState(TARGET).trackLifecycleId, firstId)
    assert.equal(h.plugin._test.targetSnapshot(EPOCH + 11000).targets[0].stale, true)
    assert.deepEqual(h.plugin._test.targetSnapshot(EPOCH + 11000).targets[0].predictorReports, [])
    clock(EPOCH + 12000)
    h.emit(delta(TARGET, EPOCH + 12000, motion([90, 0], 2, Math.PI)))
    assert.equal(manager.getVesselState(TARGET).trackLifecycleId, firstId)
    clock(EPOCH + 33000)
    h.plugin._test.evaluate()
    assert.equal(manager.getVesselState(TARGET), undefined)
    h.emit(delta(TARGET, EPOCH + 33000, motion([80, 0], 2, Math.PI)))
    assert.notEqual(manager.getVesselState(TARGET).trackLifecycleId, firstId)
  } finally { h.stop() }
}))
