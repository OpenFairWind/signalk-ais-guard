'use strict'

const KEY_FIELDS = Object.freeze([
  'ownContext', 'ownLifecycleId', 'ownTrackSequence', 'ownContextSequence',
  'targetContext', 'targetLifecycleId', 'targetTrackSequence', 'targetContextSequence',
  'referenceTime', 'windowPolicy', 'featureSet', 'modelId', 'modelVersion'
])

function nonempty(value) { return typeof value === 'string' && value.length > 0 }
function generation(value) { return Number.isSafeInteger(value) && value >= 0 }

function makeInferenceKey({ own, target, referenceTime, windowPolicy = 'track-window-v1', featureSet = 'encounter-v1', modelId, modelVersion }) {
  if (!own || !target || !nonempty(own.context) || !nonempty(target.context) ||
      !nonempty(own.trackLifecycleId) || !nonempty(target.trackLifecycleId) ||
      !generation(own.canonical?.trackSequence) || !generation(own.canonical?.contextSequence) ||
      !generation(target.canonical?.trackSequence) || !generation(target.canonical?.contextSequence) ||
      !Number.isSafeInteger(referenceTime) || !nonempty(windowPolicy) || !nonempty(featureSet) ||
      !nonempty(modelId) || !nonempty(modelVersion)) throw new TypeError('invalid-inference-key-input')
  return Object.freeze({
    ownContext: own.context, ownLifecycleId: own.trackLifecycleId,
    ownTrackSequence: own.canonical.trackSequence, ownContextSequence: own.canonical.contextSequence,
    targetContext: target.context, targetLifecycleId: target.trackLifecycleId,
    targetTrackSequence: target.canonical.trackSequence, targetContextSequence: target.canonical.contextSequence,
    referenceTime, windowPolicy, featureSet, modelId, modelVersion
  })
}

function serializeInferenceKey(key) {
  if (!key || KEY_FIELDS.some(field => !Object.hasOwn(key, field)) ||
      ['ownContext', 'ownLifecycleId', 'targetContext', 'targetLifecycleId', 'windowPolicy', 'featureSet', 'modelId', 'modelVersion'].some(field => !nonempty(key[field])) ||
      ['ownTrackSequence', 'ownContextSequence', 'targetTrackSequence', 'targetContextSequence', 'referenceTime'].some(field => !generation(key[field]))) {
    throw new TypeError('invalid-inference-key')
  }
  return JSON.stringify(KEY_FIELDS.map(field => key[field]))
}

function equalInferenceKeys(left, right) { return serializeInferenceKey(left) === serializeInferenceKey(right) }

function diagnostics(value) {
  if (value === undefined) return undefined
  const encoded = JSON.stringify(value)
  if (typeof encoded !== 'string' || encoded.length > 4096) throw new TypeError('invalid-cache-diagnostics')
  const copied = JSON.parse(encoded)
  function freeze(item, depth = 0) {
    if (depth > 5 || item === null || typeof item !== 'object' || Array.isArray(item)) throw new TypeError('invalid-cache-diagnostics')
    for (const child of Object.values(item)) {
      if (child && typeof child === 'object') freeze(child, depth + 1)
      else if (!(typeof child === 'string' || typeof child === 'boolean' || (typeof child === 'number' && Number.isFinite(child)))) throw new TypeError('invalid-cache-diagnostics')
    }
    return Object.freeze(item)
  }
  return freeze(copied)
}

function resolvedValue(value) {
  if (!value || typeof value !== 'object') throw new TypeError('invalid-cache-value')
  if (value.status === 'abstain') {
    if (!nonempty(value.reason)) throw new TypeError('invalid-cache-abstention')
    const detail = diagnostics(value.diagnostics)
    return Object.freeze({ status: 'abstain', reason: value.reason, ...(detail ? { diagnostics: detail } : {}) })
  }
  if (value.status === 'prediction') {
    if (!Number.isFinite(value.cpaNm) || value.cpaNm < 0 || !Number.isFinite(value.tcpaMinutes) ||
        !Number.isFinite(value.confidence) || value.confidence < 0 || value.confidence > 1) throw new TypeError('invalid-cache-prediction')
    const detail = diagnostics(value.diagnostics)
    return Object.freeze({ status: 'prediction', cpaNm: value.cpaNm, tcpaMinutes: value.tcpaMinutes, confidence: value.confidence,
      ...(detail ? { diagnostics: detail } : {}) })
  }
  throw new TypeError('invalid-cache-status')
}

class PredictionCache {
  constructor(maxEntries = 1024) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new TypeError('invalid-cache-capacity')
    this.maxEntries = maxEntries
    this.entries = new Map()
    this.byTargetLifecycle = new Map()
  }

  get size() { return this.entries.size }

  get(key) { return this.entries.get(serializeInferenceKey(key))?.value ?? null }

  set(key, value) {
    const identity = serializeInferenceKey(key)
    const resolved = resolvedValue(value)
    const previous = this.entries.get(identity)
    if (previous) this._remove(identity, previous.targetLifecycleId)
    this.entries.set(identity, { value: resolved, targetLifecycleId: key.targetLifecycleId })
    if (!this.byTargetLifecycle.has(key.targetLifecycleId)) this.byTargetLifecycle.set(key.targetLifecycleId, new Set())
    this.byTargetLifecycle.get(key.targetLifecycleId).add(identity)
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      this._remove(oldest, this.entries.get(oldest).targetLifecycleId)
    }
    return resolved
  }

  _remove(identity, lifecycleId) {
    this.entries.delete(identity)
    const set = this.byTargetLifecycle.get(lifecycleId)
    if (set) {
      set.delete(identity)
      if (!set.size) this.byTargetLifecycle.delete(lifecycleId)
    }
  }

  deleteTargetLifecycle(lifecycleId) {
    const identities = this.byTargetLifecycle.get(lifecycleId)
    if (!identities) return 0
    const count = identities.size
    for (const identity of [...identities]) this._remove(identity, lifecycleId)
    return count
  }

  clear() { this.entries.clear(); this.byTargetLifecycle.clear() }
}

module.exports = { KEY_FIELDS, makeInferenceKey, serializeInferenceKey, equalInferenceKeys, PredictionCache }
