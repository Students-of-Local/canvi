// Canvi shell: the gallery and the viewer. It uses only the public API, and
// it is the gatekeeper between an artifact's page and that API.

const $ = (tag, props = {}, ...kids) => {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (v != null && v !== false) k in el ? (el[k] = v) : el.setAttribute(k, v)
  }
  el.append(...kids.flat().filter(k => k != null && k !== false))
  return el
}

// A preview is looked at, never typed into, and nothing a person does can put
// the keyboard in one. A preview that takes it is switched off on the spot.
let typing
addEventListener('focusin', e => (typing = e.target))
const guard = () => {
  const f = document.activeElement
  if (f?.matches?.('.thumb iframe')) f.remove(), typing?.isConnected && typing.focus()
}
addEventListener('blur', guard)
setInterval(guard, 250)

// The server names its build in every answer. A different name than at first
// means this page is an old copy, and the next move loads the new one.
let build, stale = false
async function api(method, path, body) {
  const res = await fetch('/api' + path, {
    method, headers: { 'X-Canvi': '1', ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
  })
  const b = res.headers.get('X-Canvi-Build')
  stale ||= !!build && !!b && b !== build
  build ??= b
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), data, { status: res.status })
  return data
}

const fill = (el, ...kids) => el.replaceChildren(...kids.flat(2).filter(k => k != null && k !== false))
const ago = t => {
  const s = (Date.now() - new Date(t)) / 1000
  return s < 90 ? 'just now' : s < 5400 ? Math.round(s / 60) + ' min ago' : s < 129600 ? Math.round(s / 3600) + ' h ago' : Math.round(s / 86400) + ' d ago'
}
const kind = a => a.type || 'page'
const side = $('aside', { className: 'side' }), main = $('div', { className: 'main' })
fill(document.getElementById('app'), side, main)
let me, stop = () => {}, fresh // the id of what this person just made: it opens ready to be typed in

// ---- the look, remembered by this browser: the sidebar and the picture across the top of the list

