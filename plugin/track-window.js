'use strict'

const { localOffsetMeters } = require('./risk')

const POLICY = 'track-window-v1'
const SCHEMA = 'ais-guard-track-window'
const VERSION = 1
const FRAME_COUNT = 25
const FRAME_STEP_MS = 10000
const MAX_INTERPOLATION_GAP_MS = 30000
const MAX_INTERPOLATION_DISTANCE_M = 3000
const MAX_CARRY_AGE_MS = 30000
const FIELDS = Object.freeze(['position', 'sog', 'cog', 'heading', 'rot'])

function availableEvents(canonical, field, referenceTime, asOfTime) {
  const events = canonical.eventLedger?.[field] || canonical.events?.[field] || []
  const predecessor = canonical.predecessorEvents?.[field]
  const all = predecessor ? [predecessor, ...events] : events
  const admissible = all.filter(event => event.eventTime <= referenceTime && event.eventTime <= asOfTime && event.receivedAt <= asOfTime)
    .sort((a, b) => a.eventTime - b.eventTime)
  const resolved = []
  for (const event of admissible) {
    const previous = resolved.at(-1)
    if (!previous || previous.eventTime !== event.eventTime) { resolved.push(event); continue }
    const oldRank = JSON.stringify([previous.provenance, previous.valid, previous.value])
    const newRank = JSON.stringify([event.provenance, event.valid, event.value])
    if (newRank > oldRank || (newRank === oldRank && event.receivedAt < previous.receivedAt)) resolved[resolved.length - 1] = event
  }
  return resolved
}

function neighbors(events, timestamp) {
  let lo = 0; let hi = events.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (events[mid].eventTime < timestamp) lo = mid + 1
    else hi = mid
  }
  const at = lo < events.length && events[lo].eventTime === timestamp ? events[lo] : null
  return { at, before: lo ? events[lo - 1] : null, after: at ? null : events[lo] || null }
}

function wrapLongitude(value) {
  return ((value + 180) % 360 + 360) % 360 - 180
}

function interpolatePosition(first, second, fraction) {
  const offset = localOffsetMeters(first, second)
  if (!offset || Math.hypot(offset.x, offset.y) > MAX_INTERPOLATION_DISTANCE_M) return null
  const lat = first.latitude * Math.PI / 180
  if (Math.abs(Math.cos(lat)) < 1e-8) return null
  const latitude = first.latitude + offset.y * fraction / 6371008.8 * 180 / Math.PI
  const longitude = wrapLongitude(first.longitude + offset.x * fraction / (6371008.8 * Math.cos(lat)) * 180 / Math.PI)
  return Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude } : null
}

