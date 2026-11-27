'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createTrackManager } = require('../plugin/track-manager')

const NOW = 1800000000000
const SELF = 'vessels.self'
const TARGET = 'vessels.urn:mrn:imo:mmsi:123456789'

function setup() {
  let time = NOW
  const manager = createTrackManager({ getConfig: () => ({ predictionHistorySeconds: 180 }), now: () => time, isExplicitStationKeeping: () => false })
  const send = (context, timestamp, values, source = 'ais.test') => manager.consume({ context, updates: [{ timestamp, source, values: Object.entries(values).map(([path, value]) => ({ path, value })) }] })
  return { manager, send, clock: value => { time = value } }
}

test('canonical event time and receive fallback remain distinct from legacy clamping', () => {
  const { manager, send, clock } = setup()
  const old = new Date(NOW - 10000).toISOString()
  send(TARGET, old, { 'navigation.position': { latitude: 0, longitude: 1 }, 'navigation.speedOverGround': 0 })
  const canonical = manager.getCanonicalTarget(TARGET)
  assert.equal(canonical.fields.position.eventTime, NOW - 10000)
  assert.equal(canonical.fields.position.receivedAt, NOW)
  assert.equal(canonical.fields.position.timestampQuality, 'source')
  assert.equal(canonical.fields.position.provenance, 'ais.test')
  assert.equal(canonical.fields.sog.value, 0)
  clock(NOW + 1000)
  send(TARGET, undefined, { 'navigation.courseOverGroundTrue': 0 })
  assert.equal(canonical.fields.cog.eventTime, NOW + 1000)
  assert.equal(canonical.fields.cog.timestampQuality, 'receive-fallback')
  assert.equal(canonical.navLastSeen, NOW + 1000)
  assert.equal(canonical.lastPositionAt, NOW - 10000)
})

test('canonical reducer rejects gross future time and invalid numerics without losing last-good evidence', () => {
  const { manager, send } = setup()
  send(TARGET, new Date(NOW).toISOString(), { 'navigation.position': { latitude: 1, longitude: 2 }, 'navigation.speedOverGround': 3 })
  const canonical = manager.getCanonicalTarget(TARGET)
  send(TARGET, new Date(NOW + 60000).toISOString(), { 'navigation.position': { latitude: 9, longitude: 9 } })
  send(TARGET, new Date(NOW).toISOString(), { 'navigation.speedOverGround': NaN })
  assert.deepEqual(canonical.fields.position.value, { latitude: 1, longitude: 2 })
  assert.equal(canonical.fields.sog.value, 3)
  assert.equal(canonical.diagnostics.futureRejected, 1)
  assert.equal(canonical.diagnostics.invalidNumeric, 1)
  assert.equal(manager.getTarget(TARGET).positionAt, NOW)
})

test('explicit null invalidates; older events and metadata cannot overwrite current navigation state', () => {
  const { manager, send, clock } = setup()
  send(SELF, new Date(NOW - 1000).toISOString(), { 'navigation.position': { latitude: 0, longitude: 0 }, 'navigation.speedOverGround': 2 })
  clock(NOW + 1000)
  send(SELF, new Date(NOW).toISOString(), { 'navigation.speedOverGround': null })
  send(SELF, new Date(NOW - 500).toISOString(), { 'navigation.speedOverGround': 4 })
  const canonical = manager.getCanonicalOwn()
  assert.equal(canonical.fields.sog.valid, false)
  assert.equal(canonical.fields.sog.value, null)
  assert.equal(canonical.fields.sog.eventTime, NOW)
  const navLastSeen = canonical.navLastSeen
  send(SELF, undefined, { name: 'METADATA ONLY' })
  assert.equal(canonical.navLastSeen, navLastSeen)
  assert.equal(canonical.lastSeen, NOW + 1000)
})

test('same-time conflicting dynamic values resolve independently of arrival order', () => {
  const one = setup(); const two = setup()
  const stamp = new Date(NOW).toISOString()
  one.send(TARGET, stamp, { 'navigation.speedOverGround': 2 }, 'source-b')
  one.send(TARGET, stamp, { 'navigation.speedOverGround': 4 }, 'source-a')
  two.send(TARGET, stamp, { 'navigation.speedOverGround': 4 }, 'source-a')
  two.send(TARGET, stamp, { 'navigation.speedOverGround': 2 }, 'source-b')
  assert.deepEqual(one.manager.getCanonicalTarget(TARGET).fields.sog, two.manager.getCanonicalTarget(TARGET).fields.sog)
  assert.equal(one.manager.getCanonicalTarget(TARGET).diagnostics.sameTimeConflicts, 1)
})

