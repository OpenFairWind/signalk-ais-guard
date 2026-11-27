'use strict'

const { loadModelPackage } = require('./model-manifest')
const { buildTrackWindow } = require('./track-window')
const { encodeEncounter } = require('./feature-encoder')
const { makeInferenceKey, equalInferenceKeys, PredictionCache } = require('./ml-cache')
const { resolveMlTrajectory } = require('./ml-confidence')

const DEFAULT_BUCKET_MS = 10000
const DEFAULT_TIMEOUT_MS = 5000
const DEFAULT_STALE_MS = 90000

class MlInferenceCoordinator {
  constructor({ trackManager, backend, scheduler, cache = new PredictionCache(), resolveRaw = resolveMlTrajectory,
    buildWindow = buildTrackWindow, encode = encodeEncounter,
    bucketMs = DEFAULT_BUCKET_MS, timeoutMs = DEFAULT_TIMEOUT_MS, staleMs = DEFAULT_STALE_MS } = {}) {
    if (!trackManager || !backend || !scheduler || typeof scheduler.now !== 'function' ||
        typeof scheduler.setTimeout !== 'function' || typeof scheduler.clearTimeout !== 'function' ||
        typeof resolveRaw !== 'function' || typeof buildWindow !== 'function' || typeof encode !== 'function') throw new TypeError('invalid-coordinator-dependencies')
    if (![bucketMs, timeoutMs, staleMs].every(value => Number.isSafeInteger(value) && value > 0)) throw new TypeError('invalid-coordinator-timing')
    Object.assign(this, { trackManager, backend, scheduler, cache, resolveRaw, buildWindow, encode, bucketMs, timeoutMs, staleMs })
    this.health = 'UNAVAILABLE'
    this.descriptor = null
    this.generation = 0
    this.referenceTime = null
    this.lastTick = null
    this.desired = new Map()
    this.inFlight = new Map()
    this.flushTimer = null
    this.batchTimers = new Set()
    this.closed = true
    this.unsubscribeEnded = null
  }

  _evictLifecycle(ended) {
    this.desired.delete(ended.context)
    this.inFlight.delete(ended.trackLifecycleId)
    this.cache.deleteTargetLifecycle(ended.trackLifecycleId)
  }

  async start(packageDirectory) {
    if (!this.closed) await this.shutdown()
    const descriptor = loadModelPackage(packageDirectory)
    this.generation++
    this.closed = false
    this.descriptor = descriptor
    this.health = 'STARTING'
    // Observe expiries triggered by any track-manager consumer, not only our own tick.
    if (typeof this.trackManager.onTargetEnded === 'function') this.unsubscribeEnded = this.trackManager.onTargetEnded(ended => this._evictLifecycle(ended))
    try {
      await this.backend.start(descriptor)
      const status = this.backend.status()
      if (status.health !== 'READY' || status.modelId !== descriptor.modelId || status.modelVersion !== descriptor.modelVersion) throw new Error('backend-model-handshake-failed')
      this.health = 'READY'
      this.tick(this.scheduler.now())
    } catch (error) {
      this.health = 'DEGRADED'
      throw error
    }
  }

  status() {
    return { health: this.health, generation: this.generation, referenceTime: this.referenceTime,
      desiredCount: this.desired.size, inFlightCount: this.inFlight.size, cacheSize: this.cache.size }
  }

  lookup(context, now = this.scheduler.now()) {
    if (this.closed || this.health !== 'READY' || this.backend.status().health !== 'READY' ||
        !Number.isSafeInteger(now) || this.lastTick === null || now < this.lastTick ||
        Math.floor(now / this.bucketMs) * this.bucketMs !== this.referenceTime) return null
    const key = this._keyFor(context, now)
    return key ? this.cache.get(key) : null
  }

  _eligible(state, now) {
    const canonical = state?.canonical
    const position = canonical?.fields?.position
    const at = canonical?.lastPositionAt
    return !!position?.valid && Number.isFinite(at) && at <= now && now - at <= this.staleMs
  }

  _keyFor(context, now) {
    if (!this.descriptor || this.referenceTime === null) return null
    const own = this.trackManager.getVesselState('vessels.self')
    const target = this.trackManager.getVesselState(context)
    if (!this._eligible(own, now) || !this._eligible(target, now)) return null
    return makeInferenceKey({ own, target, referenceTime: this.referenceTime,
      modelId: this.descriptor.modelId, modelVersion: this.descriptor.modelVersion })
  }