const keep = (k, v) => { try { return v === undefined ? localStorage.getItem('canvi.' + k) : localStorage.setItem('canvi.' + k, v) } catch {} }
const PICS = { clouds: '/_/clouds.webp', fresco: '/_/fresco.webp' }
const phone = () => innerWidth <= 720
// What of each picture shows: across %, down %, zoom. Set by hand in the cover's "Move".
const spot = pic => (keep('at.' + pic) || '50 42 1').split(' ').map(Number), natural = new Image()
let moving = false
let shut = phone() || keep('side') === '0'
matchMedia('(max-width: 720px)').addEventListener('change', e => e.matches && ((shut = true), paint()))
function paint() {
  const pic = keep('pic') ?? 'clouds', url = pic === 'own' ? keep('own') : PICS[pic], [x, y, z] = spot(pic)
  if (natural.getAttribute('src') !== (url || '')) natural.src = url || ''
  document.documentElement.style.setProperty('--pic', url ? `url("${url}")` : 'none')
  document.documentElement.style.setProperty('--at', `${x}% ${y}%`)
  document.documentElement.style.setProperty('--zoom', z)
  document.querySelector('.cover')?.classList.toggle('moving', moving)
  document.documentElement.dataset.pic = url ? pic : 'none'
  document.documentElement.dataset.tone = keep('tone') || 'gray'
  side.parentNode.classList.toggle('shut', shut)
}
paint()
const toggle = () => $('button', { className: 'quiet icon toggle', title: 'Sidebar', onclick: () => ((shut = !shut), phone() || keep('side', shut ? '0' : '1'), paint()),
  innerHTML: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2"/><path d="M6 3v10"/></svg>' })
addEventListener('click', e => document.querySelectorAll('details.pop[open]').forEach(d => d.contains(e.target) || (d.open = false)))
// The viewer's menu, where the bar is too narrow to show its buttons: anything but choosing a version closes it.
const closeMenu = () => document.querySelector('.top.open')?.classList.remove('open')
addEventListener('click', e => e.target.closest('.more, .tools select') || closeMenu())
addEventListener('blur', () => document.activeElement?.matches?.('.frame') && closeMenu())

function backdrop(open) {
  const pic = keep('pic') ?? 'clouds', own = keep('own')
  const tile = (key, label, url) => $('button', { className: 'tile' + (pic === key ? ' on' : ''), title: label, style: url && `background-image: url("${url}")`, textContent: url ? '' : label, onclick: e => {
    keep('pic', key)
    paint()
    for (const t of e.currentTarget.parentNode.children) t.classList.toggle('on', t === e.currentTarget)
  } })
  // An own picture is scaled down and kept in this browser; it is never uploaded.
  const file = $('input', { type: 'file', accept: 'image/*', hidden: true, onchange: async () => {
    const img = await createImageBitmap(file.files[0]), k = Math.min(1, 1920 / img.width)
    const c = Object.assign(document.createElement('canvas'), { width: img.width * k, height: img.height * k })
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height)
    keep('own', c.toDataURL('image/jpeg', .82))
    keep('pic', 'own')
    paint()
    el.replaceWith(backdrop(true))
  } })
  const el = $('details', { className: 'pop up', open },
    $('summary', { textContent: 'Cover' }),
    $('div', { className: 'sheet' },
      $('div', { className: 'tiles' }, tile('none', 'None'), tile('clouds', 'Clouds', PICS.clouds), tile('fresco', 'Fresco', PICS.fresco), own && tile('own', 'Your picture', own),
        $('button', { className: 'tile', title: 'Use a picture of your own', textContent: 'Add', onclick: () => file.click() }), file),
      $('label', { className: 'check' }, $('input', { type: 'checkbox', checked: (keep('tone') || 'gray') === 'gray', onchange: e => (keep('tone', e.target.checked ? 'gray' : 'color'), paint()) }), 'Black and white'),
      $('button', { className: 'move', textContent: 'Move the picture', onclick: () => ((moving = true), (el.open = false), phone() && (shut = true), document.querySelector('.cover') ? paint() : go('/')) })))
  return el
}

// The picture across the top of the list. While it is being moved, a drag slides
// it and the wheel or two fingers scale it; where it is left is kept per picture.
function cover() {
  const pts = new Map()
  const move = (dx, dy, k = 1, cx = 0, cy = 0) => {
    const pic = document.documentElement.dataset.pic, [x, y, z] = spot(pic), box = [el.clientWidth, el.clientHeight], nat = [natural.naturalWidth, natural.naturalHeight]
    if (!nat[0]) return
    const fit = Math.max(box[0] / nat[0], box[1] / nat[1]), z2 = Math.min(5, Math.max(1, z * k))
    const to = [x, y].map((v, i) => { // each way: where the picture's edge is now, where the move puts it, and that as a share of what hangs over
      const w = nat[i] * fit, edge = -v / 100 * (w * z - box[i]), c = [cx, cy][i], over = w * z2 - box[i]
      return over > .5 ? Math.min(100, Math.max(0, (c - (c - edge) * z2 / z + [dx, dy][i]) / -over * 100)) : v
    })
    keep('at.' + pic, [...to, z2].map(n => +n.toFixed(2)).join(' '))
    paint()
  }
  const drop = e => pts.delete(e.pointerId)
  const el = $('div', { className: 'cover' + (moving ? ' moving' : ''), onpointerup: drop, onpointercancel: drop,
    onpointerdown: e => moving && !e.target.closest('button') && (el.setPointerCapture(e.pointerId), pts.set(e.pointerId, e)),
    onpointermove: e => {
      const was = pts.get(e.pointerId), o = [...pts.values()].find(p => p.pointerId !== e.pointerId), r = el.getBoundingClientRect()
      if (!was) return
      const far = p => Math.hypot(p.clientX - o.clientX, p.clientY - o.clientY), dx = e.clientX - was.clientX, dy = e.clientY - was.clientY
      o ? move(dx / 2, dy / 2, far(e) / (far(was) || 1), (e.clientX + o.clientX) / 2 - r.left, (e.clientY + o.clientY) / 2 - r.top) : move(dx, dy)
      pts.set(e.pointerId, e)
    },
    onwheel: e => {
      if (!moving) return
      e.preventDefault()
      const r = el.getBoundingClientRect()
      move(0, 0, Math.exp(-e.deltaY / 300), e.clientX - r.left, e.clientY - r.top)
    } },
    $('i'),
    $('div', { className: 'bar' }, $('span', { textContent: 'Drag to move. Scroll or pinch to zoom.' }),
      $('button', { textContent: 'Reset', onclick: () => (keep('at.' + document.documentElement.dataset.pic, ''), paint()) }),
      $('button', { className: 'go', textContent: 'Done', onclick: () => ((moving = false), paint()) })))
  return el
}

// The sidebar: make something, pick a kind, a folder or the archive, jump to what changed last.
// It asks for the counts and the eight newest, never for the whole list.
let shelf = { types: [], folders: [] }
async function drawSide(current) {
  const s = await api('GET', '/a?limit=8'), q = new URLSearchParams(current ? '' : location.search), at = k => q.get(k) || ''
  const titles = { doc: 'Docs', sheet: 'Sheets', model: '3D Builds' }
  const types = Object.keys(s.kinds).filter(k => k !== 'page').sort().map(id => ({ id, title: titles[id] || id[0].toUpperCase() + id.slice(1) }))
  shelf = { types, folders: Object.keys(s.folders).sort((x, y) => x.localeCompare(y)) }
  const name = $('input', { placeholder: 'Name', onkeydown: e => e.key === 'Enter' && name.nextSibling.querySelector('button')?.click() })
  const link = (href, on, text, count) => $('a', { href, className: on ? 'on' : '', onclick: nav }, $('span', { textContent: text }), count != null && $('span', { className: 'dim', textContent: count }))
  fill(side,
    $('div', { className: 'brand' }, $('a', { className: 'logo', href: '/', onclick: nav }, $('i'), 'Canvi'), toggle()),
    $('details', { className: 'pop' }, $('summary', { className: 'go', textContent: 'New' }),
      $('div', { className: 'sheet' }, name, $('div', { className: 'menu' }, types.map(t => $('button', { onclick: () => create(t, name.value) }, $('span', { textContent: t.title }), $('span', { className: 'dim', textContent: FOR[t.id] }))),
        $('button', { id: 'new-do', onclick: () => startDo(name.value) }, $('span', { textContent: 'Do' }), $('span', { className: 'dim', textContent: 'Custom page' }))))),
    $('div', { className: 'scroll' },
      $('nav', { className: 'menu' }, link('/', !current && ![...q.keys()].length, 'All', Object.values(s.kinds).reduce((n, k) => n + k, 0)),
        [{ id: 'page', title: 'Pages' }, ...types].map(t => link('/?type=' + t.id, at('type') === t.id, t.title, s.kinds[t.id]))),
      shelf.folders.length > 0 && $('div', { className: 'label', textContent: 'Folders' }),
      $('nav', { className: 'menu' }, shelf.folders.map(f => link('/?folder=' + encodeURIComponent(f), at('folder') === f, f, s.folders[f])),
        (s.archived > 0 || at('archived')) && link('/?archived=1', !!at('archived'), 'Archive', s.archived)),
      s.items.length > 0 && $('div', { className: 'label', textContent: 'Recent' }),
      $('nav', { className: 'menu' }, s.items.map(a => link('/a/' + a.id, a.id === current, a.title)))),
    backdrop(),
    $('button', { className: 'backup-link', textContent: 'Backup', title: 'Back up the canvas across your tailnet', onclick: backups }),
    $('div', { className: 'me dim hush', textContent: me.login, title: 'Signed in through Tailscale' }))
}
// Where its owner keeps a thing: in a folder, which is only a name, or in the archive.
const DOTS = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><circle cx="3" cy="8" r="1.5"/><circle cx="8" cy="8" r="1.5"/><circle cx="13" cy="8" r="1.5"/></svg>'
function filing(a, done, label) {
  const put = async body => done(await api('PATCH', '/a/' + a.id, body))
  const name = $('input', { placeholder: 'New folder', 'aria-label': 'New folder', onkeydown: e => e.key === 'Enter' && name.value.trim() && put({ folder: name.value.trim() }) })
  return $('details', { className: 'pop filing' }, $('summary', { title: 'Move or archive', ...(label ? { textContent: label } : { innerHTML: DOTS }) }),
    $('div', { className: 'sheet' }, name, $('div', { className: 'menu' },
      shelf.folders.filter(f => f !== a.folder).map(f => $('button', { textContent: f, onclick: () => put({ folder: f }) })),
      a.folder && $('button', { textContent: 'Out of the folder', onclick: () => put({ folder: '' }) }),
      $('button', { textContent: a.archived ? 'Bring back' : 'Archive', onclick: () => put({ archived: !a.archived }) }))))
}
// What a person starts by hand: each type opens in its own editor, empty.
const FOR = { data: 'Explore a dataset', model: 'Parts and assembly', doc: 'Writing', sheet: 'Tables', slides: 'A deck', whiteboard: 'Sketching', design: 'Screens' }
const create = async (t, title = '') => go('/a/' + (fresh = (await api('POST', '/a', { title: title.trim() || (t.id === 'model' ? 'Untitled 3D build' : 'Untitled ' + t.id), type: t.id })).artifact.id))

function nav(e) {
  e.preventDefault()
  go(e.currentTarget.getAttribute('href'))
}
function go(path) {
  history.pushState(null, '', path)
  route()
}
async function route() {
  stop()
  stop = () => {}
  me ??= await api('GET', '/me')
  if (phone()) (shut = true), paint() // on a phone the sidebar lies over the page, so every move closes it
  const m = location.pathname.match(/^\/a\/([^/]+)/)
  try {
    await drawSide(m?.[1])
    if (stale) return location.reload()
    await (m ? viewer(m[1]) : gallery())
  } catch (e) {
    fill(main, $('main', { className: 'list' }, $('header', {}, toggle()), $('p', { className: 'empty', textContent: e.status === 404 ? 'Nothing here, or it is not shared with you.' : e.message })))
  }
}
addEventListener('popstate', route)
addEventListener('keydown', e => e.key === '/' && !e.target.closest?.('input, textarea, select') && document.querySelector('.find') && (e.preventDefault(), document.querySelector('.find').focus()))
route()

// ---- the bridge between a page and the API
// A page may only use what its version declared, only on its own artifact, and
// the server still checks the viewer's role on every call. A page names paths;
// they go into API URLs, so every segment must be a plain name ("..", "?", "#"
// and "%" would address something else).

const at = (id, kind, p) => {
  if (typeof p !== 'string' || !p.split('/').every(s => /^[A-Za-z0-9_~:@+-][A-Za-z0-9_.~:@+ -]*$/.test(s))) throw { status: 400, message: 'bad path' }
  return `/a/${id}/${kind}/${p}`
}
// What any framed page may do: read. Writing is refused until the viewer adds it.
const refuse = async () => { throw { status: 403, message: 'this view is read-only' } }
const reads = (id, view, role) => ({
  sys: { caps: () => view().caps || [] },
  db: {
    get: p => api('GET', at(id, 'd', p)).catch(e => (e.status === 404 ? { id: p.split('/').pop(), v: 0 } : Promise.reject(e))),
    list: p => api('GET', at(id, 'd', p) + '/'),
    set: refuse, update: refuse, delete: refuse,
  },
  artifact: {
    read: async p => {
      const r = await fetch('/api' + at(id, 'f', p))
      if (!r.ok) throw { status: r.status, message: 'no such file' }
      return r.text()
    },
    info: async () => {
      const a = await api('GET', '/a/' + id)
      return { id, title: a.title, version: a.head, viewed: view().v, role: role(), type: a.type || 'page', files: a.files || {} }
    },
    write: refuse, rename: refuse, live: () => {},
  },
  user: { me: () => ({ id: me.login, name: me.login.split('@')[0], email: me.login, role: role(), isOwner: role() === 'owner', canEdit: role() === 'edit' || role() === 'owner' }) },
})
const codes = { 409: 'conflict', 403: 'not_writer', 404: 'not_found', 400: 'invalid_content' }
// Answers the calls of the page in `frame`; anything else it says goes to `other`.
function serve(frame, bridge, other = () => {}) {
  const onMessage = async e => {
    const m = e.data
    if (e.source !== frame.contentWindow || !m) return
    if (m.canvi !== 'call') return other(m)
    const reply = r => frame.contentWindow?.postMessage({ canvi: 'reply', id: m.id, ...r }, '*')
    const fn = bridge[m.cap]?.[m.method]
    if (!fn || (m.cap !== 'sys' && !bridge.sys.caps().includes(m.cap))) return reply({ error: { code: 'not_declared', message: `this page did not declare ${m.cap}` } })
    if (m.cap === 'db' && !/^[A-Za-z0-9]/.test(String(m.args?.[0]))) return reply({ error: { code: 'read_only_path', message: 'pages cannot touch system collections' } })
    try {
      reply({ result: await fn(...[].concat(m.args)) })
    } catch (err) {
      reply({ error: { code: codes[err.status] || 'unavailable', message: err.message || String(err), head: err.head } })
    }
  }
  addEventListener('message', onMessage)
  return () => removeEventListener('message', onMessage)
}

// ---- gallery

// The list comes fifty at a time: the first on arriving, the next when asked for.
// What narrows it is in the address: ?type, ?folder, ?archived or ?q, the words searched for.
function gallery() {
  document.title = 'Canvi'
  const page = $('main', { className: 'list' }), items = $('div', { className: 'items' }), live = new Map(), line = [], shown = new Set()
  const h1 = $('h1'), count = $('span', { className: 'dim grow' }), empty = $('p', { className: 'empty' })
  const more = $('button', { className: 'next', onclick: () => load() }), make = $('button', { onclick: () => create(type) })
  let q = new URLSearchParams(location.search), total = 0, turn = 0, type, timer
  const find = $('input', { className: 'find', type: 'search', placeholder: 'Search', 'aria-label': 'Search', value: q.get('q') || '', oninput: () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      history.replaceState(null, '', find.value.trim() ? '/?q=' + encodeURIComponent(find.value.trim()) : '/')
      drawSide()
      load(true)
    }, 200)
  } })
  // Each item is shown as itself: its page, small, alive, and unable to change anything.
  // A page runs only while its item is on screen or about to be, and four at most are starting at once.
  let starting = 0
  const next = () => { while (starting < 4 && line.length) line.shift()() }
  const eye = new IntersectionObserver(es => es.forEach(e => e.target.show(e.isIntersecting)), { root: page, rootMargin: '300px' })
  const preview = a => {
    const thumb = $('div', { className: 'thumb' })
    thumb.show = on => {
      if (!on) return live.get(thumb)?.(), live.delete(thumb), thumb.replaceChildren()
      if (live.has(thumb)) return
      let view = {}, begun = false
      const end = () => begun && ((begun = false), starting--, next())
      const frame = $('iframe', { sandbox: 'allow-scripts', tabIndex: -1, 'aria-hidden': 'true', onload: () => frame.src && (frame.classList.add('in'), end()) })
      const unserve = serve(frame, reads(a.id, () => view, () => 'view'))
      live.set(thumb, () => (unserve(), end())) // one taken off the list while starting gives its place up
      thumb.append(frame)
      line.push(() => {
        if (!frame.isConnected) return
        begun = true
        starting++
        setTimeout(end, 4000) // a page that is slow to load does not hold the others up
        api('GET', `/a/${a.id}/view`).then(v => ((view = v), (frame.src = v.src + '?preview'))).catch(end)
      })
      next()
    }
    eye.observe(thumb)
    return thumb
  }
  stop = () => (clearTimeout(timer), eye.disconnect(), (line.length = 0), live.forEach(f => f()))
  const fits = a => (q.get('archived') ? !!a.archived : !a.archived || !!q.get('q')) && (!q.has('folder') || a.folder === q.get('folder'))
  const item = a => {
    // Once filed elsewhere, an item stays only if it still belongs in what is shown.
    const filed = b => (fits(b) ? el.replaceWith(item(b)) : (el.remove(), shown.delete(a.id), total--), tally(), drawSide())
    const el = $('div', { className: 'item' },
      $('a', { href: '/a/' + a.id, onclick: nav }, preview(a), $('b', { textContent: a.title })),
      $('div', { className: 'row' },
        $('span', { className: 'dim grow', textContent: [kind(a), ago(a.updated), a.owner === me.login ? (a.access === 'tailnet' ? 'shared with the tailnet' : 'private') : 'from ' + a.owner.split('@')[0], !q.has('folder') && a.folder, a.archived && !q.get('archived') && 'archived'].filter(Boolean).join(' · ') }),
        a.role === 'owner' && filing(a, filed)),
      a.found && $('span', { className: 'found', textContent: a.found }))
    return el
  }
  const tally = () => {
    const n = items.children.length
    type = shelf.types.find(t => t.id === q.get('type'))
    h1.textContent = q.get('q') ? 'Search' : q.get('archived') ? 'Archive' : q.get('folder') || (q.get('type') === 'page' ? 'Pages' : type?.title || q.get('type') || 'All')
    count.textContent = total || ''
    Object.assign(more, { hidden: n >= total, textContent: `Show more · ${n} of ${total}` })
    Object.assign(make, { hidden: !type, textContent: type?.id === 'model' ? 'New 3D build' : 'New ' + type?.id })
    Object.assign(empty, { hidden: total > 0, textContent: q.get('q') ? 'Nothing found.' : q.get('archived') ? 'Nothing is archived.' : q.has('folder') ? 'Nothing in this folder.' : type ? 'Nothing of this kind yet.' : 'Nothing here yet. Start something with New, or have an agent publish: canvi publish page.html' })
  }
  async function load(anew) {
    const mine = anew ? ++turn : turn, ask = new URLSearchParams(anew ? location.search : q)
    ask.set('limit', 50)
    ask.set('offset', anew ? 0 : items.children.length)
    const r = await api('GET', '/a?' + ask)
    if (mine !== turn) return // something else has been searched for since
    if (anew) (q = new URLSearchParams(location.search)), shown.clear(), items.replaceChildren()
    total = r.total
    items.append(...r.items.filter(a => !shown.has(a.id) && shown.add(a.id)).map(item)) // a list that moved between two askings may repeat one
    tally()
  }
  fill(page, cover(), $('header', {}, toggle(), h1, count, find, make), items, more, empty)
  fill(main, page)
  return load(true)
}