test('Signal K $source provenance is retained without aliasing source objects', () => {
  const { manager } = setup()
  const source = { label: 'receiver-a', type: 'NMEA0183' }
  manager.consume({ context: TARGET, updates: [{ timestamp: new Date(NOW).toISOString(), $source: source, values: [{ path: 'navigation.speedOverGround', value: 0 }] }] })
  source.label = 'changed'
  assert.deepEqual(manager.getCanonicalTarget(TARGET).fields.sog.provenance, { label: 'receiver-a', type: 'NMEA0183' })
})

test('TrackSample v2 is position-triggered with observed, carried, and missing metadata', () => {
  const { manager, send, clock } = setup()
  send(SELF, new Date(NOW - 10000).toISOString(), { 'navigation.speedOverGround': 0 })
  assert.deepEqual(manager.getCanonicalOwn().history, [])
  clock(NOW + 1000)
  send(SELF, new Date(NOW).toISOString(), { 'navigation.position': { latitude: 0, longitude: 0 } })
  const first = manager.getCanonicalOwn().history[0]
  assert.equal(first.schema, 'ais-guard-track-sample')
  assert.equal(first.version, 2)
  assert.equal(first.role, 'own')
  assert.equal(first.sequence, 1)
  assert.equal(first.revision, 0)
  assert.equal(first.fieldMetadata.position.origin, 'observed')
  assert.equal(first.fieldMetadata.position.ageMs, 0)
  assert.equal(first.sog, 0)
  assert.equal(first.fieldMetadata.sog.origin, 'carried')
  assert.equal(first.fieldMetadata.sog.ageMs, 10000)
  assert.equal(first.cog, null)
  assert.equal(first.fieldMetadata.cog.origin, 'missing')
  assert.equal(first.fieldMetadata.cog.stateTime, null)
  assert.notEqual(first.position, manager.getOwn().position)
  send(SELF, new Date(NOW).toISOString(), { 'navigation.courseOverGroundTrue': 0 })
  const enriched = manager.getCanonicalOwn().history[0]
  assert.equal(enriched.sequence, 1)
  assert.equal(enriched.revision, 1)
  assert.equal(enriched.cog, 0)
  assert.equal(enriched.fieldMetadata.cog.origin, 'observed')
  clock(NOW + 2000)
  send(SELF, new Date(NOW + 2000).toISOString(), { 'navigation.position': { latitude: 0, longitude: 0 } })
  assert.equal(manager.getCanonicalOwn().history.length, 2)
  assert.equal(manager.getCanonicalOwn().history[1].sequence, 2)
  assert.equal(manager.getCanonicalOwn().history[1].revision, 0)
})

test('field invalidation blocks carry into later position samples', () => {
  const { manager, send, clock } = setup()
  send(TARGET, new Date(NOW - 2000).toISOString(), { 'navigation.speedOverGround': 3 })
  send(TARGET, new Date(NOW - 1000).toISOString(), { 'navigation.speedOverGround': null })
  clock(NOW + 1000)
  send(TARGET, new Date(NOW).toISOString(), { 'navigation.position': { latitude: 1, longitude: 2 } })
  const sample = manager.getCanonicalTarget(TARGET).history[0]
  assert.equal(sample.sog, null)
  assert.equal(sample.fieldMetadata.sog.origin, 'missing')
  assert.equal(sample.fieldMetadata.sog.stateTime, NOW - 1000)
  assert.equal(sample.fieldMetadata.sog.ageMs, null)
})

test('late field enrichment revises affected samples without renumbering positions', () => {
  const { manager, send, clock } = setup()
  send(TARGET, new Date(NOW - 2000).toISOString(), { 'navigation.position': { latitude: 0, longitude: 0 } })
  send(TARGET, new Date(NOW - 1000).toISOString(), { 'navigation.position': { latitude: 0, longitude: 0.001 } })
  const canonical = manager.getCanonicalTarget(TARGET)
  assert.deepEqual(canonical.history.map(s => s.sequence), [1, 2])
  clock(NOW + 1000)
  send(TARGET, new Date(NOW - 1500).toISOString(), { 'navigation.speedOverGround': 2 })
  assert.deepEqual(canonical.history.map(s => s.sequence), [1, 2])
  assert.deepEqual(canonical.history.map(s => s.revision), [0, 1])
  assert.equal(canonical.history[0].sog, null)
  assert.equal(canonical.history[1].sog, 2)
  send(TARGET, new Date(NOW - 1500).toISOString(), { 'navigation.position': { latitude: 0, longitude: 0.0005 } })
  assert.deepEqual(canonical.history.map(s => s.timestamp), [NOW - 2000, NOW - 1500, NOW - 1000])
  assert.deepEqual(canonical.history.map(s => s.sequence), [1, 3, 2])
  assert.equal(canonical.history[1].revision, 0)
  assert.deepEqual(canonical.lastChangeSet.created, [3])
})

