// One silent VP8 track. WebM uses big-endian integers, sizes with a
// leading length bit, and timestamps relative to each cluster in ms.
function webm(width, height, duration, frames) {
  const bytes = n => {
    const view = new DataView(new ArrayBuffer(4))
    view.setUint32(0, n)
    return new Uint8Array(view.buffer, n > 0xffffff ? 0 : n > 0xffff ? 1 : n > 0xff ? 2 : 3)
  }
  function element(id, ...parts) {
    const body = new Blob(parts)
    if (body.size >= 0xfffffff) throw Error('Clip is too large. Try a shorter selection.')
    return new Blob([bytes(id), bytes(0x10000000 + body.size), body])
  }
  const number = (id, value) => element(id, bytes(value))
  const header = element(0x1a45dfa3, number(0x4286, 1), number(0x42f7, 1),
    number(0x42f2, 4), number(0x42f3, 8), element(0x4282, 'webm'), number(0x4287, 2), number(0x4285, 2))
  const length = new DataView(new ArrayBuffer(8))
  length.setFloat64(0, duration * 1000)
  const info = element(0x1549a966, number(0x2ad7b1, 1000000), element(0x4489, length),
    element(0x4d80, 'Canvi'), element(0x5741, 'Canvi'))
  const track = element(0x1654ae6b, element(0xae, number(0xd7, 1), number(0x73c5, 1),
    number(0x83, 1), number(0x9c, 0), element(0x86, 'V_VP8'),
    number(0x23e383, Math.round(duration * 1e9 / frames.length)),
    element(0xe0, number(0xb0, width), number(0xba, height))))
  const clusters = []
  let base, blocks
  for (const frame of frames) {
    const ms = Math.round(frame.timestamp / 1000), key = frame.type === 'key'
    if (key) {
      base = ms
      blocks = [number(0xe7, base)]
      clusters.push(blocks)
    }
    if (!blocks || ms < base || ms - base > 32767) throw Error('Invalid video timestamp.')
    const data = new Uint8Array(frame.byteLength)
    frame.copyTo(data)
    const delta = ms - base
    blocks.push(element(0xa3, new Uint8Array([0x81, delta >> 8, delta, key ? 128 : 0]), data))
  }
  const segment = element(0x18538067, info, track, ...clusters.map(parts => element(0x1f43b675, ...parts)))
  return new Blob([header, segment], { type: 'video/webm' })
}

// Sample the selected interval on an explicit timeline. Decoder and encoder
// latency change export time, never the timing of the resulting file.
async function encodeSelection(canvas, start, end, controller, seek) {
  if (!window.VideoEncoder || !window.VideoFrame) return false
  const { width, height } = canvas, duration = end - start
  const config = { codec: 'vp8', width, height, framerate: 30, bitrate: 6000000 }
  if (!(await VideoEncoder.isConfigSupported(config)).supported) return false
  const { signal } = controller, frames = []
  const count = Math.max(1, Math.floor(duration * 30 + 1e-7)), step = duration / count
  const visible = () => { if (document.hidden) controller.abort(Error('Keep the window visible through export.')) }
  const encoder = new VideoEncoder({ output: chunk => frames.push(chunk), error: error => controller.abort(error) })
  document.addEventListener('visibilitychange', visible)
  try {
    visible()
    signal.throwIfAborted()
    encoder.configure(config)
    for (let i = 0; i < count; i++) {
      await seek(start + i * step)
      signal.throwIfAborted()
      const frame = new VideoFrame(canvas, {timestamp: Math.round(i * step * 1e6), duration: Math.round(step * 1e6)})
      try { encoder.encode(frame, {keyFrame: i % 30 === 0}) }
      finally { frame.close() }
      if (encoder.encodeQueueSize >= 4) await encoder.flush()
      signal.throwIfAborted()
    }
    await encoder.flush()
    signal.throwIfAborted()
    if (frames.length !== count) throw Error('Encoder dropped frames. Try a shorter selection.')
    download('clip.webm', webm(width, height, duration, frames))
    return true
  } finally {
    document.removeEventListener('visibilitychange', visible)
    if (encoder.state !== 'closed') encoder.close()
  }
}
