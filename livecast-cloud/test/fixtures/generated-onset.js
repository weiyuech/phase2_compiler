import { execFileSync } from 'node:child_process'

// The two tones distinguish a short initial burst from later sustained audio.
// Raw MPEG timing includes the encoder and decoder delay before these samples.
export function generatedFixture({ frequency = 700, dc = -0.015, laterSound = true, rate = 16000 } = {}) {
  const pcm = Buffer.alloc(Math.ceil(rate * 1.15) * 4)
  for (let sample = 0; sample < pcm.length / 4; sample++) {
    const t = sample / rate
    const burst = t < 0.08 ? 0.10 * Math.sin(Math.PI * t / 0.08) ** 2 * Math.sin(2 * Math.PI * frequency * t) : 0
    const floor = dc * Math.min(1, t / 0.03)
    const speech = laterSound && t >= 0.43 ? 0.15 * Math.sin(2 * Math.PI * 260 * t) : 0
    pcm.writeFloatLE(burst + floor + speech, sample * 4)
  }
  return execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'f32le', '-ar', String(rate), '-ac', '1', '-i', 'pipe:0',
    '-c:a', 'libmp3lame', '-b:a', '64k', '-write_xing', '0', '-f', 'mp3', 'pipe:1'], { input: pcm })
}

export function decodedPcm(mp3) {
  return execFileSync('ffmpeg', ['-loglevel', 'error', '-i', 'pipe:0', '-ar', '16000', '-f', 'f32le', 'pipe:1'], { input: mp3 })
}
