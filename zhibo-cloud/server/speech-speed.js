// A room's speaking speed is stored as a percentage of the voice's own pace.
// The provider's speech_rate is neither linear nor symmetric, so the mapping is
// a measured table rather than a formula.
//
// Measured 2026-11-20 with the cloned voice S_nFIhsvHX1 (seed-icl-2.0, 16 kHz),
// 33 characters, one synthesis per rate. Duration ratio to rate 0:
//   -40 -> 1.76x   -20 -> 1.19x   0 -> 1.00x   +20 -> 0.77x   +40 -> 0.73x
// Speeding up saturates near +20, which is why the recommended ceiling is 120%.
const RATE_TABLE = Object.freeze([
  [80, -23], [85, -19], [90, -13], [95, -6], [100, 0],
  [105, 3], [110, 7], [115, 10], [120, 13],
])
export const SPEECH_SPEED_MIN = 80
export const SPEECH_SPEED_MAX = 120
export const SPEECH_SPEED_STEP = 5
export const SPEECH_SPEED_DEFAULT = 100

export function validSpeechSpeed(value) {
  return Number.isInteger(value) && value >= SPEECH_SPEED_MIN && value <= SPEECH_SPEED_MAX
}

// Interpolates between measured points so an off-step value still behaves.
export function speechRateFor(speed) {
  const value = Number.isFinite(speed) ? Math.min(SPEECH_SPEED_MAX, Math.max(SPEECH_SPEED_MIN, Math.round(speed))) : SPEECH_SPEED_DEFAULT
  for (let index = 1; index < RATE_TABLE.length; index++) {
    const [highSpeed, highRate] = RATE_TABLE[index], [lowSpeed, lowRate] = RATE_TABLE[index - 1]
    if (value > highSpeed) continue
    const ratio = (value - lowSpeed) / (highSpeed - lowSpeed)
    return Math.round(lowRate + (highRate - lowRate) * ratio)
  }
  return RATE_TABLE.at(-1)[1]
}
