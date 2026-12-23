(async () => {
  const $ = s => document.querySelector(s), el = (tag, textContent) => Object.assign(document.createElement(tag), { textContent })
  const [art, user] = await Promise.all(['artifact', 'user'].map(name => canvi.use(name)))
  if (!art) return void ($('#alert').textContent = 'Open this dataset in Canvi.')
  const info = await art.info(), path = 'project/data.json', limit = 8 << 20, pageSize = 50
  const can = !location.search && info.viewed === info.version && (await user.me()).canEdit
  let version = info.viewed, columns, rows, numeric, matches, sort, order, page
  const check = (ok, message) => { if (!ok) throw new Error(message) }
  const size = (n, m) => check(n <= 50000 && m <= 100 && n * m <= 500000, 'Use up to 50,000 rows, 100 columns and 500,000 cells.')
  // Read records, including embedded newlines and doubled quotes. Stop as soon
  // as the table exceeds its budget, even if the first record is malformed.
  function csv(text) {
    const table = []
    let row = [], i = 0
    while (i < text.length) {
      let value = ''
      if (text[i] === '"') {
        do {
          const end = text.indexOf('"', ++i)
          check(end >= 0, 'Close the quoted field in row ' + (table.length + 1) + '.')
          value += text.slice(i, end)
          i = end + 1
          if (text[i] === '"') value += '"'
        } while (text[i] === '"')
      } else {
        const start = i
        while (i < text.length && !/[",\r\n]/.test(text[i])) i++
        value = text.slice(start, i)
      }
      row.push(value)
      size(table.length, row.length)
      const sep = text[i++]
      if (sep === ',' && i < text.length) continue
      if (sep === ',') row.push('')
      else check(!sep || sep === '\r' || sep === '\n', 'Check the quotes in row ' + (table.length + 1) + '.')
      if (sep === '\r' && text[i] === '\n') i++
      check(!table.length || row.length === table[0].length, 'Check the column count in row ' + (table.length + 1) + '.')
      table.push(row)
      row = []
    }
    return table
  }
  function parse(text, fromCSV) {
    const data = fromCSV ? csv(text) : JSON.parse(text)
    check(Array.isArray(data) && data.length, 'Provide a table or an array of records.')
    let names, records
    if (Array.isArray(data[0])) {
      size(data.length - 1, data[0].length)
      names = data[0]
      records = data.slice(1)
    } else {
      size(data.length, 0)
      const keys = new Set()
      for (const row of data) {
        check(row && typeof row === 'object' && !Array.isArray(row), 'Use an array of flat records.')
        for (const k of Object.keys(row)) size(data.length, keys.add(k).size)
      }
      names = [...keys]
      records = data.map(r => names.map(k => Object.hasOwn(r, k) ? r[k] : null))
    }
    size(records.length, names.length)
    check(records.length && names.length, 'Add column names and at least one row.')
    check(names.every(s => typeof s === 'string' && s.trim() && s.length <= 256) && new Set(names).size === names.length, 'Use unique, nonempty column names up to 256 characters.')
    for (const row of records) {
      check(Array.isArray(row) && row.length === names.length, 'Each row needs one value per column.')
      for (const v of row) check(v == null || typeof v === 'string' && v.length <= 16384 || typeof v === 'boolean' || Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)), 'Use short text, booleans or finite numbers. Quote long identifiers.')
    }
    return { names, records }
  }
  const blank = v => v == null || String(v).trim() === ''
  const number = v => /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(String(v).trim()) && Math.abs(+v) <= Number.MAX_SAFE_INTEGER
  const fmt = n => (+n.toPrecision(5)).toString()
  function summarize() {
    const i = $('#measure').selectedIndex
    const values = matches.map(r => r[i]).filter(v => !blank(v))
    const stat = (label, value) => {
      const block = el('div', '')
      block.append(el('small', label), el('strong', value))
      return block
    }
    $('figure').hidden = !numeric[i] || !values.length
    $('#groups').hidden = numeric[i] || !values.length
    if ($('figure').hidden) {
      const counts = new Map()
      for (const v of values) counts.set(v, (counts.get(v) || 0) + 1)
      $('#groups').replaceChildren(...[...counts].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([v, n]) => {
        const bar = el('div', '')
        bar.style.background = 'linear-gradient(to right, var(--line) ' + n / values.length * 100 + '%, var(--surface) 0)'
        bar.append(el('span', v), el('strong', n))
        bar.title = v
        return bar
      }))
      return $('#stats').replaceChildren(stat('Unique', counts.size), stat('Blank', matches.length - values.length))
    }
    // Neumaier summation retains low-order terms when large values cancel.
    let min = Infinity, max = -Infinity, sum = 0, correction = 0
    for (const v of values) {
      const x = +v, next = sum + x
      min = Math.min(min, x); max = Math.max(max, x)
      correction += Math.abs(sum) >= Math.abs(x) ? (sum - next) + x : (x - next) + sum
      sum = next
    }
    const mean = (sum + correction) / values.length
    $('#stats').replaceChildren(stat('Mean', fmt(mean)), stat('Values', values.length), stat('Blank', matches.length - values.length))
    const bins = Array(min === max ? 1 : 24).fill(0)
    for (const v of values) bins[min === max ? 0 : Math.min(23, Math.floor((+v - min) / (max - min) * 24))]++
    const peak = Math.max(...bins)
    $('#bars').replaceChildren(...bins.map((n, j) => {
      const bar = el('i', ''), at = k => fmt(min + (max - min) * (k / bins.length))
      bar.style.height = n * 100 / peak + '%'
      bar.title = at(j) + ' to ' + at(j + 1) + ' · ' + n + ' rows'
      return bar
    }))
    $('#bars').ariaLabel = 'Distribution of ' + columns[i] + ' from ' + fmt(min) + ' to ' + fmt(max)
    $('figcaption').replaceChildren(el('span', fmt(min)), el('span', fmt(max)))
  }
  function render() {
    const start = page * pageSize, end = Math.min(start + pageSize, matches.length)
    const tr = el('tr', '')
    columns.forEach((name, i) => {
      const th = el('th', ''), button = el('button', name + (sort !== i ? '' : order > 0 ? ' ↑' : ' ↓'))
      if (numeric[i]) th.className = 'number'
      if (sort === i) th.ariaSort = order > 0 ? 'ascending' : 'descending'
      button.title = 'Sort by ' + name
      button.onclick = () => { order = sort === i ? -order : 1; sort = i; $('#measure').selectedIndex = i; filter() }
      th.append(button)
      tr.append(th)
    })
    $('thead').replaceChildren(tr)
    $('tbody').replaceChildren(...matches.slice(start, end).map(row => {
      const tr = el('tr', '')
      row.forEach((v, i) => {
        const td = el('td', v ?? '')
        if (numeric[i]) td.className = 'number'
        td.title = td.textContent
        tr.append(td)
      })
      return tr
    }))
    $('main').scrollTop = 0
    $('#count').textContent = matches.length ? (start + 1) + ' to ' + end + ' of ' + matches.length + ' rows' : 'No matching rows'
    $('#prev').disabled = !page
    $('#next').disabled = end === matches.length
    $('#export').disabled = !matches.length
  }
  function filter() {
    page = 0
    const q = $('#query').value.toLowerCase()
    matches = q ? rows.filter(row => row.some(v => String(v ?? '').toLowerCase().includes(q))) : rows.slice()
    if (sort >= 0) matches.sort((a, b) => {
      const x = a[sort], y = b[sort]
      if (blank(x) || blank(y)) return blank(x) - blank(y)
      return order * (numeric[sort] ? +x - +y : String(x).localeCompare(String(y)))
    })
    summarize()
    render()
  }
  function show({ names, records }) {
    columns = names; rows = records; sort = -1
    numeric = names.map((_, i) => rows.some(r => !blank(r[i])) && rows.every(r => blank(r[i]) || number(r[i])))
    $('#measure').replaceChildren(...names.map(name => new Option(name)))
    $('#measure').selectedIndex = Math.max(0, numeric.indexOf(true))
    $('#query').value = ''
    $('#empty').hidden = true
    for (const tag of ['header', 'section', 'main', 'footer']) $(tag).hidden = false
    filter()
  }
  $('#measure').onchange = summarize
  $('#query').oninput = filter
  $('#prev').onclick = () => { page--; render() }
  $('#next').onclick = () => { page++; render() }
  $('#export').onclick = () => {
    const quote = v => {
      let text = String(v ?? '')
      if (/^[\s\x00-\x1f]*[=+@＝＋－＠-]/.test(text) && !number(text)) text = "'" + text
      return '"' + text.replaceAll('"', '""') + '"'
    }
    const lines = [columns, ...matches].map(row => row.map(quote).join(',') + '\r\n')
    const url = URL.createObjectURL(new Blob(lines, { type: 'text/csv;charset=utf-8' }))
    Object.assign(el('a', ''), { href: url, download: 'selection.csv' }).click()
    setTimeout(() => URL.revokeObjectURL(url), 10000)
  }
  const decode = async file => {
    check(file.size <= limit, 'Use a file under 8 MiB.')
    return new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
  }
  if (can) {
    $('#import').onclick = $('#replace').onclick = () => $('#file').click()
    $('#file').onchange = async () => {
      const file = $('#file').files[0]
      if (!file) return
      $('#file').value = ''
      $('#import').disabled = $('#replace').disabled = true
      try {
        check(/\.(json|csv)$/i.test(file.name), 'Choose a CSV or JSON file.')
        const table = parse(await decode(file), /\.csv$/i.test(file.name))
        const text = JSON.stringify([table.names, ...table.records])
        check(new Blob([text]).size <= limit, 'The converted table exceeds 8 MiB.')
        version = (await art.write({ [path]: text }, { base: version })).version
        $('#alert').textContent = ''
        show(table)
      } catch (e) {
        $('#alert').textContent = e.code === 'conflict' ? 'Newer data is available. Reload before replacing it.' : e.message
      } finally { $('#import').disabled = $('#replace').disabled = false }
    }
  }
  try {
    const r = await fetch(path)
    if (r.ok) {
      const reader = r.body.getReader(), chunks = []
      let size = 0
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        if ((size += value.length) > limit) {
          await reader.cancel()
          throw Error('Use a file under 8 MiB.')
        }
        chunks.push(value)
      }
      show(parse(await decode(new Blob(chunks))))
    }
    else check(r.status === 404, 'Could not load the table. Reload to try again.')
  } finally { $('#import').hidden = $('#replace').hidden = !can }
})().catch(e => { document.querySelector('#alert').textContent = e.message })