test('reorder horizon rejects excessive lateness without mutating canonical samples', () => {
  const { manager, send, clock } = setup()
  send(TARGET, new Date(NOW - 40000).toISOString(), { 'navigation.position': { latitude: 0, longitude: 0 } })
  send(TARGET, new Date(NOW).toISOString(), { 'navigation.position': { latitude: 0, longitude: 1 } })
  const canonical = manager.getCanonicalTarget(TARGET)
  const before = canonical.history.map(s => ({ timestamp: s.timestamp, sequence: s.sequence, revision: s.revision }))
  const trackSequence = canonical.trackSequence
  clock(NOW + 1000)
  send(TARGET, new Date(NOW - 35000).toISOString(), { 'navigation.speedOverGround': 9 })
  assert.equal(canonical.diagnostics.tooLateRejected, 1)
  assert.equal(canonical.trackSequence, trackSequence)
  assert.deepEqual(canonical.history.map(s => ({ timestamp: s.timestamp, sequence: s.sequence, revision: s.revision })), before)
  assert.equal(canonical.fields.sog, undefined)
})

test('late-field revision stops at the next event of that field', () => {
  const { manager, send, clock } = setup()
  const at = offset => new Date(NOW + offset).toISOString()
  send(TARGET, at(-3000), { 'navigation.position': { latitude: 0, longitude: 0 } })
  send(TARGET, at(-2000), { 'navigation.position': { latitude: 0, longitude: 0.001 } })
  send(TARGET, at(-1000), { 'navigation.speedOverGround': 3 })
  send(TARGET, at(0), { 'navigation.position': { latitude: 0, longitude: 0.002 } })
  const canonical = manager.getCanonicalTarget(TARGET)
  const revisions = canonical.history.map(s => s.revision)
  clock(NOW + 1000)
  send(TARGET, at(-2500), { 'navigation.speedOverGround': 2 })
  assert.deepEqual(canonical.history.map(s => s.revision), [revisions[0], revisions[1] + 1, revisions[2]])
  assert.deepEqual(canonical.lastChangeSet.revised, [canonical.history[1].sequence])
})

test('context generation is separate from canonical temporal generation', () => {
  const { manager, send } = setup()
  send(TARGET, new Date(NOW).toISOString(), { name: 'A' })
  const canonical = manager.getCanonicalTarget(TARGET)
  assert.equal(canonical.contextSequence, 1)
  assert.equal(canonical.trackSequence, 0)
  send(TARGET, new Date(NOW).toISOString(), { 'navigation.speedOverGround': 0 })
  assert.equal(canonical.contextSequence, 1)
  assert.equal(canonical.trackSequence, 1)
})

test('retention keeps old sample evidence and rejects unreconstructable late positions', () => {
  const { manager, send, clock } = setup()
  clock(NOW)
  send(TARGET, new Date(NOW - 30000).toISOString(), { 'navigation.position': { latitude: 0, longitude: 0 } })
  for (let i = 0; i <= 300; i++) {
    send(TARGET, new Date(NOW - 30000 + i * 100).toISOString(), { 'navigation.speedOverGround': i })
  }
  const canonical = manager.getCanonicalTarget(TARGET)
  assert.equal(canonical.events.sog.length, 300)
  assert.equal(canonical.prunedThrough.sog, NOW - 30000)
  assert.equal(canonical.predecessorEvents.sog.eventTime, NOW - 30000)
  assert.equal(canonical.predecessorEvents.sog.value, 0)
  assert.equal(canonical.history[0].sog, 0)
  send(TARGET, new Date(NOW - 30000).toISOString(), { 'navigation.courseOverGroundTrue': 0 })
  assert.equal(canonical.history[0].sog, 0)
  assert.equal(canonical.history[0].cog, 0)
  const before = canonical.history.length
  send(TARGET, new Date(NOW - 30000).toISOString(), { 'navigation.position': { latitude: 0, longitude: 1 } })
  assert.equal(canonical.history.length, before)
  assert.ok(canonical.diagnostics.retentionRejected >= 1)
})

