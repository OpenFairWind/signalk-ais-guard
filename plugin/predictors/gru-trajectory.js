'use strict'

const { INTERFACE_ID, INTERFACE_VERSION } = require('./interface')

function createGruTrajectoryPredictor(coordinator) {
  if (!coordinator || typeof coordinator.lookup !== 'function') throw new TypeError('ml-coordinator-required')
  return Object.freeze({
    interface: INTERFACE_ID,
    interfaceVersion: INTERFACE_VERSION,
    id: 'gru-trajectory',
    version: '0.1.0',
    name: 'GRU trajectory',
    description: 'Synchronous exact-key lookup of asynchronously resolved trajectory inference; no model execution in the voting path.',
    predict({ target, now } = {}) {
      if (typeof target?.context !== 'string') return { status: 'abstain', reason: 'missing-target-context' }
      const value = coordinator.lookup(target.context, now)
      if (!value) return { status: 'abstain', reason: 'ml-cache-miss-or-unavailable' }
      if (value.status === 'abstain') return { status: 'abstain', reason: value.reason }
      return { status: 'ok', reason: 'exact-key-trajectory-prediction',
        cpaM: value.cpaNm * 1852, tcpaSeconds: value.tcpaMinutes * 60,
        confidence: value.confidence, diagnostics: value.diagnostics }
    }
  })
}

module.exports = { createGruTrajectoryPredictor }
