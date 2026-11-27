'use strict'

const { localOffsetMeters } = require('./risk')

function valid(field) { return field && field.value !== null && field.origin !== 'missing' }

function currentRelativePosition(window) {
  const own = window?.own?.frames?.at(-1)
  const target = window?.target?.frames?.at(-1)
  if (!valid(own?.position) || !valid(target?.position)) return null
  const offset = localOffsetMeters(own.position.value, target.position.value)
  if (!offset) return null
  const orientation = valid(own.cog) ? own.cog.value : 0
  if (!Number.isFinite(orientation)) return null
  return [offset.x * Math.cos(orientation) - offset.y * Math.sin(orientation),
    offset.x * Math.sin(orientation) + offset.y * Math.cos(orientation)]
}

function postprocessTrajectory(raw, window, descriptor) {
  const output = descriptor?.manifest?.output
  if (output?.name !== 'relativeTrajectory' || output?.components?.join(',') !== 'starboard,forward' ||
      descriptor?.manifest?.compatibility?.postprocessor !== 'piecewise-linear-v1' ||
      !Array.isArray(output.horizonsSeconds) || !Number.isFinite(output.positionScaleM) || output.positionScaleM <= 0 ||
      !raw || raw.length !== output.horizonsSeconds.length * 2) return { status: 'abstain', reason: 'invalid-trajectory-contract' }
  const times = [0, ...output.horizonsSeconds]
  if (times.slice(1).some((time, index) => !Number.isFinite(time) || time <= times[index])) return { status: 'abstain', reason: 'invalid-trajectory-horizons' }
  const first = currentRelativePosition(window)
  if (!first || !first.every(Number.isFinite)) return { status: 'abstain', reason: 'missing-current-relative-position' }
  const points = [first]
  for (let index = 0; index < raw.length; index += 2) {
    const x = raw[index] * output.positionScaleM
    const y = raw[index + 1] * output.positionScaleM
    if (!Number.isFinite(raw[index]) || !Number.isFinite(raw[index + 1]) || !Number.isFinite(x) || !Number.isFinite(y)) return { status: 'abstain', reason: 'invalid-trajectory-values' }
    points.push([x, y])
  }
  let best = null
  for (let index = 0; index < points.length - 1; index++) {
    const [x0, y0] = points[index]
    const dx = points[index + 1][0] - x0
    const dy = points[index + 1][1] - y0
    const lengthSquared = dx * dx + dy * dy
    const fraction = lengthSquared > 0 ? Math.max(0, Math.min(1, -(x0 * dx + y0 * dy) / lengthSquared)) : 0
    const x = x0 + fraction * dx
    const y = y0 + fraction * dy
    const distance = Math.hypot(x, y)
    const time = times[index] + fraction * (times[index + 1] - times[index])
    if (!Number.isFinite(distance) || !Number.isFinite(time)) return { status: 'abstain', reason: 'invalid-trajectory-values' }
    if (!best || distance < best.distance - 1e-9 || (Math.abs(distance - best.distance) <= 1e-9 && time < best.time)) {
      best = { distance, time, segmentIndex: index, segmentFraction: fraction, segmentLengthM: Math.sqrt(lengthSquared) }
    }
  }
  const finalTime = times.at(-1)
  return { status: 'ok', cpaM: best.distance, tcpaSeconds: best.time,
    diagnostics: { postprocessor: 'piecewise-linear-v1', segmentIndex: best.segmentIndex,
      segmentFraction: best.segmentFraction, segmentLengthM: best.segmentLengthM,
      boundary: best.time === 0 ? 'start' : best.time === finalTime ? 'end' : 'none',
      horizonSeconds: finalTime } }
}

module.exports = { postprocessTrajectory, currentRelativePosition }