// A PDF with one JPEG to a page, at the size the page had on screen (96 to the inch).
function pdf(pages) {
  const out = [], at = []
  let pos = 0
  const put = (...xs) => xs.forEach(x => (out.push(x), (pos += x.size ?? x.length)))
  const obj = (n, dict, ...stream) => ((at[n] = pos), put(`${n} 0 obj\n${dict}\n`, ...stream, 'endobj\n'))
  put('%PDF-1.4\n')
  obj(1, '<</Type/Catalog/Pages 2 0 R>>')
  obj(2, `<</Type/Pages/Count ${pages.length}/Kids[${pages.map((_, i) => 3 + 3 * i + ' 0 R').join(' ')}]>>`)
  pages.forEach((p, i) => {
    const n = 3 + 3 * i, k = Math.min(.75, 14400 / p.w, 14400 / (p.w * p.py / p.px)) // no side of a PDF page may pass 200 inches
    const W = (p.w * k).toFixed(2), H = (p.w * p.py / p.px * k).toFixed(2), draw = `q ${W} 0 0 ${H} 0 0 cm /I Do Q`
    obj(n, `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${W} ${H}]/Contents ${n + 1} 0 R/Resources<</XObject<</I ${n + 2} 0 R>>>>>>`)
    obj(n + 1, `<</Length ${draw.length}>>`, `stream\n${draw}\nendstream\n`)
    obj(n + 2, `<</Type/XObject/Subtype/Image/Width ${p.px}/Height ${p.py}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/Length ${p.blob.size}>>`, 'stream\n', p.blob, '\nendstream\n')
  })
  const xref = pos
  put(`xref\n0 ${at.length}\n0000000000 65535 f \n${at.slice(1).map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<</Size ${at.length}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`)
  return new Blob(out, { type: 'application/pdf' })
}

