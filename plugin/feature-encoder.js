'use strict'

const { localOffsetMeters } = require('./risk')

const FEATURE_SET = 'encounter-v1'
const DYNAMIC_ORDER = Object.freeze([
  'relativeStarboard', 'relativeForward', 'relativeVelocityStarboard', 'relativeVelocityForward',
  'ownVelocityStarboard', 'ownVelocityForward', 'targetVelocityStarboard', 'targetVelocityForward',
  'ownSog', 'targetSog', 'ownCogSin', 'ownCogCos', 'targetCogSin', 'targetCogCos',
  'ownHeadingSin', 'ownHeadingCos', 'targetHeadingSin', 'targetHeadingCos', 'ownRot', 'targetRot',
  'relativePositionValid', 'relativeVelocityValid', 'ownPositionOrigin', 'targetPositionOrigin',
  'ownSogValid', 'targetSogValid', 'ownCogValid', 'targetCogValid',
  'ownHeadingValid', 'targetHeadingValid', 'ownRotValid', 'targetRotValid'
])
const STATIC_ORDER = Object.freeze([
  'currentRelativeStarboard', 'currentRelativeForward', 'currentRelativeVelocityStarboard', 'currentRelativeVelocityForward',
  'currentOwnSog', 'currentTargetSog', 'targetClassUnknown', 'targetClassCargo', 'targetClassPassenger',
  'targetClassOther', 'ownClassUnknown', 'ownClassKnown', 'referenceOrientationValid', 'currentRelativePositionValid'
])
const QUALITY_ORDER = Object.freeze([
  'targetCoverage', 'targetObservedFraction', 'targetInterpolatedFraction', 'ownCoverage', 'ownObservedFraction',
  'targetLatestPositionAge', 'ownLatestPositionAge', 'targetCadenceVariability', 'targetLargestGap', 'targetTimestampFallbackFraction'
])
const POSITION_SCALE_M = 10000
const SPEED_SCALE_MPS = 20
const ROT_SCALE_RAD_PER_SECOND = 0.1
const AGE_SCALE_MS = 240000

function clip(value, min = -1, max = 1) { return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : 0 }
function valid(field) { return field && field.value !== null && field.origin !== 'missing' }
function rotate(east, north, course) {
  return [east * Math.cos(course) - north * Math.sin(course), east * Math.sin(course) + north * Math.cos(course)]
}
function velocity(frame) {
  if (!valid(frame.sog) || !valid(frame.cog)) return null
  return { east: frame.sog.value * Math.sin(frame.cog.value), north: frame.sog.value * Math.cos(frame.cog.value) }
}
function angleFeatures(field, reference) {
  if (!valid(field)) return [0, 0]
  return [Math.sin(field.value - reference), Math.cos(field.value - reference)]
}
function originCode(field) { return field?.origin === 'observed' ? 1 : field?.origin === 'interpolated' ? 0.5 : 0 }
function normalizedAge(age) { return age === null ? 1 : clip(age / AGE_SCALE_MS, 0, 1) }
function classBucket(value) { return ['cargo', 'passenger', 'other'].includes(value) ? value : 'unknown' }

