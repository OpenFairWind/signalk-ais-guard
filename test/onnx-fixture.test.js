'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { loadModelPackage } = require('../plugin/model-manifest')

const directory = path.join(__dirname, 'fixtures', 'onnx-test-model')
const verifier = path.join(directory, 'verify.py')

test('committed test-only ONNX package passes manifest and artifact validation', () => {
  const descriptor = loadModelPackage(directory)
  assert.equal(descriptor.modelId, 'test-only-onnx')
  assert.equal(descriptor.manifest.metadata.testOnly, true)
  assert.equal(descriptor.manifest.output.name, 'relativeTrajectory')
  assert.equal(fs.statSync(descriptor.artifactPath).size < 10000, true)
})

test('ONNX runtime executes deterministic output at batch sizes 1, 4 and 16', t => {
  const probe = spawnSync('python3', ['-c', 'import onnxruntime, numpy'], { encoding: 'utf8', timeout: 10000 })
  if (probe.status !== 0) return t.skip('optional Python onnxruntime and numpy are unavailable')
  const result = spawnSync('python3', [verifier, directory], { encoding: 'utf8', timeout: 30000 })
  assert.equal(result.status, 0, result.stderr)
  const summary = JSON.parse(result.stdout)
  assert.equal(summary.testOnly, true)
  assert.deepEqual(summary.results.map(item => item.batch), [1, 4, 16])
  assert.ok(summary.results.every(item => item.maxError <= 1e-6))
})

test('backend metadata mismatch and corrupt hash are rejected', t => {
  const probe = spawnSync('python3', ['-c', 'import onnxruntime, numpy'], { encoding: 'utf8', timeout: 10000 })
  if (probe.status !== 0) return t.skip('optional Python onnxruntime and numpy are unavailable')
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ais-guard-onnx-fixture-'))
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'))
    fs.copyFileSync(path.join(directory, 'model.onnx'), path.join(temporary, 'model.onnx'))
    manifest.inputs.dynamic.shape = ['B', 24, 32]
    fs.writeFileSync(path.join(temporary, 'manifest.json'), JSON.stringify(manifest))
    assert.throws(() => loadModelPackage(temporary), error => error.code === 'INPUT_CONTRACT_MISMATCH')
    const mismatch = spawnSync('python3', [verifier, temporary], { encoding: 'utf8', timeout: 30000 })
    assert.notEqual(mismatch.status, 0)
    assert.match(mismatch.stderr, /shape differs from manifest/)
    manifest.inputs.dynamic.shape = ['B', 25, 32]
    manifest.artifact.sha256 = '0'.repeat(64)
    fs.writeFileSync(path.join(temporary, 'manifest.json'), JSON.stringify(manifest))
    assert.throws(() => loadModelPackage(temporary), error => error.code === 'ARTIFACT_HASH_MISMATCH')
  } finally { fs.rmSync(temporary, { recursive: true, force: true }) }
})