// ---- backup and static publishing

const commandRow = (text, title) => $('div', { className: 'command-row' },
  $('code', { textContent: text, title }),
  $('button', { textContent: 'Copy', onclick: async e => { await navigator.clipboard?.writeText(text); e.currentTarget.textContent = 'Copied'; setTimeout(() => (e.currentTarget.textContent = 'Copy'), 1400) } }))

function backups() {
  const dlg = $('dialog', { className: 'dialog transport-dialog' })
  fill(dlg,
    $('h3', { textContent: 'A backup on every machine' }),
    $('p', { textContent: 'Canvi makes one timestamped archive of the host’s artifacts, versions, documents and signing key, verifies it, and keeps the ten newest copies on each configured tailnet machine. Your live canvas keeps running.' }),
    $('h4', { textContent: 'Back up the fleet now' }), commandRow('canvi backup', 'Run on a machine with your fleet configuration'),
    $('h4', { textContent: 'See the copies' }), commandRow('canvi backup list', 'Show backups on every configured machine'),
    $('p', { className: 'dim', textContent: 'Machines and connection methods come from ~/.config/canvi/fleet. Restore is deliberately to a new folder, never over live data: canvi backup restore MACHINE BACKUP.' }),
    $('div', { className: 'row' }, $('span', { className: 'grow' }), $('button', { className: 'go', textContent: 'Done', onclick: () => dlg.close() })))
  dlg.addEventListener('close', () => dlg.remove())
  document.body.append(dlg)
  dlg.showModal()
}

