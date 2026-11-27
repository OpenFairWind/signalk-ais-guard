'use strict'

const { postprocessTrajectory, currentRelativePosition } = require('./ml-postprocessor')

const POLICY = 'ml-confidence-v0'
const MAX_POSITION_AGE_MS = 90000
const MIN_COVERAGE = 0.2
const MAX_PLAUSIBLE_SPEED_MPS = 100
const NM_M = 1852

function unit(value) { return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : null }
function abstain(reason, diagnostics = {}) { return { status: 'abstain', reason: `${POLICY}:${reason}`, diagnostics: { policy: POLICY, ...diagnostics } } }

function resolveMlTrajectory(raw, window, descriptor, { minimumConfidence = 0.55 } = {}) {
  if (!Number.isFinite(minimumConfidence) || minimumConfidence < 0 || minimumConfidence > 1) throw new TypeError('invalid-minimum-confidence')
  const geometry = postprocessTrajectory(raw, window, descriptor)
  if (geometry.status !== 'ok') return abstain(geometry.reason)
  const own = window?.own?.quality
  const target = window?.target?.quality
  const fields = [own?.positionCoverage, target?.positionCoverage, own?.positionObservedFraction,
    target?.positionObservedFraction, target?.diagnostics?.timestampFallbackFraction]
  if (fields.some(value => unit(value) === null || value < 0 || value > 1) ||
      !Number.isFinite(own?.latestPositionAgeMs) || !Number.isFinite(target?.latestPositionAgeMs)) return abstain('invalid-quality')
  if (own.positionCoverage < MIN_COVERAGE || target.positionCoverage < MIN_COVERAGE ||
      own.latestPositionAgeMs > MAX_POSITION_AGE_MS || target.latestPositionAgeMs > MAX_POSITION_AGE_MS ||
      own.latestPositionAgeMs < 0 || target.latestPositionAgeMs < 0) return abstain('insufficient-current-evidence')
  const output = descriptor.manifest.output
  const times = [0, ...output.horizonsSeconds]
  const points = [currentRelativePosition(window)]
  for (let i = 0; i < raw.length; i += 2) points.push([raw[i] * output.positionScaleM, raw[i + 1] * output.positionScaleM])
  let maxFutureSegmentSpeedMps = 0
  for (let i = 1; i < points.length; i++) {
    const speed = Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]) / (times[i] - times[i - 1])
    maxFutureSegmentSpeedMps = Math.max(maxFutureSegmentSpeedMps, speed)
  }
  if (!Number.isFinite(maxFutureSegmentSpeedMps) || maxFutureSegmentSpeedMps > MAX_PLAUSIBLE_SPEED_MPS) return abstain('implausible-trajectory')
  const coverage = Math.sqrt(unit(own.positionCoverage) * unit(target.positionCoverage))
  const observed = (unit(own.positionObservedFraction) + unit(target.positionObservedFraction)) / 2
  const fallback = unit(target.diagnostics.timestampFallbackFraction)
  const C_data = coverage * (0.5 + 0.5 * observed) * (1 - 0.5 * fallback)
  const C_horizon = 1 - 0.25 * geometry.tcpaSeconds / times.at(-1)
  const C_boundary = geometry.diagnostics.boundary === 'end' ? 0.7 : geometry.diagnostics.boundary === 'start' ? 0.85 : 1
  const C_segment = geometry.diagnostics.segmentLengthM <= 1e-9 ? 0.8 : 1
  const C_sanity = maxFutureSegmentSpeedMps <= 30 ? 1 : Math.max(0.5, 1 - (maxFutureSegmentSpeedMps - 30) / 140)
  const C_model = 1
  const components = { C_data, C_horizon, C_boundary, C_segment, C_sanity, C_model }
  const confidence = Object.values(components).reduce((product, factor) => product * factor, 1)
  const diagnostics = { policy: POLICY, calibrated: false, components, geometry: geometry.diagnostics,
    maxFutureSegmentSpeedMps, minimumConfidence }
  if (confidence < minimumConfidence) return abstain('low-confidence', diagnostics)
  return { status: 'prediction', cpaNm: geometry.cpaM / NM_M, tcpaMinutes: geometry.tcpaSeconds / 60,
    confidence, diagnostics }
}

module.exports = { POLICY, resolveMlTrajectory }