  tick(now = this.scheduler.now()) {
    if (this.closed || !this.descriptor) return
    if (!Number.isSafeInteger(now)) throw new TypeError('invalid-coordinator-clock')
    if (this.lastTick !== null && now < this.lastTick) {
      this.generation++
      this.cache.clear()
      this.desired.clear()
      this.inFlight.clear()
      if (this.flushTimer !== null) this.scheduler.clearTimeout(this.flushTimer)
      this.flushTimer = null
      for (const timer of this.batchTimers) this.scheduler.clearTimeout(timer)
      this.batchTimers.clear()
    }
    this.lastTick = now
    this.referenceTime = Math.floor(now / this.bucketMs) * this.bucketMs
    for (const ended of this.trackManager.expireTargets(now)) this._evictLifecycle(ended)
    const seen = new Set()
    for (const [context] of this.trackManager.getTargets()) {
      seen.add(context)
      const key = this._keyFor(context, now)
      if (key) this.desired.set(context, key)
      else this.desired.delete(context)
    }
    for (const context of this.desired.keys()) if (!seen.has(context)) this.desired.delete(context)
    if (this.backend.status().health === 'READY') {
      this.health = 'READY'
      this._scheduleFlush()
    } else this.health = 'DEGRADED'
  }

  _scheduleFlush() {
    if (this.closed || this.flushTimer !== null) return
    this.flushTimer = this.scheduler.setTimeout(() => {
      this.flushTimer = null
      this.flush()
    }, 0)
  }

  flush() {
    if (this.closed || this.backend.status().health !== 'READY') return
    const now = this.scheduler.now()
    const submitted = []
    for (const [context, desiredKey] of this.desired) {
      const currentKey = this._keyFor(context, now)
      if (!currentKey) { this.desired.delete(context); continue }
      if (!equalInferenceKeys(desiredKey, currentKey)) this.desired.set(context, currentKey)
      if (this.cache.get(currentKey) || this.inFlight.has(currentKey.targetLifecycleId)) continue
      const own = this.trackManager.getVesselState('vessels.self')
      const target = this.trackManager.getVesselState(context)
      try {
        const window = this.buildWindow({ own, target, referenceTime: currentKey.referenceTime, asOfTime: now })
        const features = this.encode(window)
        const afterBuild = this._keyFor(context, this.scheduler.now())
        if (!afterBuild || !equalInferenceKeys(currentKey, afterBuild)) {
          if (afterBuild) this.desired.set(context, afterBuild)
          else this.desired.delete(context)
          continue
        }
        submitted.push({ context, key: currentKey, features, window })
      } catch (_) {
        const afterFailure = this._keyFor(context, this.scheduler.now())
        if (afterFailure && equalInferenceKeys(currentKey, afterFailure)) this.cache.set(currentKey, { status: 'abstain', reason: 'deterministic-input-failure' })
      }
    }
    if (!submitted.length) return
    const generation = this.generation
    for (const item of submitted) this.inFlight.set(item.key.targetLifecycleId, item)
    let timedOut = false
    const timer = this.scheduler.setTimeout(() => {
      timedOut = true
      this.batchTimers.delete(timer)
      for (const item of submitted) if (this.inFlight.get(item.key.targetLifecycleId) === item) this.inFlight.delete(item.key.targetLifecycleId)
    }, this.timeoutMs)
    this.batchTimers.add(timer)
    Promise.resolve().then(() => this.backend.infer(submitted.map(item => ({ key: item.key, tensors: item.features.tensors }))))
      .then(results => {
        if (timedOut || this.closed || generation !== this.generation || !Array.isArray(results) || results.length !== submitted.length) return
        for (let index = 0; index < submitted.length; index++) {
          const item = submitted[index]
          if (this.inFlight.get(item.key.targetLifecycleId) !== item) continue
          const currentKey = this._keyFor(item.context, this.scheduler.now())
          if (!currentKey || !equalInferenceKeys(item.key, currentKey)) continue
          const result = results[index]
          if (result?.status !== 'ok' || !result.trajectory || result.trajectory.length !== 10 || !Array.from(result.trajectory).every(Number.isFinite)) continue
          try {
            const resolved = this.resolveRaw(result.trajectory, item.window, this.descriptor)
            this.cache.set(item.key, resolved)
          } catch (_) { /* Target-local invalid output remains an uncached abstention. */ }
        }
      })
      .catch(() => { /* A whole-batch failure commits no entries. */ })
      .finally(() => {
        this.scheduler.clearTimeout(timer)
        this.batchTimers.delete(timer)
        for (const item of submitted) if (this.inFlight.get(item.key.targetLifecycleId) === item) this.inFlight.delete(item.key.targetLifecycleId)
        if (!this.closed && generation === this.generation && submitted.some(item => {
          const desired = this.desired.get(item.context)
          return desired && !equalInferenceKeys(desired, item.key)
        })) this._scheduleFlush()
      })
  }

  async shutdown() {
    this.closed = true
    if (this.unsubscribeEnded) { this.unsubscribeEnded(); this.unsubscribeEnded = null }
    this.generation++
    if (this.flushTimer !== null) this.scheduler.clearTimeout(this.flushTimer)
    this.flushTimer = null
    for (const timer of this.batchTimers) this.scheduler.clearTimeout(timer)
    this.batchTimers.clear()
    this.desired.clear()
    this.inFlight.clear()
    this.cache.clear()
    this.health = 'UNAVAILABLE'
    this.referenceTime = null
    this.lastTick = null
    this.descriptor = null
    await this.backend.stop()
  }
}

module.exports = { MlInferenceCoordinator }
