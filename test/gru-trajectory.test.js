'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createGruTrajectoryPredictor } = require('../plugin/predictors/gru-trajectory')
const { createRegistry, runPredictors, majorityRisk } = require('../plugin/predictors')

test('GRU predictor is a synchronous cache-only AGTPI peer', () => {
  let lookups = 0
  let cached = null
  const predictor = createGruTrajectoryPredictor({ lookup(context, now) {
    lookups++
    assert.equal(context, 'vessels.target')
    assert.equal(now, 123000)
    return cached
  } })
  const registry = createRegistry()
  const unregister = registry.register(predictor)
  assert.equal(registry.get('gru-trajectory'), predictor)
  assert.deepEqual(predictor.predict({ target: { context: 'vessels.target' }, now: 123000 }),
    { status: 'abstain', reason: 'ml-cache-miss-or-unavailable' })
  cached = { status: 'abstain', reason: 'insufficient-evidence' }
  assert.deepEqual(predictor.predict({ target: { context: 'vessels.target' }, now: 123000 }),
    { status: 'abstain', reason: 'insufficient-evidence' })
  cached = { status: 'prediction', cpaNm: 0.5, tcpaMinutes: 2, confidence: 0.8 }
  const report = predictor.predict({ target: { context: 'vessels.target' }, now: 123000 })
  assert.equal(report.cpaM, 926)
  assert.equal(report.tcpaSeconds, 120)
  assert.equal(report.confidence, 0.8)
  assert.equal(lookups, 3)
  const reports = runPredictors([predictor], { target: { context: 'vessels.target' }, now: 123000 },
    () => ({ level: 'warn', state: 'warn', reason: 'common-thresholds' }), 0.55)
  assert.equal(reports[0].eligible, true)
  assert.equal(majorityRisk(reports, 2).level, 'unknown')
  cached = null
  assert.equal(runPredictors([predictor], { target: { context: 'vessels.target' }, now: 123000 },
    () => { throw new Error('classifier must not run on abstention') }, 0.55)[0].eligible, false)
  unregister()
  assert.equal(registry.get('gru-trajectory'), null)
})
