'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { DYNAMIC_ORDER, STATIC_ORDER, QUALITY_ORDER, POSITION_SCALE_M, SPEED_SCALE_MPS, ROT_SCALE_RAD_PER_SECOND, AGE_SCALE_MS } = require('./feature-encoder')

const MAX_MANIFEST_BYTES = 1024 * 1024
const MAX_ARTIFACT_BYTES = 100 * 1024 * 1024
const INTERFACE_ID = 'signalk-ais-guard.trajectory-predictor'
const INTERFACE_VERSION = '1.0.0'
const HORIZONS_SECONDS = Object.freeze([30, 60, 120, 180, 300])

class ModelPackageError extends Error {
  constructor(code) { super(code); this.name = 'ModelPackageError'; this.code = code }
}

function fail(code) { throw new ModelPackageError(code) }
function same(actual, expected) { return isDeepStrictEqual(actual, expected) }
function object(value) { return value && typeof value === 'object' && !Array.isArray(value) }
function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

function validateManifest(manifest) {
  if (!object(manifest) || manifest.schema !== 'ais-guard-model-manifest' || manifest.version !== 1) fail('MANIFEST_SCHEMA_MISMATCH')
  if (!object(manifest.model) || !/^[a-z][a-z0-9-]{1,63}$/.test(manifest.model.id) || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.model.version)) fail('MODEL_ID_INVALID')
  if (!object(manifest.artifact) || typeof manifest.artifact.path !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.onnx$/.test(manifest.artifact.path) || manifest.artifact.path.includes('..')) fail('ARTIFACT_PATH_UNSAFE')
  if (typeof manifest.artifact.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.artifact.sha256)) fail('ARTIFACT_HASH_INVALID')
  const compatibility = manifest.compatibility
  if (!object(compatibility) || !same(compatibility.agtpi, { id: INTERFACE_ID, version: INTERFACE_VERSION })) fail('AGTPI_MISMATCH')
  if (!same(compatibility.trackWindow, { schema: 'ais-guard-track-window', version: 1, policy: 'track-window-v1' })) fail('TRACK_WINDOW_MISMATCH')
  if (compatibility.featureSet !== 'encounter-v1') fail('FEATURE_SET_MISMATCH')
  if (!same(compatibility.inferenceProtocol, { id: 'ais-guard-inference', version: 1 })) fail('INFERENCE_PROTOCOL_MISMATCH')
  if (compatibility.postprocessor !== 'piecewise-linear-v1') fail('POSTPROCESSOR_MISMATCH')
  if (!same(manifest.temporal, { frameCount: 25, frameStepMs: 10000, historyMs: 240000 }) || manifest.temporal.historyMs !== (manifest.temporal.frameCount - 1) * manifest.temporal.frameStepMs) fail('TEMPORAL_MISMATCH')
  const expectedInputs = {
    dynamic: { name: 'dynamic', dtype: 'float32', shape: ['B', 25, 32], layout: 'row-major', featureOrder: DYNAMIC_ORDER },
    static: { name: 'static', dtype: 'float32', shape: ['B', 14], layout: 'row-major', featureOrder: STATIC_ORDER },
    quality: { name: 'quality', dtype: 'float32', shape: ['B', 10], layout: 'row-major', featureOrder: QUALITY_ORDER }
  }
  if (!same(manifest.inputs, expectedInputs)) fail('INPUT_CONTRACT_MISMATCH')
  const expectedNormalization = {
    positionScaleM: POSITION_SCALE_M, speedScaleMps: SPEED_SCALE_MPS,
    rotScaleRadPerSecond: ROT_SCALE_RAD_PER_SECOND, ageScaleMs: AGE_SCALE_MS,
    missingValue: 0, coordinateFrame: 'own-course-starboard-forward'
  }
  if (!same(manifest.normalization, expectedNormalization)) fail('NORMALIZATION_MISMATCH')
  if (!same(manifest.output, { name: 'relativeTrajectory', dtype: 'float32', shape: ['B', 10], layout: 'row-major',
    horizonsSeconds: HORIZONS_SECONDS, components: ['starboard', 'forward'], positionScaleM: POSITION_SCALE_M })) fail('OUTPUT_CONTRACT_MISMATCH')
  return true
}

function loadModelPackage(packageDirectory) {
  if (typeof packageDirectory !== 'string' || packageDirectory.length === 0) fail('PACKAGE_DIRECTORY_INVALID')
  const directory = path.resolve(packageDirectory)
  const manifestPath = path.join(directory, 'manifest.json')
  let manifestBytes
  try {
    const stat = fs.lstatSync(manifestPath)
    if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) fail('MANIFEST_SIZE_INVALID')
    manifestBytes = fs.readFileSync(manifestPath)
  } catch (error) {
    if (error instanceof ModelPackageError) throw error
    fail('MANIFEST_NOT_FOUND')
  }
  let manifest
  try { manifest = JSON.parse(manifestBytes.toString('utf8')) } catch (_) { fail('MANIFEST_INVALID_JSON') }
  validateManifest(manifest)
  const artifactPath = path.join(directory, manifest.artifact.path)
  let artifactBytes
  try {
    const stat = fs.lstatSync(artifactPath)
    if (!stat.isFile()) fail('ARTIFACT_NOT_REGULAR')
    if (stat.size > MAX_ARTIFACT_BYTES) fail('ARTIFACT_SIZE_LIMIT')
    artifactBytes = fs.readFileSync(artifactPath)
  } catch (error) {
    if (error instanceof ModelPackageError) throw error
    fail('ARTIFACT_NOT_FOUND')
  }
  const actualHash = crypto.createHash('sha256').update(artifactBytes).digest('hex')
  if (actualHash !== manifest.artifact.sha256) fail('ARTIFACT_HASH_MISMATCH')
  return deepFreeze({
    modelId: manifest.model.id, modelVersion: manifest.model.version,
    artifactPath, artifactSha256: actualHash,
    featureSet: manifest.compatibility.featureSet,
    manifest: JSON.parse(JSON.stringify(manifest))
  })
}

module.exports = { ModelPackageError, HORIZONS_SECONDS, validateManifest, loadModelPackage }
