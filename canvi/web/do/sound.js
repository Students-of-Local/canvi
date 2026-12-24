// All audio comes from files the user supplies. Keep source bytes for
// lossless project saves, and edit a separate set of clip parameters.
const sampleRate = 44100, maxBytes = 8 * 1024 * 1024
function checked(value, min, max) {
  if (!Number.isFinite(value) || value < min || value > max) throw Error('Check the clip settings and tempo.')
  return value
}
function validate(clip) {
  const { buffer, start, end, rate, gain, fade, reverse, steps } = clip
  checked(start, 0, buffer.duration)
  checked(end, 0, buffer.duration)
  if (Math.round(end * sampleRate) <= Math.round(start * sampleRate)) throw Error('End must be after start.')
  checked(rate, .5, 2)
  checked(gain, 0, 2)
  checked(fade, 0, 1)
  if (typeof reverse !== 'boolean' || !Array.isArray(steps) || steps.length !== 16 || steps.some(v => typeof v !== 'boolean')) throw Error('Invalid step or effect.')
  return clip
}
// Reject long compressed files before allocating decoded PCM.
async function checkDuration(bytes) {
  const audio = new Audio(), url = URL.createObjectURL(new Blob([bytes]))
  try {
    await new Promise((resolve, reject) => {
      const fail = () => reject(Error('Cannot read this audio. Try a WAV file.'))
      const timer = setTimeout(fail, 10000)
      audio.onloadedmetadata = () => { clearTimeout(timer); resolve() }
      audio.onerror = () => { clearTimeout(timer); fail() }
      audio.preload = 'metadata'
      audio.src = url
    })
    if (!Number.isFinite(audio.duration) || audio.duration > 30) throw Error('Choose clips up to 30 seconds long.')
  } finally {
    audio.removeAttribute('src')
    URL.revokeObjectURL(url)
  }
}
async function readClips(files, project) {
  if (!files.length || files.length > 8) throw Error('Choose one to eight clips.')
  let bytes = 0
  const decoded = [], decoder = new OfflineAudioContext(2, 1, sampleRate)
  for (const file of files) {
    if (typeof file?.name !== 'string' || !file.name || file.name.length > 255) throw Error('Invalid clip name.')
    if (project && (typeof file.source !== 'string' || !file.source.length || file.source.length % 4)) throw Error('Missing source audio.')
    bytes += project ? file.source.length * .75 - (file.source.endsWith('==') ? 2 : file.source.endsWith('=') ? 1 : 0) : file.size
    if (bytes > maxBytes) throw Error('Use up to 8 MiB of source audio.')
    const raw = project ? Uint8Array.from(atob(file.source), c => c.charCodeAt(0)) : new Uint8Array(await file.arrayBuffer())
    await checkDuration(raw)
    let buffer
    try { buffer = await decoder.decodeAudioData(raw.slice().buffer) }
    catch { throw Error('Cannot decode ' + file.name + '. Try a WAV file.') }
    if (buffer.duration > 30 || buffer.numberOfChannels > 2) throw Error('Choose mono or stereo clips up to 30 seconds long.')
    const { start, end, rate, gain, fade, reverse, steps } = project ? file :
      { start: 0, end: buffer.duration, rate: 1, gain: 1, fade: 0, reverse: false, steps: Array(16).fill(false) }
    decoded.push(validate({ name: file.name, raw, buffer, start, end, rate, gain, fade, reverse, steps }))
  }
  return decoded
}
function encodeClip({ buffer, raw, ...settings }) {
  let text = ''
  for (let i = 0; i < raw.length; i += 8192) text += String.fromCharCode(...raw.subarray(i, i + 8192))
  return { ...settings, source: btoa(text) }
}
async function mix(clips, tempo) {
  const beat = tempo !== null
  if (beat && !clips.some(c => c.steps.includes(true))) throw Error('Select a step to hear a beat.')
  const length = beat ? 240 / checked(tempo, 40, 240) : (clips[0].end - clips[0].start) / clips[0].rate
  const out = new OfflineAudioContext(2, Math.max(1, Math.round(length * sampleRate)), sampleRate)
  for (const clip of clips) {
    const { buffer, start, end, reverse, rate, gain, fade, steps } = validate(clip)
    const from = Math.round(start * sampleRate), to = Math.round(end * sampleRate)
    const cut = out.createBuffer(buffer.numberOfChannels, to - from, sampleRate)
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      cut.copyToChannel(buffer.getChannelData(ch).subarray(from, to), ch)
      if (reverse) cut.getChannelData(ch).reverse()
    }
    const span = cut.duration / rate, ramp = Math.min(span / 2, fade)
    function place(at) {
      const node = out.createBufferSource(), level = out.createGain()
      node.buffer = cut
      node.playbackRate.value = rate
      level.gain.value = gain
      if (ramp) {
        level.gain.setValueAtTime(0, at).linearRampToValueAtTime(gain, at + ramp)
        level.gain.setValueAtTime(gain, at + span - ramp).linearRampToValueAtTime(0, at + span)
      }
      node.connect(level).connect(out.destination)
      node.start(at)
    }
    if (!beat) place(0)
    else steps.forEach((active, i) => { if (active) place(i * length / 16) })
  }
  return out.startRendering()
}
// Interleaved 16-bit stereo PCM, with one peak scale for the entire mix.
function wav(buffer) {
  const n = buffer.length, data = new DataView(new ArrayBuffer(44 + n * 4))
  const tag = (offset, text) => [...text].forEach((c, i) => data.setUint8(offset + i, c.charCodeAt(0)))
  const short = (i, x) => data.setInt16(i, x, true)
  const long = (i, x) => data.setUint32(i, x, true)
  tag(0, 'RIFF'); long(4, 36 + n * 4); tag(8, 'WAVEfmt '); long(16, 16)
  short(20, 1); short(22, 2); long(24, sampleRate); long(28, sampleRate * 4)
  short(32, 4); short(34, 16); tag(36, 'data'); long(40, n * 4)
  const left = buffer.getChannelData(0), right = buffer.getChannelData(1)
  let peak = 1
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]))
  for (let i = 0; i < n; i++) {
    short(44 + 4*i, Math.round(left[i] * 32767 / peak))
    short(46 + 4*i, Math.round(right[i] * 32767 / peak))
  }
  return new Blob([data], { type: 'audio/wav' })
}
