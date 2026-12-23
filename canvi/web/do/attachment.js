// Read only a bounded sibling file. Published data can arrive without Content-Length.
async function attachment(name, limit) {
  const response = await fetch(name)
  if (response.status === 404) return
  if (!response.ok || +response.headers.get('Content-Length') > limit) {
    await response.body?.cancel()
    throw Error('Check ' + name + ' and its size.')
  }
  const reader = response.body.getReader(), chunks = []
  let size = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    if ((size += value.length) > limit) {
      await reader.cancel()
      throw Error('Too large · ' + name)
    }
    chunks.push(value)
  }
  return new Blob(chunks)
}

function watchFiles(refresh) {
  if (location.protocol === 'file:') return
  addEventListener('message', e => { if (e.source === parent && e.data?.canvi === 'files-changed') refresh() })
  if (parent !== window) parent.postMessage({ canvi: 'watch-files' }, '*')
  refresh()
}