function dynamicFrame(own, target, reference) {
  const ownPositionValid = valid(own.position)
  const targetPositionValid = valid(target.position)
  const relativePositionValid = ownPositionValid && targetPositionValid
  const offset = relativePositionValid ? localOffsetMeters(own.position.value, target.position.value) : null
  const relativePosition = offset ? rotate(offset.x, offset.y, reference) : [0, 0]
  const ownVelocity = velocity(own)
  const targetVelocity = velocity(target)
  const ownRotated = ownVelocity ? rotate(ownVelocity.east, ownVelocity.north, reference) : [0, 0]
  const targetRotated = targetVelocity ? rotate(targetVelocity.east, targetVelocity.north, reference) : [0, 0]
  const relativeVelocityValid = !!ownVelocity && !!targetVelocity
  const relativeVelocity = relativeVelocityValid ? [targetRotated[0] - ownRotated[0], targetRotated[1] - ownRotated[1]] : [0, 0]
  const ownCog = angleFeatures(own.cog, reference)
  const targetCog = angleFeatures(target.cog, reference)
  const ownHeading = angleFeatures(own.heading, reference)
  const targetHeading = angleFeatures(target.heading, reference)
  return [
    clip(relativePosition[0] / POSITION_SCALE_M), clip(relativePosition[1] / POSITION_SCALE_M),
    clip(relativeVelocity[0] / SPEED_SCALE_MPS), clip(relativeVelocity[1] / SPEED_SCALE_MPS),
    clip(ownRotated[0] / SPEED_SCALE_MPS), clip(ownRotated[1] / SPEED_SCALE_MPS),
    clip(targetRotated[0] / SPEED_SCALE_MPS), clip(targetRotated[1] / SPEED_SCALE_MPS),
    valid(own.sog) ? clip(own.sog.value / SPEED_SCALE_MPS, 0, 1) : 0,
    valid(target.sog) ? clip(target.sog.value / SPEED_SCALE_MPS, 0, 1) : 0,
    ...ownCog, ...targetCog, ...ownHeading, ...targetHeading,
    valid(own.rot) ? clip(own.rot.value / ROT_SCALE_RAD_PER_SECOND) : 0,
    valid(target.rot) ? clip(target.rot.value / ROT_SCALE_RAD_PER_SECOND) : 0,
    Number(!!offset), Number(relativeVelocityValid), originCode(own.position), originCode(target.position),
    Number(valid(own.sog)), Number(valid(target.sog)), Number(valid(own.cog)), Number(valid(target.cog)),
    Number(valid(own.heading)), Number(valid(target.heading)), Number(valid(own.rot)), Number(valid(target.rot))
  ]
}

function encodeEncounter(window, { targetVesselClass = 'unknown', ownVesselClass = 'unknown' } = {}) {
  if (!window || window.policy !== 'track-window-v1' || window.version !== 1 || window.own?.frames?.length !== 25 || window.target?.frames?.length !== 25) {
    throw new TypeError('incompatible-track-window')
  }
  const referenceField = window.own.frames.at(-1).cog
  const reference = valid(referenceField) ? referenceField.value : 0
  const rows = window.own.frames.map((own, index) => dynamicFrame(own, window.target.frames[index], reference))
  const dynamic = Float32Array.from(rows.flat())
  const last = rows.at(-1)
  const targetClass = classBucket(targetVesselClass)
  const ownClass = classBucket(ownVesselClass)
  const staticTensor = Float32Array.from([
    last[0], last[1], last[2], last[3], last[8], last[9],
    Number(targetClass === 'unknown'), Number(targetClass === 'cargo'), Number(targetClass === 'passenger'), Number(targetClass === 'other'),
    Number(ownClass === 'unknown'), Number(ownClass !== 'unknown'), Number(valid(referenceField)), last[20]
  ])
  const targetQuality = window.target.quality
  const ownQuality = window.own.quality
  if (!targetQuality || !ownQuality) throw new TypeError('window-quality-required')
  const quality = Float32Array.from([
    targetQuality.positionCoverage, targetQuality.positionObservedFraction, targetQuality.positionInterpolatedFraction,
    ownQuality.positionCoverage, ownQuality.positionObservedFraction,
    normalizedAge(targetQuality.latestPositionAgeMs), normalizedAge(ownQuality.latestPositionAgeMs),
    clip(targetQuality.cadenceVariability, 0, 1), clip(targetQuality.largestPositionGapMs / AGE_SCALE_MS, 0, 1),
    clip(targetQuality.diagnostics.timestampFallbackFraction, 0, 1)
  ])
  if (dynamic.length !== 800 || staticTensor.length !== 14 || quality.length !== 10 ||
      ![...dynamic, ...staticTensor, ...quality].every(Number.isFinite)) throw new TypeError('invalid-feature-tensor')
  return {
    featureSet: FEATURE_SET,
    tensors: { dynamic, static: staticTensor, quality },
    shapes: { dynamic: [25, 32], static: [14], quality: [10] },
    featureOrder: { dynamic: DYNAMIC_ORDER, static: STATIC_ORDER, quality: QUALITY_ORDER }
  }
}

module.exports = { FEATURE_SET, DYNAMIC_ORDER, STATIC_ORDER, QUALITY_ORDER, POSITION_SCALE_M, SPEED_SCALE_MPS, ROT_SCALE_RAD_PER_SECOND, AGE_SCALE_MS, encodeEncounter }