function interpolateAngle(first, second, fraction) {
  const turn = ((second - first + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI
  return ((first + turn * fraction) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI)
}

function missing() { return { value: null, origin: 'missing', eventTime: null, receivedAt: null } }

function reconstruct(field, events, timestamp) {
  const { at, before, after } = neighbors(events, timestamp)
  if (at) return at.valid
    ? { value: at.value, origin: 'observed', eventTime: at.eventTime, receivedAt: at.receivedAt }
    : { ...missing(), stateTime: at.eventTime }
  if (before && before.valid && after && after.valid && after.eventTime - before.eventTime <= MAX_INTERPOLATION_GAP_MS) {
    const fraction = (timestamp - before.eventTime) / (after.eventTime - before.eventTime)
    const value = field === 'position' ? interpolatePosition(before.value, after.value, fraction)
      : field === 'cog' || field === 'heading' ? interpolateAngle(before.value, after.value, fraction)
        : before.value + (after.value - before.value) * fraction
    if (value !== null && (typeof value !== 'number' || Number.isFinite(value))) {
      return { value, origin: 'interpolated', eventTime: timestamp, receivedAt: Math.max(before.receivedAt, after.receivedAt) }
    }
  }
  if (field !== 'position' && before && before.valid && timestamp - before.eventTime <= MAX_CARRY_AGE_MS) {
    return { value: before.value, origin: 'carried', eventTime: before.eventTime, receivedAt: before.receivedAt }
  }
  return { ...missing(), stateTime: before && !before.valid ? before.eventTime : null }
}

function vesselFrames(state, timestamps, referenceTime, asOfTime) {
  const canonical = state.canonical
  const evidence = Object.fromEntries(FIELDS.map(field => [field, availableEvents(canonical, field, referenceTime, asOfTime)]))
  return timestamps.map(timestamp => ({
    timestamp,
    ...Object.fromEntries(FIELDS.map(field => [field, reconstruct(field, evidence[field], timestamp)]))
  }))
}

function median(values) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

function fraction(numerator, denominator) { return denominator ? numerator / denominator : 0 }

function qualityFor(state, frames, referenceTime, asOfTime) {
  const start = frames[0].timestamp
  const canonical = state.canonical
  const positionEvidence = availableEvents(canonical, 'position', referenceTime, asOfTime)
  const observations = [...new Set(positionEvidence.filter(event => event.valid && event.eventTime >= start).map(event => event.eventTime))]
  const latestPosition = positionEvidence.at(-1)
  const ages = observations.slice(1).map((time, index) => time - observations[index])
  const cadenceMedianMs = median(ages)
  const cadenceMadMs = cadenceMedianMs === null ? null : median(ages.map(age => Math.abs(age - cadenceMedianMs)))
  const boundaries = [start, ...observations, referenceTime]
  const largestPositionGapMs = Math.max(...boundaries.slice(1).map((time, index) => time - boundaries[index]))
  const observed = frames.filter(frame => frame.position.origin === 'observed').length
  const interpolated = frames.filter(frame => frame.position.origin === 'interpolated').length
  const admitted = FIELDS.flatMap(field => availableEvents(canonical, field, referenceTime, asOfTime).filter(event => event.eventTime >= start))
  const eventCount = admitted.length
  const fallbackCount = admitted.filter(event => event.timestampQuality === 'receive-fallback').length
  const lateInsertionCount = admitted.filter(event => event.lateArrival).length
  const revisionCount = (canonical.revisionEvents || []).filter(event => event.timestamp >= start && event.timestamp <= referenceTime && event.timestamp <= asOfTime && event.receivedAt <= asOfTime).length
  const conflictCount = (canonical.conflictEvents || []).filter(event => event.timestamp >= start && event.timestamp <= referenceTime && event.timestamp <= asOfTime && event.receivedAt <= asOfTime).length
  return {
    positionCoverage: fraction(observed + interpolated, frames.length),
    positionObservedFraction: fraction(observed, frames.length),
    positionInterpolatedFraction: fraction(interpolated, frames.length),
    latestPositionAgeMs: latestPosition?.valid ? referenceTime - latestPosition.eventTime : null,
    cadenceMedianMs, cadenceMadMs,
    cadenceVariability: cadenceMedianMs && cadenceMadMs !== null ? cadenceMadMs / cadenceMedianMs : 0,
    largestPositionGapMs,
    diagnostics: {
      eventCount, fallbackCount, lateInsertionCount, revisionCount, conflictCount,
      positionObservationCount: observations.length,
      timestampFallbackFraction: fraction(fallbackCount, eventCount),
      lateInsertionFraction: fraction(lateInsertionCount, eventCount),
      revisionsPerObservation: fraction(revisionCount, observations.length),
      conflictFraction: fraction(conflictCount, eventCount)
    }
  }
}

function buildTrackWindow({ own, target, referenceTime, asOfTime = referenceTime }) {
  if (!own || !target || !own.canonical || !target.canonical) throw new TypeError('canonical-own-and-target-required')
  if (!Number.isFinite(referenceTime) || !Number.isFinite(asOfTime)) throw new TypeError('finite-times-required')
  const frameTimestamps = Array.from({ length: FRAME_COUNT }, (_, index) => referenceTime - (FRAME_COUNT - 1 - index) * FRAME_STEP_MS)
  const entry = state => {
    const frames = vesselFrames(state, frameTimestamps, referenceTime, asOfTime)
    return {
      context: state.context, role: state.role, trackLifecycleId: state.trackLifecycleId,
      trackSequence: state.canonical.trackSequence, contextSequence: state.canonical.contextSequence,
      frames, quality: qualityFor(state, frames, referenceTime, asOfTime)
    }
  }
  return {
    schema: SCHEMA, version: VERSION, policy: POLICY,
    referenceTime, asOfTime, frameTimestamps,
    generation: { ownLifecycleId: own.trackLifecycleId, ownTrackSequence: own.canonical.trackSequence, ownContextSequence: own.canonical.contextSequence,
      targetLifecycleId: target.trackLifecycleId, targetTrackSequence: target.canonical.trackSequence, targetContextSequence: target.canonical.contextSequence },
    own: entry(own), target: entry(target)
  }
}

module.exports = { POLICY, SCHEMA, VERSION, FRAME_COUNT, FRAME_STEP_MS, MAX_INTERPOLATION_GAP_MS, MAX_INTERPOLATION_DISTANCE_M, buildTrackWindow }
