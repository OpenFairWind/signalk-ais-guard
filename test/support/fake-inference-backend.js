'use strict'

function validTrajectory(value) { return Array.isArray(value) || value instanceof Float32Array }

class FakeScheduler {
  constructor(startTime = 0) {
    this.time = startTime
    this.nextId = 1
    this.tasks = new Map()
  }

  now() { return this.time }

  setTimeout(callback, delayMs) {
    if (typeof callback !== 'function' || !Number.isFinite(delayMs) || delayMs < 0) throw new TypeError('invalid-scheduled-task')
    const id = this.nextId++
    this.tasks.set(id, { due: this.time + delayMs, callback })
    return id
  }

  clearTimeout(id) { this.tasks.delete(id) }

  advanceTo(time) {
    if (!Number.isFinite(time) || time < this.time) throw new TypeError('clock-rollback')
    while (true) {
      const next = [...this.tasks].filter(([, task]) => task.due <= time)
        .sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0]
      if (!next) break
      this.tasks.delete(next[0])
      this.time = next[1].due
      next[1].callback()
    }
    this.time = time
  }

  advanceBy(milliseconds) { this.advanceTo(this.time + milliseconds) }
}

class FakeInferenceBackend {
  constructor({ mode = 'manual', scheduler = new FakeScheduler(), startupFailure = false } = {}) {
    if (!['manual', 'immediate'].includes(mode)) throw new TypeError('invalid-fake-backend-mode')
    this.mode = mode
    this.scheduler = scheduler
    this.startupFailure = startupFailure
    this.health = 'UNAVAILABLE'
    this.descriptor = null
    this.nextBatchId = 1
    this.pending = new Map()
  }

  async start(descriptor) {
    if (!descriptor || !descriptor.modelId || !descriptor.modelVersion) throw new TypeError('model-descriptor-required')
    this.descriptor = descriptor
    this.health = this.startupFailure ? 'DEGRADED' : 'READY'
    if (this.startupFailure) throw new Error('fake-startup-failure')
  }

  status() { return { health: this.health, modelId: this.descriptor?.modelId ?? null, modelVersion: this.descriptor?.modelVersion ?? null } }

  setHealth(health) {
    if (!['READY', 'DEGRADED', 'UNAVAILABLE'].includes(health)) throw new TypeError('invalid-health')
    this.health = health
  }

  async stop() {
    this.health = 'UNAVAILABLE'
    for (const batch of this.pending.values()) batch.reject(new Error('backend-stopped'))
    this.pending.clear()
  }

  infer(items) {
    if (this.health !== 'READY') return Promise.reject(new Error('backend-not-ready'))
    if (!Array.isArray(items) || !items.length) return Promise.reject(new TypeError('nonempty-batch-required'))
    const batchId = this.nextBatchId++
    return new Promise((resolve, reject) => {
      this.pending.set(batchId, { items, resolve, reject })
      if (this.mode === 'immediate') queueMicrotask(() => {
        if (this.pending.has(batchId)) this.resolve(batchId)
      })
    })
  }

  pendingBatches() { return [...this.pending].map(([id, batch]) => ({ id, size: batch.items.length })) }

  resolve(batchId, results) {
    const batch = this.pending.get(batchId)
    if (!batch) throw new TypeError('unknown-batch')
    this.pending.delete(batchId)
    const output = results ?? batch.items.map(() => ({ status: 'ok', trajectory: Array(10).fill(0) }))
    if (!Array.isArray(output) || output.length !== batch.items.length || output.some(item => item.status === 'ok' && !validTrajectory(item.trajectory))) throw new TypeError('invalid-fake-output')
    batch.resolve(output)
  }

  reject(batchId, reason = 'fake-batch-failure') {
    const batch = this.pending.get(batchId)
    if (!batch) throw new TypeError('unknown-batch')
    this.pending.delete(batchId)
    batch.reject(new Error(reason))
  }
}

module.exports = { FakeScheduler, FakeInferenceBackend }
