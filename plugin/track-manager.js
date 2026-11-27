'use strict'

const { createCanonicalState, consumeCanonical } = require('./canonical-reducer')

function createTrackManager({ getConfig, now, isExplicitStationKeeping }) {
  const own = {}
  const targets = new Map()
  const states = new Map()
  const endedListeners = new Set()
  let nextLifecycle = 0

  function allocateState(context, role, legacy) {
    return {
      context, role,
      trackLifecycleId: `track-${++nextLifecycle}`,
      createdAt: now(),
      canonical: createCanonicalState(),
      legacy
    }
  }

  let ownState = allocateState('vessels.self', 'own', own)
  states.set('vessels.self', ownState)

  function appendHistory(record, timestamp) {
    if (!record.position || !Number.isFinite(record.speed) || !Number.isFinite(record.course)) return
    if (!Array.isArray(record.history)) record.history = []
    const t = Number.isFinite(timestamp) ? timestamp : now()
    const last = record.history.at(-1)
    if (last && t <= last.t) return
    record.history.push({ t, position: { latitude: record.position.latitude, longitude: record.position.longitude }, speed: record.speed, course: record.course })
    const cutoff = t - Math.max(getConfig().predictionHistorySeconds * 1000 * 2, 600000)
    record.history = record.history.filter(sample => sample.t >= cutoff).slice(-240)
  }

  function consume(delta) {
    const context = typeof delta.context === 'string' ? delta.context : ''
    if (!context.startsWith('vessels.')) return
    const isSelf = context === 'vessels.self'
    const record = isSelf ? own : (targets.get(context) || { context })
    let touched = false
    let navigationTouched = false
    let newestTimestamp = 0
    for (const update of delta.updates || []) {
      const receivedAt = now()
      const parsedTimestamp = Date.parse(update.timestamp || delta.timestamp || '')
      const timestamp = Number.isFinite(parsedTimestamp) ? Math.min(parsedTimestamp, receivedAt) : receivedAt
      newestTimestamp = Math.max(newestTimestamp, timestamp)
      for (const pv of update.values || []) {
        if (pv.path === 'navigation.position') { record.position = pv.value; record.positionAt = timestamp; touched = true; navigationTouched = true }
        else if (pv.path === 'navigation.speedOverGround') { record.speed = pv.value; record.motionAt = timestamp; touched = true; navigationTouched = true }
        else if (pv.path === 'navigation.courseOverGroundTrue') { record.course = pv.value; record.motionAt = timestamp; touched = true; navigationTouched = true }
        else if (isSelf && pv.path === 'navigation.anchor.state') { record.anchorState = pv.value; record.anchorStateAt = timestamp; touched = true }
        else if (isSelf && pv.path === 'navigation.anchor.position') { record.anchorPosition = pv.value; record.anchorStateAt = timestamp; touched = true }
        else if (isSelf && pv.path === 'navigation.anchor.currentRadius') { record.anchorCurrentRadius = pv.value; touched = true }
        else if (isSelf && pv.path === 'navigation.anchor.maxRadius') { record.anchorMaxRadius = pv.value; touched = true }
        else if (isSelf && pv.path === 'navigation.state') { record.navigationState = pv.value; record.navigationStateAt = timestamp; touched = true }
        else if (isSelf && pv.path === 'notifications.navigation.anchor') { record.anchorNotification = pv.value; touched = true }
        else if (pv.path === 'name') { record.name = pv.value; touched = true }
        else if (pv.path === 'mmsi') { record.mmsi = pv.value; touched = true }
        else if (pv.path === '' && pv.value && typeof pv.value === 'object') {
          if (pv.value.name) record.name = pv.value.name
          if (pv.value.mmsi) record.mmsi = pv.value.mmsi
          touched = true
        }
      }
    }
    if (touched) {
      record.lastSeen = now()
      if (navigationTouched) {
        record.navLastSeen = Math.min(record.lastSeen, newestTimestamp || record.lastSeen)
        if (isSelf && isExplicitStationKeeping(record) && record.position) {
          record.history = Array.isArray(record.history) ? record.history : []
          record.history.push({ t: record.navLastSeen, position: { ...record.position }, speed: 0, course: 0 })
          const cutoff = record.navLastSeen - getConfig().predictionHistorySeconds * 1000
          record.history = record.history.filter(sample => sample.t >= cutoff).slice(-240)
        } else appendHistory(record, record.navLastSeen)
      }
      if (!isSelf) {
        targets.set(context, record)
        if (!states.has(context)) states.set(context, allocateState(context, 'target', record))
      }
      const canonical = states.get(context).canonical
      canonical.lastSeen = record.lastSeen
      consumeCanonical(canonical, delta, record.lastSeen, isSelf ? 'own' : 'target')
    }
  }

  function reset() {
    for (const key of Object.keys(own)) delete own[key]
    targets.clear()
    states.clear()
    ownState = allocateState('vessels.self', 'own', own)
    states.set('vessels.self', ownState)
  }

  function expireTargets(at = now()) {
    const thresholdMs = getConfig().targetExpireSeconds * 1000
    if (!Number.isFinite(thresholdMs) || thresholdMs <= 0) return []
    const ended = []
    for (const [context, state] of states) {
      if (state.role !== 'target') continue
      const activity = state.canonical.lastDynamicReceivedAt ?? state.createdAt
      if (at - activity < thresholdMs) continue
      ended.push({ context, trackLifecycleId: state.trackLifecycleId, endedAt: at, reason: 'expired' })
      states.delete(context)
      targets.delete(context)
    }
    // Expiry is destructive, so every consumer (notification manager, ML
    // coordinator, ...) must observe it regardless of which one triggered it.
    for (const event of ended) {
      for (const listener of endedListeners) {
        try { listener(event) } catch (_) { /* A failing consumer must not block others. */ }
      }
    }
    return ended
  }

  function onTargetEnded(listener) {
    if (typeof listener !== 'function') throw new TypeError('target-ended-listener-required')
    endedListeners.add(listener)
    return () => endedListeners.delete(listener)
  }

  return {
    consume, getOwn: () => own, getTarget: context => targets.get(context), getTargets: () => targets,
    getCanonicalOwn: () => ownState.canonical,
    getCanonicalTarget: context => states.get(context)?.canonical,
    getVesselState: context => states.get(context),
    reset, expireTargets, onTargetEnded, appendHistory
  }
}

module.exports = { createTrackManager }