// Do creates an ordinary page. The shell handles source as text only.
// Every starter runs under the same sandbox and version rules as a published page.
function startDo(title) {
  const choices = [
    ['blank', 'Blank page', 'Write HTML, CSS and JavaScript'],
    ['experiment', 'Experiment lab', 'Plan materials, model change and check trials'],
    ['cells', 'Cellular lab', 'Plan a simulation and compare runs'],
    ['mechanics', 'Mechanics', 'Test a physical model against a prediction'],
    ['stability', 'Stability lab', 'Tilt an object and compare tipping with sliding'],
    ['research', 'Research', 'Map evidence and compare trials'],
    ['math', 'Math lab', 'Graph a function and calculate its integral'],
    ['animation', 'Motion studio', 'Animate a scene and record a loop'],
    ['video', 'Video editor', 'Trim and style a local clip'],
  ]
  let id, busy = false
  const note = $('p', { className: 'dim', role: 'status', textContent: 'Choose a starting point. Edit the code any time.' })
  const dlg = $('dialog', { className: 'dialog starters', onclose: () => dlg.remove(), oncancel: e => busy && e.preventDefault() })
  const cancel = $('button', { textContent: 'Cancel', onclick: () => dlg.close() })
  const part = async key => {
    const script = key.endsWith('.js')
    const r = await fetch('/_/do/' + key + (script ? '' : '.txt'))
    if (!r.ok) throw new Error('Could not load the starter. Try again.')
    return script ? '<script>\n' + await r.text() + '\n</script>' : r.text()
  }
  async function start(key, name, button) {
    if (busy) return
    busy = cancel.disabled = true
    buttons.forEach(b => b.disabled = true)
    note.textContent = 'Opening…'
    let creating = false
    try {
      const helpers = { video: ['record'], animation: ['record'], math: ['equations.js'],
        research: ['attachment.js'], experiment: ['attachment.js', 'equations.js', 'procedure.js', 'simulate.js'] }
      const sections = key === 'blank' ? [key] : ['head', ...(helpers[key] || []), key]
      const html = (await Promise.all(sections.map(part))).join('\n')
      creating = !id
      id ??= (await api('POST', '/a', { title: title.trim() || name })).artifact.id
      creating = false
      await api('POST', '/a/' + id + '/v?base=0', { files: { 'index.html': html } })
      dlg.close()
      go('/a/' + (fresh = id))
    } catch (e) {
      busy = cancel.disabled = false
      if (creating && (!e.status || e.status >= 500 || e.status === 408)) {
        note.textContent = 'The server did not confirm creation. Check Recent before starting another page.'
      } else if (e.status === 409 && id) {
        fill(note, 'This page already has a version. ', $('a', { href: '/a/' + id, textContent: 'Open it' }))
      } else {
        note.textContent = e.message + (id ? ' Select the same starter to retry.' : '')
        buttons.forEach(b => b.disabled = !!id && b !== button)
      }
    }
  }
  const buttons = choices.map(([key, name, hint]) => $('button', { id: 'do-' + key, onclick: e => start(key, name, e.currentTarget) },
    $('b', { textContent: name }), $('span', { textContent: hint, className: 'dim' })))
  fill(dlg, $('h3', { textContent: 'Do' }), note, $('div', { className: 'choices' }, buttons), $('div', { className: 'row' }, $('span', { className: 'grow' }), cancel))
  main.append(dlg)
  dlg.showModal()
}

async function editPage(id, base, run) {
  const source = $('textarea', { spellcheck: false, wrap: 'off', 'aria-label': 'Page source', readOnly: true })
  const note = $('p', { className: 'dim', role: 'status', textContent: 'Loading…' })
  const done = $('button', { textContent: 'Cancel', onclick: () => dlg.close() })
  const save = $('button', { className: 'go', textContent: 'Save and run', disabled: true, onclick: async () => {
    source.readOnly = save.disabled = done.disabled = true
    try {
      await api('POST', '/a/' + id + '/v?base=' + base, { files: { 'index.html': source.value } })
      dlg.close()
      run()
    } catch (e) {
      source.readOnly = done.disabled = false
      save.disabled = e.status === 409
      note.textContent = save.disabled ? 'A newer version exists. Copy your changes and reopen Code.' : e.message
    }
  } })
  const dlg = $('dialog', { className: 'dialog code', onclose: () => dlg.remove(), oncancel: e => done.disabled && e.preventDefault() },
    $('h3', { textContent: 'index.html · v' + base }), source, note, $('div', { className: 'row' }, done, $('span', { className: 'grow' }), save))
  main.append(dlg)
  dlg.showModal()
  try {
    const r = await fetch('/api/a/' + id + '/f/index.html?v=' + base)
    if (!r.ok) throw new Error('Could not read this version.')
    source.value = await r.text()
    note.textContent = 'Saving publishes a version to everyone with access. Only run code you trust.'
    source.readOnly = save.disabled = false
    source.focus()
  } catch (e) { note.textContent = e.message }
}

// ---- viewer

