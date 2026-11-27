'use strict'

const PATHS = Object.freeze({
  'navigation.position': 'position',
  'navigation.speedOverGround': 'sog',
  'navigation.courseOverGroundTrue': 'cog',
  'navigation.headingTrue': 'heading',
  'navigation.rateOfTurn': 'rot'
})
const FUTURE_TOLERANCE_MS = 30000
const REORDER_HORIZON_MS = 30000
const MAX_FIELD_EVENTS = 300
const MAX_SAMPLES = 240
const DYNAMIC_FIELDS = Object.freeze(['position', 'sog', 'cog', 'heading', 'rot'])

function validPosition(value) {
  return value && typeof value === 'object' && Number.isFinite(value.latitude) && Number.isFinite(value.longitude) &&
    value.latitude >= -90 && value.latitude <= 90 && value.longitude >= -180 && value.longitude <= 180
}

function validValue(field, value) {
  if (field === 'position') return validPosition(value)
  return typeof value === 'number' && Number.isFinite(value) && (field !== 'sog' || value >= 0)
}

function timestampFor(update, delta, receivedAt) {
  const raw = update.timestamp ?? delta.timestamp
  if (raw == null || raw === '') return { eventTime: receivedAt, timestampQuality: 'receive-fallback' }
  const parsed = Date.parse(raw)
  if (!Number.isFinite(parsed)) return { eventTime: receivedAt, timestampQuality: 'receive-fallback' }
  if (parsed > receivedAt + FUTURE_TOLERANCE_MS) return { rejected: 'future-timestamp' }
  return { eventTime: parsed, timestampQuality: 'source' }
}

function provenanceFor(update, delta) {
  const source = update.$source ?? update.source ?? delta.$source ?? delta.source ?? null
  if (source == null) return null
  if (typeof source === 'string') return source
  if (typeof source === 'object') {
    try { return JSON.parse(JSON.stringify(source)) } catch (_) { return null }
  }
  return String(source)
}

function stableRank(event) {
  return JSON.stringify([event.provenance, event.valid, event.value])
}

function createCanonicalState() {
  return {
    fields: {}, history: [], events: Object.fromEntries(DYNAMIC_FIELDS.map(field => [field, []])),
    eventLedger: Object.fromEntries(DYNAMIC_FIELDS.map(field => [field, []])),
    prunedThrough: Object.fromEntries(DYNAMIC_FIELDS.map(field => [field, null])),
    predecessorEvents: Object.fromEntries(DYNAMIC_FIELDS.map(field => [field, null])),
    nextSampleSequence: 1, trackSequence: 0, contextSequence: 0,
    revisionEvents: [], conflictEvents: [],
    lastChangeSet: { created: [], revised: [], removed: [] },
    lastSeen: null, lastDynamicReceivedAt: null,
    navLastSeen: null, lastPositionAt: null,
    diagnostics: { futureRejected: 0, invalidNumeric: 0, sameTimeConflicts: 0, tooLateRejected: 0, retentionRejected: 0 }
  }
}

function latestAt(state, field, timestamp) {
  const events = state.events[field]
  let lo = 0; let hi = events.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (events[mid].eventTime <= timestamp) lo = mid + 1
    else hi = mid
  }
  const retained = lo ? events[lo - 1] : null
  const predecessor = state.predecessorEvents[field]
  if (!predecessor || predecessor.eventTime > timestamp) return retained
  return !retained || predecessor.eventTime > retained.eventTime ? predecessor : retained
}

function preserveEarliestPredecessors(state) {
  const earliest = state.history[0]
  if (!earliest) return
  for (const field of DYNAMIC_FIELDS) {
    const metadata = earliest.fieldMetadata[field]
    if (metadata.stateTime === null) continue
    const fieldEvents = state.events[field]
    if (fieldEvents.some(event => event.eventTime === metadata.stateTime)) continue
    state.predecessorEvents[field] = {
      field, value: earliest[field], valid: metadata.origin !== 'missing',
      eventTime: metadata.stateTime, receivedAt: metadata.receivedAt,
      timestampQuality: metadata.timestampQuality, provenance: metadata.provenance
    }
  }
}

function sampleField(event, timestamp) {
  if (!event) return { value: null, metadata: { origin: 'missing', stateTime: null, eventTime: null, receivedAt: null, timestampQuality: null, provenance: null, ageMs: null } }
  const origin = event.valid ? (event.eventTime === timestamp ? 'observed' : 'carried') : 'missing'
  return {
    value: event.valid ? event.value : null,
    metadata: {
      origin, stateTime: event.eventTime, eventTime: event.eventTime,
      receivedAt: event.receivedAt, timestampQuality: event.timestampQuality,
      provenance: event.provenance, ageMs: event.valid ? timestamp - event.eventTime : null
    }
  }
}

