'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { validateManifest, loadModelPackage } = require('../plugin/model-manifest')
const { DYNAMIC_ORDER, STATIC_ORDER, QUALITY_ORDER } = require('../plugin/feature-encoder')

function manifestFor(bytes = Buffer.from('test-only-artifact')) {
  return {
    schema: 'ais-guard-model-manifest', version: 1,
    model: { id: 'fixture-model', version: '0.0.1' },
    artifact: { path: 'model.onnx', sha256: crypto.createHash('sha256').update(bytes).digest('hex') },
    compatibility: {
      agtpi: { id: 'signalk-ais-guard.trajectory-predictor', version: '1.0.0' },
      trackWindow: { schema: 'ais-guard-track-window', version: 1, policy: 'track-window-v1' },
      featureSet: 'encounter-v1', inferenceProtocol: { id: 'ais-guard-inference', version: 1 },
      postprocessor: 'piecewise-linear-v1'
    },
    temporal: { frameCount: 25, frameStepMs: 10000, historyMs: 240000 },
    inputs: {
      dynamic: { name: 'dynamic', dtype: 'float32', shape: ['B', 25, 32], layout: 'row-major', featureOrder: [...DYNAMIC_ORDER] },
      static: { name: 'static', dtype: 'float32', shape: ['B', 14], layout: 'row-major', featureOrder: [...STATIC_ORDER] },
      quality: { name: 'quality', dtype: 'float32', shape: ['B', 10], layout: 'row-major', featureOrder: [...QUALITY_ORDER] }
    },
    normalization: { positionScaleM: 10000, speedScaleMps: 20, rotScaleRadPerSecond: 0.1, ageScaleMs: 240000,
      missingValue: 0, coordinateFrame: 'own-course-starboard-forward' },
    output: { name: 'relativeTrajectory', dtype: 'float32', shape: ['B', 10], layout: 'row-major',
      horizonsSeconds: [30, 60, 120, 180, 300], components: ['starboard', 'forward'], positionScaleM: 10000 }
  }
}

function errorCode(fn, code) { assert.throws(fn, error => error.code === code) }

test('manifest v1 accepts exact semantic contract and descriptive metadata', () => {
  const manifest = manifestFor()
  manifest.metadata = { researchNote: 'fixture, not a trained model' }
  assert.equal(validateManifest(manifest), true)
  assert.equal(Object.isFrozen(manifest), false)
})

test('manifest v1 rejects incompatible contract dimensions with deterministic codes', () => {
  const cases = [
    ['MANIFEST_SCHEMA_MISMATCH', value => { value.version = 2 }],
    ['MODEL_ID_INVALID', value => { value.model.id = '../bad' }],
    ['ARTIFACT_PATH_UNSAFE', value => { value.artifact.path = '../model.onnx' }],
    ['ARTIFACT_HASH_INVALID', value => { value.artifact.sha256 = 'not-a-hash' }],
    ['AGTPI_MISMATCH', value => { value.compatibility.agtpi.version = '2.0.0' }],
    ['TRACK_WINDOW_MISMATCH', value => { value.compatibility.trackWindow.policy = 'other' }],
    ['FEATURE_SET_MISMATCH', value => { value.compatibility.featureSet = 'encounter-v2' }],
    ['INFERENCE_PROTOCOL_MISMATCH', value => { value.compatibility.inferenceProtocol.version = 2 }],
    ['POSTPROCESSOR_MISMATCH', value => { value.compatibility.postprocessor = 'other' }],
    ['TEMPORAL_MISMATCH', value => { value.temporal.historyMs = 230000 }],
    ['INPUT_CONTRACT_MISMATCH', value => { value.inputs.dynamic.featureOrder[0] = 'wrong' }],
    ['NORMALIZATION_MISMATCH', value => { value.normalization.positionScaleM = 5000 }],
    ['OUTPUT_CONTRACT_MISMATCH', value => { value.output.horizonsSeconds[0] = 40 }]
  ]
  for (const [code, mutate] of cases) {
    const manifest = manifestFor()
    mutate(manifest)
    errorCode(() => validateManifest(manifest), code)
  }
})

test('package loader verifies SHA-256, regular file and immutable descriptor', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ais-guard-manifest-'))
  try {
    const bytes = Buffer.from('test-only-artifact')
    const manifest = manifestFor(bytes)
    fs.writeFileSync(path.join(directory, 'model.onnx'), bytes)
    fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest))
    const descriptor = loadModelPackage(directory)
    assert.equal(descriptor.modelId, 'fixture-model')
    assert.equal(descriptor.artifactSha256, manifest.artifact.sha256)
    assert.equal(Object.isFrozen(descriptor), true)
    assert.equal(Object.isFrozen(descriptor.manifest.inputs.dynamic.featureOrder), true)
    fs.writeFileSync(path.join(directory, 'model.onnx'), 'corrupt')
    errorCode(() => loadModelPackage(directory), 'ARTIFACT_HASH_MISMATCH')
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
})