async function viewer(id) {
  let a = await api('GET', '/a/' + id)
  let watching, view, versions = [], threads = [], seen = 0, live = false, railOpen = false, railMode = 'comments', anchor = '', here = [], link = '', saving
  let machines = [], chats = [], chatSession = null, chatUnread = 0
  const own = new Set() // versions this page wrote without asking for a reload
  const canEdit = () => a.role === 'edit' || a.role === 'owner'
  const frame = $('iframe', { className: 'frame', sandbox: 'allow-scripts allow-forms allow-modals allow-downloads', allow: 'fullscreen', title: a.title, onload: () => frame.src && fresh === id && (frame.blur(), frame.focus()) }) // once its page is in it, not while it is still blank
  // The title is built once so that a redraw of the bar never interrupts typing in it.
  const title = $('input', { className: 'title', 'aria-label': 'Title', onchange: async () => {
    if (title.value.trim()) await api('PATCH', '/a/' + id, { title: title.value.trim() })
    title.blur()
    drawSide(id)
  } })
  const tools = $('span', { className: 'tools' }), note = $('span'), rail = $('aside', { className: 'rail' })
  const more = $('button', { className: 'quiet icon more', title: 'Menu', onclick: () => more.parentNode.classList.toggle('open'), innerHTML: DOTS })
  fill(main, $('header', { className: 'top' }, toggle(), title, tools, more, note), $('div', { className: 'stage' }, frame, rail))

  const load = async v => {
    view = await api('GET', `/a/${id}/view` + (v ? '?v=' + v : ''))
    seen = view.v
    live = false
    watching = null
    frame.src = view.src
    versions = await api('GET', `/a/${id}/v`)
    drawBar()
  }
  const loadThreads = async () => {
    threads = (await api('GET', `/a/${id}/d/_comments/`)).filter(x => Array.isArray(x.data?.msgs)).sort((x, y) => x.data.resolved - y.data.resolved || (x.time < y.time ? 1 : -1))
    drawBar()
    drawRail()
  }
  const post = msg => frame.contentWindow?.postMessage(msg, '*')

  // In the viewer the page may also write, as far as the viewer's own role allows.
  const bridge = reads(id, () => view, () => a.role)
  Object.assign(bridge.db, {
    set: (p, data) => api('PUT', at(id, 'd', p), data),
    update: (p, data) => api('PATCH', at(id, 'd', p), data),
    delete: p => api('DELETE', at(id, 'd', p)),
  })
  Object.assign(bridge.artifact, {
    write: async (files, opt = {}) => {
      const r = await api('POST', `/a/${id}/v?base=${opt.base ?? seen}`, { files })
      seen = r.version.n
      if (!opt.reload) own.add(seen)
      return { version: seen, files: r.version.files }
    },
    rename: async title => void (await api('PATCH', '/a/' + id, { title: String(title).trim().slice(0, 200) || a.title })),
    live: () => void (live = true),
  })
  const unserve = serve(frame, bridge, m => {
    // A plain page can keep unsaved inputs while a sibling file changes.
    // The signal carries no content. Source or permission changes still reload.
    if (m.canvi === 'watch-files' && !a.type) return void (watching = a.files?.['index.html']?.hash)
    if (m.canvi === 'open' && /^(https?|mailto):/.test(m.url)) return (link = String(m.url).slice(0, 2000)), drawBar()
    if (m.canvi === 'model-chat' && a.type === 'model' && canEdit()) {
      railOpen = true; railMode = 'chat'; chatUnread = 0
      loadChat(); drawBar(); drawRail()
      const box = rail.querySelector('.agent-composer')
      if (box && typeof m.machine === 'string' && m.machine.trim()) {
        const request = 'Check this build against my equipment and materials: ' + m.machine.slice(0, 240) +
          '. Verify the exact variant and usable dimensions from manufacturer documentation. Cite sources, record unknowns and check each part, stock and tolerance in the build guide. Ask before assuming an ambiguous model.'
        box.value = [box.value, request].filter(Boolean).join('\n')
      }
      box?.focus()
    }
    if (m.canvi === 'saved') return saved(m)
    if (m.canvi === 'picked') {
      anchor = m.text
      railOpen = true
      drawRail()
    }
  })

  const events = new EventSource(`/api/events?a=${id}&here`)
  events.onmessage = async e => {
    const ev = JSON.parse(e.data)
    if (ev.type === 'delete') return go('/')
    if (ev.type === 'here') return (here = ev.data.filter(l => l !== me.login)), drawBar()
    if (ev.type === 'doc' && ev.data.path.startsWith('_comments/')) return loadThreads()
    if (ev.type === 'doc' && ev.data.path.startsWith('_chats/')) {
      if (!(railOpen && railMode === 'chat')) { chatUnread++; drawBar() }
      return loadChat(false)
    }
    if (ev.type === 'doc') return post({ canvi: 'event', event: ev })
    const was = a.title
    a = await api('GET', '/a/' + id)
    if (a.title !== was) drawSide(id) // renamed, from here or by its own page
    if (ev.type !== 'version') return drawBar()
    versions = await api('GET', `/a/${id}/v`)
    if (view.v !== view.head) return drawBar() // looking at an old version: leave it alone
    view.head = view.v = a.head
    drawBar()
    if (live) post({ canvi: 'event', event: ev })
    else if (watching && watching === a.files?.['index.html']?.hash && JSON.stringify(a.caps) === JSON.stringify(view.caps)) {
      drawBar()
      post({ canvi: 'files-changed' })
    } else if (!own.has(a.head)) load()
  }
  stop = () => {
    events.close()
    unserve()
  }

  function drawBar() {
    if (!view) return // an event can arrive before the first load has finished
    const old = view.v !== a.head
    document.title = a.title + ' · Canvi'
    const last = versions[0]?.actor?.host
    if (document.activeElement !== title) Object.assign(title, { value: a.title, size: Math.max(4, a.title.length), readOnly: !canEdit() })
    fill(tools,
      $('select', { title: 'Versions', onchange: e => load(+e.target.value === a.head ? 0 : +e.target.value) },
        versions.map(v => $('option', { value: v.n, selected: v.n === view.v, textContent: `v${v.n} · ${ago(v.time)} · ${v.actor?.host || String(v.by).split('@')[0]}${v.msg ? ' · ' + v.msg : ''}` }))),
      old && canEdit() && $('button', { textContent: 'Restore this version', onclick: async () => {
        await api('POST', `/a/${id}/v?base=${a.head}&from=${view.v}&msg=${encodeURIComponent('Restored v' + view.v)}`)
        load()
      } }),
      $('span', { className: 'grow' }),
      here.map(l => $('span', { className: 'who', title: l + ' is here', textContent: l[0].toUpperCase() })),
      last && $('span', { className: 'dim', textContent: 'last published from ' + last }),
      !a.type && !old && canEdit() && $('button', { id: 'page-code', textContent: 'Code', onclick: () => editPage(id, view.v, load) }),
      $('details', { className: 'pop' }, $('summary', { textContent: saving ? 'Saving…' : 'Save' }),
        $('div', { className: 'sheet menu' }, ['PNG', 'PDF', 'Print'].map(k => $('button', { textContent: k, disabled: !!saving, onclick: () => saveAs(k.toLowerCase()) })),
          !a.type && $('a', { href: `/api/a/${id}/f/index.html?v=${view.v}`, download: fileName() + '.html', textContent: 'HTML' }))),
      a.role === 'owner' && filing(a, b => ((a = b), drawBar(), drawSide(id)), a.archived ? 'Archived' : a.folder || 'Move'),
      $('details', { className: 'pop transport' }, $('summary', { textContent: 'Export' }),
        $('div', { className: 'sheet menu' },
          $('button', { textContent: 'Tailnet backup', onclick: backups }),
          (!a.type || ['doc', 'sheet'].includes(a.type)) && $('button', { textContent: 'Static site publishing', onclick: publishSite }))),
        $('button', { className: railOpen && railMode === 'chat' ? 'on' : '', textContent: `Chat ${chatUnread || ''}`, hidden: !canEdit(), onclick: () => { const show = !(railOpen && railMode === 'chat'); railOpen = show; railMode = 'chat'; if (show) { chatUnread = 0; loadChat() }; drawBar(); drawRail() } }),
      $('button', { className: railOpen && railMode === 'comments' ? 'on' : '', textContent: `Comments ${threads.filter(t => !t.data.resolved).length || ''}`, onclick: () => { railOpen = !(railOpen && railMode === 'comments'); railMode = 'comments'; drawBar(); drawRail() } }),
      a.role === 'owner' && $('button', { className: 'go', textContent: 'Share', onclick: share }))
    // A page cannot open links itself. The viewer sees where one leads, then decides.
    fill(note,
      link && $('div', { className: 'linkbar' }, $('span', { className: 'dim', textContent: 'This page links to' }),
        $('a', { href: link, target: '_blank', rel: 'noopener noreferrer', textContent: link, onclick: () => setTimeout(() => ((link = ''), drawBar())) }),
        $('button', { textContent: 'Dismiss', onclick: () => ((link = ''), drawBar()) })))
  }

  // ---- save: the page draws itself as pictures; this side makes the file.
  // A page answers only a question that was asked, and whatever it sends is
  // decoded and drawn again here, so what is saved is a picture and nothing else.
  const fileName = () => a.title.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'canvi'
  const download = (blob, name) => {
    const link = $('a', { href: URL.createObjectURL(blob), download: name })
    document.body.append(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(link.href), 60000)
  }
  function saveAs(kind) {
    post({ canvi: 'save', kind })
    if (kind === 'print') return drawBar()
    clearTimeout(saving?.timer)
    saving = { kind, timer: setTimeout(() => saved({ error: 'the page did not answer' }), 90000) }
    drawBar()
  }
  async function saved(m) {
    if (!saving) return
    const { kind, timer } = saving
    clearTimeout(timer)
    try {
      if (m.error || !Array.isArray(m.pics) || !m.pics.length || !m.pics.every(p => p?.blob instanceof Blob && p.blob.size < 1e8)) throw new Error(String(m.error || 'the page sent no picture').slice(0, 200))
      const pages = []
      for (const p of m.pics.slice(0, 200)) {
        const img = await createImageBitmap(p.blob), c = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height }), g = c.getContext('2d')
        if (kind === 'pdf') (g.fillStyle = '#fff'), g.fillRect(0, 0, c.width, c.height) // a JPEG has no see-through
        g.drawImage(img, 0, 0)
        pages.push({ px: c.width, py: c.height, w: Math.min(Math.max(+p.w || c.width, 16), 16384), blob: await new Promise(ok => c.toBlob(ok, kind === 'pdf' ? 'image/jpeg' : 'image/png', .92)) })
      }
      if (kind === 'pdf') download(pdf(pages), fileName() + '.pdf')
      else pages.forEach((p, i) => download(p.blob, fileName() + (pages.length > 1 ? '-' + (i + 1) : '') + '.png'))
    } catch (e) {
      alert('Could not save this: ' + e.message)
    }
    saving = null
    drawBar()
  }

  // ---- comments: documents in the _comments collection
  const save = (t, data) => api('PUT', `/a/${id}/d/_comments/${t.id}`, data).catch(e => alert(e.message))
  const say = text => ({ by: me.login, text, time: new Date().toISOString() })
  function drawCommentsRail() {
    rail.hidden = !railOpen
    if (!railOpen) return
    const box = $('textarea', { placeholder: 'Add a comment…', rows: 2 })
    fill(rail, 
      $('div', { className: 'thread' },
        anchor && $('blockquote', { textContent: anchor }),
        box,
        $('div', { className: 'row' },
          $('button', { textContent: anchor ? 'Pick again' : 'Point at something', onclick: () => post({ canvi: 'pick' }) }),
          $('span', { className: 'grow' }),
          $('button', { className: 'go', textContent: 'Comment', onclick: async () => {
            if (!box.value.trim()) return
            const tid = Math.random().toString(36).slice(2, 12)
            await save({ id: tid }, { anchor: anchor ? { text: anchor } : undefined, msgs: [say(box.value.trim())], resolved: false })
            anchor = ''
          } }))),
      threads.map(t => {
        const d = t.data, reply = $('input', { placeholder: 'Reply…' })
        const state = { requested: 'Waiting for the agent’s machine', delivered: 'Sent to the agent', failed: 'The agent’s machine could not deliver this. Send it again.' }[d.agent]
        return $('div', { className: 'thread' + (d.resolved ? ' done' : '') },
          d.anchor?.text && $('blockquote', { textContent: d.anchor.text, title: 'Show in page', onclick: () => post({ canvi: 'show', text: d.anchor.text }) }),
          d.msgs.map(m => $('p', {}, $('b', { textContent: (m.agent ? 'Agent via ' : '') + String(m.by).split('@')[0] + ' ' }), String(m.text))),
          state && $('span', { className: 'dim', textContent: state }),
          !d.resolved && $('div', { className: 'row' }, reply,
            $('button', { textContent: 'Reply', onclick: () => reply.value.trim() && save(t, { ...d, msgs: [...d.msgs, say(reply.value.trim())] }) })),
          $('div', { className: 'row' },
            $('button', { textContent: d.resolved ? 'Reopen' : 'Resolve', onclick: () => save(t, { ...d, resolved: !d.resolved }) }),
            $('span', { className: 'grow' }),
            !d.resolved && canEdit() && $('button', { className: 'go', textContent: 'Send to agent', disabled: !a.subs?.at(-1)?.by, title: a.subs?.at(-1)?.by ? '' : 'No agent session has published this artifact', onclick: () => save(t, { ...d, agent: 'requested' }) })))
      }))
  }

  // ---- machine chat: persistent owner-private sessions on the artifact
  const closeRail = () => { railOpen = false; drawBar(); drawRail() }
  async function loadChat(pickLatest = false) {
    if (!canEdit()) return
    ;[machines, chats] = await Promise.all([api('GET', '/machines'), api('GET', `/a/${id}/chat/`).catch(e => (e.status === 403 ? [] : Promise.reject(e)))])
    chats.sort((a, b) => b.time.localeCompare(a.time))
    if (pickLatest && (!chatSession || !chats.some(t => t.id === chatSession))) chatSession = chats[0]?.id || null
    drawBar(); drawRail()
  }
  function drawRail() {
    rail.hidden = !railOpen
    rail.classList.toggle('chat', railMode === 'chat')
    if (!railOpen) return
    if (railMode === 'comments') return drawCommentsRail()
    const had = rail.querySelector('.agent-composer')?.value || ''
    const current = chats.find(t => t.id === chatSession)
    const box = $('textarea', { className: 'agent-composer', placeholder: current ? 'Ask this machine…' : 'What should your agent do?', rows: 3, disabled: !current && !machines.length })
    box.value = had
    const send = async () => {
      const text = box.value.trim()
      if (!text) return
      const now = new Date().toISOString()
      try {
        if (current) {
          await api('PUT', `/a/${id}/d/_chats/${current.id}`, { ...current.data, agent: 'requested', error: '', msgs: [...current.data.msgs, { by: me.login, text, time: now }] })
          chatSession = current.id
        } else {
          const host = rail.querySelector('.machine-select')?.value
          if (!host) return
          const sid = Math.random().toString(36).slice(2, 12)
          const title = text.replace(/\s+/g, ' ').slice(0, 80)
          await api('PUT', `/a/${id}/d/_chats/${sid}`, { host, owner: me.login, title, agent: 'requested', msgs: [{ by: me.login, text, time: now }] })
          chatSession = sid
        }
        box.value = ''
        chatUnread = 0
        await loadChat()
      } catch (e) { alert('Could not send: ' + e.message) }
    }
    box.onkeydown = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send() } }
    const session = current?.data
    const state = { requested: `Waiting for ${session?.host || 'the machine'}`, delivered: `Connected to ${session?.host}`, failed: 'Delivery failed' }[session?.agent]
    fill(rail,
      $('div', { className: 'rail-head' }, $('div', {}, $('b', { textContent: 'Agent chat' }), $('span', { className: 'dim', textContent: current ? (session.thread ? 'Dedicated session · ready for another prompt' : 'Starting a dedicated T3 session') : 'A new session on one of your machines' })), $('button', { className: 'quiet icon', title: 'Close chat', textContent: '×', onclick: closeRail })),
      $('div', { className: 'chat-switch' },
        $('select', { 'aria-label': 'Chat session', onchange: e => { chatSession = e.target.value || null; drawRail() } },
          $('option', { value: '', textContent: 'New chat…', selected: !current }),
          chats.map(t => $('option', { value: t.id, textContent: t.data.title, selected: t.id === chatSession }))),
        $('span', { className: 'dim', textContent: machines.length ? `${machines.length} online` : 'No machines online', title: machines.map(m => m.host).join(', ') })),
      current && $('div', { className: 'chat-history' }, session.msgs.map(m => $('div', { className: 'chat-msg' + (m.agent ? ' agent' : '') },
        $('div', { className: 'chat-by', textContent: m.agent ? 'Agent' : 'You', title: m.time }),
        $('div', { className: 'chat-text', textContent: m.text }))),
        state && $('div', { className: 'chat-status' + (session.agent === 'failed' ? ' error' : ''), textContent: state }),
        session.error && $('div', { className: 'chat-error', textContent: session.error }),
        session.agent === 'failed' && $('button', { textContent: 'Try delivery again', onclick: () => api('PUT', `/a/${id}/d/_chats/${current.id}`, { ...session, agent: 'requested', error: '' }).then(() => loadChat()) })),
      !current && $('div', { className: 'chat-new' },
        $('label', { textContent: 'Machine' }),
        $('select', { className: 'machine-select', 'aria-label': 'Machine' }, machines.map(m => $('option', { value: m.host, textContent: m.host }))),
        !machines.length && $('p', { className: 'dim', textContent: 'No online machines. Run `canvi node --project DIR` on a machine with T3 to make it available.' }),
        $('p', { className: 'dim', textContent: 'This starts a dedicated T3 thread on the selected machine. Your prompt and its replies stay on this artifact.' })),
      $('div', { className: 'chat-compose' }, box,
        $('div', { className: 'row' }, $('span', { className: 'dim grow', textContent: 'Ctrl/⌘ + Enter to send' }), $('button', { className: 'go', textContent: current ? 'Send to ' + session.host : 'Start chat', disabled: !current && !machines.length, onclick: send }))))
  }

  // ---- static site publishing: export here, deploy explicitly with your own credentials
  function publishSite() {
    const dlg = $('dialog', { className: 'dialog transport-dialog' })
    const typed = a.type === 'doc' || a.type === 'sheet'
    fill(dlg,
      $('h3', { textContent: 'Publish a static site' }),
      $('p', { textContent: typed ? `This exports ${a.type === 'doc' ? 'the document and its media' : 'the current sheet and formulas'} as a read-only site, with no Canvi API or login required.` : 'Download the exact files of this page, ready for any static host.' }),
      $('a', { className: 'go download-site', href: `/api/a/${id}/site.zip?v=${view.v}`, download: `${fileName()}-v${view.v}.zip`, textContent: `Download site.zip · v${view.v}` }),
      $('h4', { textContent: 'GitHub Pages' }),
      $('p', { className: 'dim', textContent: 'With gh authenticated on your machine. Only the chosen Pages branch is updated; nothing is force-pushed.' }),
      commandRow(`canvi site github ${id} --repo OWNER/REPO`, 'Publish this artifact with your GitHub account'),
      $('h4', { textContent: 'Cloudflare Pages' }),
      commandRow(`canvi site export ${id} --dir site`, 'Download this static site into a folder'),
      commandRow('npx wrangler pages deploy site --project-name PROJECT', 'Deploy the exported folder with your Cloudflare account'),
      $('h4', { textContent: 'Netlify or another host' }),
      $('p', { className: 'dim', textContent: 'Unzip the download and drop the folder on Netlify Drop, or serve it with any static web server. Version history and agent chat remain in Canvi.' }),
      $('div', { className: 'row' }, $('span', { className: 'grow' }), $('button', { textContent: 'Done', onclick: () => dlg.close() })))
    dlg.addEventListener('close', () => dlg.remove())
    document.body.append(dlg)
    dlg.showModal()
  }

  // ---- sharing: the owner sets tailnet-wide access and per-person roles
  function share() {
    const dlg = $('dialog', { className: 'dialog' })
    const patch = async body => ((a = await api('PATCH', '/a/' + id, body)), draw())
    const roles = (value, onchange) => $('select', { onchange }, ['view', 'comment', 'interact', 'edit'].map(r => $('option', { value: r, textContent: r, selected: r === value })))
    const draw = () => {
      const who = $('input', { placeholder: 'tailnet login (email)' }), as = roles('view')
      fill(dlg, 
        $('h3', { textContent: `Share “${a.title}”` }),
        $('label', { className: 'row' }, 'Everyone on the tailnet', $('span', { className: 'grow' }),
          $('select', { onchange: e => patch({ access: e.target.value }) },
            $('option', { value: 'private', textContent: 'no access', selected: a.access === 'private' }),
            $('option', { value: 'tailnet', textContent: 'can view', selected: a.access === 'tailnet' }))),
        $('div', { className: 'row' }, $('span', { className: 'hush', textContent: a.owner }), $('span', { className: 'grow' }), $('span', { className: 'dim', textContent: 'owner' })),
        Object.entries(a.grants || {}).map(([login, r]) => $('div', { className: 'row' }, $('span', { className: 'hush', textContent: login }), $('span', { className: 'grow' }),
          roles(r, e => patch({ grants: { [login]: e.target.value } })),
          $('button', { textContent: 'Remove', onclick: () => patch({ grants: { [login]: null } }) }))),
        $('div', { className: 'row' }, who, as, $('button', { className: 'go', textContent: 'Add', onclick: () => who.value.trim() && patch({ grants: { [who.value.trim()]: as.value } }) })),
        $('div', { className: 'row' }, $('input', { className: 'hush', value: a.url, readOnly: true }), $('button', { textContent: 'Copy link', onclick: () => navigator.clipboard?.writeText(a.url) })),
        $('div', { className: 'row' }, $('span', { className: 'grow' }), $('button', { textContent: 'Done', onclick: () => dlg.close() })))
    }
    draw()
    dlg.addEventListener('close', () => (dlg.remove(), drawBar()))
    document.body.append(dlg)
    dlg.showModal()
  }

  await load()
  await loadThreads()
  canEdit() && await loadChat(true)
}