test('target expiry uses dynamic inactivity, not metadata chatter, and allocates a new lifecycle', () => {
  let time = NOW
  const manager = createTrackManager({ getConfig: () => ({ predictionHistorySeconds: 180, targetExpireSeconds: 10 }), now: () => time, isExplicitStationKeeping: () => false })
  const send = (context, values) => manager.consume({ context, updates: [{ values: Object.entries(values).map(([path, value]) => ({ path, value })) }] })
  send(TARGET, { 'navigation.position': { latitude: 0, longitude: 0 } })
  const firstId = manager.getVesselState(TARGET).trackLifecycleId
  time = NOW + 9000
  assert.deepEqual(manager.expireTargets(time), [])
  send(TARGET, { name: 'METADATA CHATTER' })
  time = NOW + 10000
  assert.deepEqual(manager.expireTargets(time), [{ context: TARGET, trackLifecycleId: firstId, endedAt: time, reason: 'expired' }])
  assert.equal(manager.getTarget(TARGET), undefined)
  assert.ok(manager.getVesselState(SELF))
  send(TARGET, { 'navigation.position': { latitude: 1, longitude: 1 } })
  assert.notEqual(manager.getVesselState(TARGET).trackLifecycleId, firstId)
})

test('dynamic non-position evidence extends lifecycle without advancing position freshness', () => {
  let time = NOW
  const manager = createTrackManager({ getConfig: () => ({ predictionHistorySeconds: 180, targetExpireSeconds: 10 }), now: () => time, isExplicitStationKeeping: () => false })
  const send = values => manager.consume({ context: TARGET, updates: [{ values: Object.entries(values).map(([path, value]) => ({ path, value })) }] })
  send({ 'navigation.position': { latitude: 0, longitude: 0 } })
  const firstId = manager.getVesselState(TARGET).trackLifecycleId
  time = NOW + 9000
  send({ 'navigation.speedOverGround': 0 })
  assert.equal(manager.getCanonicalTarget(TARGET).lastPositionAt, NOW)
  time = NOW + 10000
  assert.deepEqual(manager.expireTargets(time), [])
  assert.equal(manager.getVesselState(TARGET).trackLifecycleId, firstId)
  time = NOW + 19000
  assert.equal(manager.expireTargets(time).length, 1)
})

test('metadata-only target eventually expires despite repeated identity updates', () => {
  let time = NOW
  const manager = createTrackManager({ getConfig: () => ({ predictionHistorySeconds: 180, targetExpireSeconds: 10 }), now: () => time, isExplicitStationKeeping: () => false })
  const metadata = value => manager.consume({ context: TARGET, updates: [{ values: [{ path: 'name', value }] }] })
  metadata('A')
  const firstId = manager.getVesselState(TARGET).trackLifecycleId
  time = NOW + 9000
  metadata('B')
  time = NOW + 10000
  assert.deepEqual(manager.expireTargets(time).map(item => item.trackLifecycleId), [firstId])
})

test('target-ended listeners all observe expiry and a failing listener does not block others', () => {
  let time = NOW
  const manager = createTrackManager({ getConfig: () => ({ predictionHistorySeconds: 180, targetExpireSeconds: 10 }), now: () => time, isExplicitStationKeeping: () => false })
  const seen = []
  manager.onTargetEnded(() => { throw new Error('consumer failure') })
  const unsubscribe = manager.onTargetEnded(event => seen.push(event.context))
  manager.consume({ context: TARGET, updates: [{ values: [{ path: 'navigation.position', value: { latitude: 0, longitude: 0 } }] }] })
  time = NOW + 10000
  assert.equal(manager.expireTargets(time).length, 1)
  assert.deepEqual(seen, [TARGET])
  unsubscribe()
  manager.consume({ context: TARGET, updates: [{ values: [{ path: 'navigation.position', value: { latitude: 0, longitude: 0 } }] }] })
  time = NOW + 20000
  assert.equal(manager.expireTargets(time).length, 1)
  assert.deepEqual(seen, [TARGET])
  assert.throws(() => manager.onTargetEnded(null), /target-ended-listener-required/)
})