function rebuildSamples(state, role, changedSince, receivedAt) {
  const previous = new Map(state.history.map(sample => [sample.timestamp, sample]))
  const positionEvents = state.events.position.filter(event => event.valid).slice(-MAX_SAMPLES)
  const changeSet = { created: [], revised: [], removed: [] }
  state.history = positionEvents.map(positionEvent => {
    const timestamp = positionEvent.eventTime
    const old = previous.get(timestamp)
    if (old && timestamp < changedSince) return old
    const fields = Object.fromEntries(DYNAMIC_FIELDS.map(field => {
      const evidence = latestAt(state, field, timestamp)
      if (!evidence && old && state.prunedThrough[field] !== null && timestamp <= state.prunedThrough[field]) {
        return [field, { value: old[field], metadata: old.fieldMetadata[field] }]
      }
      return [field, sampleField(evidence, timestamp)]
    }))
    const sample = {
      schema: 'ais-guard-track-sample', version: 2,
      timestamp, role,
      position: fields.position.value, sog: fields.sog.value, cog: fields.cog.value,
      heading: fields.heading.value, rot: fields.rot.value,
      fieldMetadata: Object.fromEntries(DYNAMIC_FIELDS.map(field => [field, fields[field].metadata])),
      sampleMetadata: { positionTriggered: true }
    }
    if (!old) {
      const created = { ...sample, sequence: state.nextSampleSequence++, revision: 0 }
      changeSet.created.push(created.sequence)
      return created
    }
    const { sequence, revision, ...oldContent } = old
    const revised = JSON.stringify(oldContent) !== JSON.stringify(sample)
    if (revised) {
      changeSet.revised.push(sequence)
      state.revisionEvents.push({ sequence, timestamp, receivedAt })
    }
    return { ...sample, sequence, revision: revised ? revision + 1 : revision }
  })
  const retained = new Set(state.history.map(sample => sample.sequence))
  changeSet.removed = Array.from(previous.values()).filter(sample => !retained.has(sample.sequence)).map(sample => sample.sequence)
  state.lastChangeSet = changeSet
  state.revisionEvents = state.revisionEvents.slice(-1000)
  preserveEarliestPredecessors(state)
}

function consumeCanonical(state, delta, receivedAt, role = 'target') {
  const events = []
  let contextTouched = false
  for (const update of delta.updates || []) {
    const timestamp = timestampFor(update, delta, receivedAt)
    const provenance = provenanceFor(update, delta)
    for (const pv of update.values || []) {
      const field = PATHS[pv.path]
      if (!field) {
        if (['name', 'mmsi', 'navigation.state', 'navigation.anchor.state', 'navigation.anchor.position'].includes(pv.path)) contextTouched = true
        continue
      }
      if (timestamp.rejected) { state.diagnostics.futureRejected++; continue }
      if (pv.value !== null && !validValue(field, pv.value)) { state.diagnostics.invalidNumeric++; continue }
      events.push({
        field, value: field === 'position' && pv.value !== null ? { latitude: pv.value.latitude, longitude: pv.value.longitude } : pv.value,
        valid: pv.value !== null,
        eventTime: timestamp.eventTime,
        receivedAt, timestampQuality: timestamp.timestampQuality, provenance
      })
    }
  }
  events.sort((a, b) => a.eventTime - b.eventTime || a.field.localeCompare(b.field) || stableRank(a).localeCompare(stableRank(b)))
  let changed = false
  let changedSince = Infinity
  if (contextTouched) state.contextSequence++
  for (const event of events) {
    if (state.navLastSeen !== null && event.eventTime < state.navLastSeen - REORDER_HORIZON_MS) {
      state.diagnostics.tooLateRejected++
      continue
    }
    if (state.prunedThrough[event.field] !== null && event.eventTime <= state.prunedThrough[event.field]) {
      state.diagnostics.retentionRejected++
      continue
    }
    if (event.field === 'position' && (
      (state.history.length >= MAX_SAMPLES && event.eventTime < state.history[0].timestamp) ||
      DYNAMIC_FIELDS.some(field => state.prunedThrough[field] !== null && event.eventTime <= state.prunedThrough[field])
    )) {
      state.diagnostics.retentionRejected++
      continue
    }
    const fieldEvents = state.events[event.field]
    if (fieldEvents.length >= MAX_FIELD_EVENTS && event.eventTime < fieldEvents[0].eventTime) {
      state.diagnostics.retentionRejected++
      continue
    }
    event.lateArrival = state.navLastSeen !== null && event.eventTime < state.navLastSeen
    const ledger = state.eventLedger[event.field]
    ledger.push(event)
    if (ledger.length > 600) ledger.shift()
    const sameIndex = fieldEvents.findIndex(item => item.eventTime === event.eventTime)
    if (sameIndex >= 0) {
      state.diagnostics.sameTimeConflicts++
      state.conflictEvents.push({ timestamp: event.eventTime, receivedAt: event.receivedAt })
      state.conflictEvents = state.conflictEvents.slice(-1000)
      if (stableRank(fieldEvents[sameIndex]) >= stableRank(event)) continue
      fieldEvents.splice(sameIndex, 1)
    }
    let index = fieldEvents.findIndex(item => item.eventTime > event.eventTime)
    if (index < 0) index = fieldEvents.length
    fieldEvents.splice(index, 0, event)
    if (fieldEvents.length > MAX_FIELD_EVENTS) {
      const removed = fieldEvents.shift()
      state.prunedThrough[event.field] = removed.eventTime
      const earliest = state.history[0]?.timestamp
      if (earliest !== undefined && removed.eventTime <= earliest) state.predecessorEvents[event.field] = removed
    }
    state.lastDynamicReceivedAt = Math.max(state.lastDynamicReceivedAt ?? -Infinity, event.receivedAt)
    state.fields[event.field] = fieldEvents.at(-1)
    state.navLastSeen = Math.max(state.navLastSeen ?? -Infinity, event.eventTime)
    state.lastPositionAt = state.events.position.filter(item => item.valid).at(-1)?.eventTime ?? null
    state.trackSequence++
    changed = true
    changedSince = Math.min(changedSince, event.eventTime)
  }
  if (changed) rebuildSamples(state, role, changedSince, receivedAt)
  else state.lastChangeSet = { created: [], revised: [], removed: [] }
  return events.length
}

module.exports = { PATHS, FUTURE_TOLERANCE_MS, REORDER_HORIZON_MS, createCanonicalState, consumeCanonical }
