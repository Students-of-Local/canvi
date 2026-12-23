// Import geometry only. Every result goes through the same STL checks and
// versioned write as a native upload. No package filename becomes a disk path.
(() => {
  const maxBytes = 16 * 2 ** 20, maxFaces = 160000
  const decoder = new TextDecoder('utf-8', { fatal: true }), encoder = new TextEncoder()
  const core = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02'
  const start = 'http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel'
  const check = (ok, message = 'Invalid or unsupported 3MF or OBJ geometry.') => { if (!ok) throw Error(message) }
  const number = s => {
    check(typeof s === 'string' && s.length <= 64 && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/.test(s) && Number.isFinite(+s))
    return +s
  }
  const coordinate = x => {
    check(Math.abs(x) <= 1e9, 'A vertex is outside the supported coordinate range.')
    return x
  }
  const cross = (a, b) => a.map((_, i) => a[(i+1)%3] * b[(i+2)%3] - a[(i+2)%3] * b[(i+1)%3])
  const sub = (a, b) => a.map((x, i) => x - b[i])
  const dot = (a, b) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2]
  function stl(name, vertices, faces) {
    check(faces.length && faces.length <= maxFaces)
    // Check each edge at its own scale. An unrelated or unused vertex
    // must not let a small feature disappear in single-precision STL.
    const exact = faces.some(face => face.some((index, i) => {
      const a = vertices[index], b = vertices[face[(i + 1) % 3]]
      check(a && b)
      return a.some((x, d) => {
        const delta = x - b[d]
        return Math.abs(Math.fround(x) - Math.fround(b[d]) - delta) > Math.abs(delta) * 1e-7
      })
    }))
    const lines = [], data = new DataView(new ArrayBuffer(84 + faces.length * 50))
    data.setUint32(80, faces.length, true)
    faces.forEach(([i, j, k], n) => {
      const a = vertices[i], b = vertices[j], c = vertices[k]
      check(a && b && c)
      const normal = cross(sub(b, a), sub(c, a)), length = Math.hypot(...normal)
      check(length > 0 && Number.isFinite(length), 'A triangle has no area.')
      if (exact) {
        lines.push('facet normal 0 0 0 outer loop vertex ' + a.join(' ') + ' vertex ' + b.join(' ') + ' vertex ' + c.join(' ') + ' endloop endfacet')
        return
      }
      const row = [...normal.map(x => x / length), ...a, ...b, ...c]
      row.forEach((x, d) => data.setFloat32(84 + n * 50 + d * 4, x, true))
    })
    const bytes = exact ? ['solid part\n', lines.join('\n'), '\nendsolid part'] : [data]
    return { name, blob: new Blob(bytes, { type: 'model/stl' }) }
  }

  // The same triangles drive the draft preview and the downloadable part.
  window.extrude = (name, outline, z, height) => {
    const n = outline.length, faces = []
    const vertices = [z, z + height].flatMap(h => outline.map(([x, y]) => [x, y, h]))
    for (let i = 1; i < n - 1; i++) faces.push([0, i+1, i], [n, n+i, n+i+1])
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n
      faces.push([i, j, j+n], [i, j+n, i+n])
    }
    return {
      v: Float64Array.from(faces.flatMap(face => face.flatMap(i => vertices[i]))),
      file: () => new File([stl(name, vertices, faces).blob], name + '.stl'),
    }
  }

  function obj(text, name) {
    const vertices = [], faces = [], counts = [0, 0, 0]
    for (const [line] of text.matchAll(/[^\r\n]+/g)) {
      check(line.length < 16384)
      const [kind, ...fields] = line.split('#', 1)[0].trim().split(/\s+/)
      if (!kind || ['o', 'g', 's', 'mtllib', 'usemtl'].includes(kind)) continue
      if (kind !== 'f') {
        const i = ['v', 'vt', 'vn'].indexOf(kind)
        if (i === 0 && fields.length === 4) check(number(fields.pop()) === 1)
        check(i >= 0 && ++counts[i] <= 3 * maxFaces && fields.length <= 3 && fields.length >= (i === 1 ? 1 : 3))
        const xyz = fields.map(number)
        if (!i) vertices.push(xyz.map(coordinate))
        continue
      }
      check(fields.length >= 3 && fields.length <= 64 && faces.length + fields.length - 2 <= maxFaces)
      const polygon = fields.map(field => {
        const refs = field.split('/')
        check(refs.length <= 3 && refs[0] && refs.at(-1))
        return refs.map((ref, i) => {
          if (!ref && i === 1) return
          const index = +ref < 0 ? counts[i] + +ref : +ref - 1
          check(/^-?\d+$/.test(ref) && index >= 0 && index < counts[i], 'Invalid OBJ index.')
          return index
        })[0]
      })
      // Fan triangulation is only valid for the supported simple convex faces.
      if (polygon.length > 3) {
        const v = polygon.map(i => vertices[i]), normal = cross(sub(v[1], v[0]), sub(v[2], v[0]))
        v.forEach((a, i) => {
          const edge = sub(v[(i + 1) % v.length], a)
          check(Math.abs(dot(normal, sub(a, v[0]))) <= 1e-6 * Math.hypot(...normal) * Math.hypot(...sub(a, v[0])))
          check(v.every(p => dot(normal, cross(edge, sub(p, a))) >= 0), 'Triangulate nonconvex OBJ faces before importing.')
        })
      }
      for (let i = 2; i < polygon.length; i++) faces.push([polygon[0], polygon[i-1], polygon[i]])
    }
    return [stl(name, vertices, faces)]
  }

  const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let i = 0; i < 8; i++) n = n >>> 1 ^ (n & 1 ? 0xedb88320 : 0)
    return n
  })
  function crc(bytes) {
    let n = -1
    for (const byte of bytes) n = n >>> 8 ^ crcTable[(n ^ byte) & 255]
    return ~n >>> 0
  }

  // Use the ZIP directory, including archives with data descriptors. Inflate
  // only the two required parts and enforce the declared size while streaming.
  async function unpack(bytes) {
    const data = new DataView(bytes.buffer), u16 = i => data.getUint16(i, true), u32 = i => data.getUint32(i, true)
    let end = bytes.length - 22
    while (end >= 0 && end >= bytes.length - 65557 && (u32(end) !== 0x06054b50 || end + 22 + u16(end+20) !== bytes.length)) end--
    check(end >= 0 && end >= bytes.length - 65557 && u32(end) === 0x06054b50 && !u32(end+4))
    const count = u16(end+10), directory = u32(end+16), entries = new Map()
    check(count <= 256 && count === u16(end+8) && directory + u32(end+12) === end)
    let p = directory, expanded = 0
    for (let i = 0; i < count; i++) {
      check(p + 46 <= end && u32(p) === 0x02014b50 && !(u16(p+8) & 1))
      const length = u16(p+28), name = decoder.decode(bytes.subarray(p+46, p+46+length))
      const size = u32(p+24), packed = u32(p+20), method = u16(p+10), local = u32(p+42)
      check(!entries.has(name) && (expanded += size) <= 2 * maxBytes && (method === 0 || method === 8))
      check(local + 30 <= directory && u32(local) === 0x04034b50 && u16(local+8) === method && u16(local+26) === length)
      const offset = local + 30 + length + u16(local+28)
      check(offset + packed <= directory && decoder.decode(bytes.subarray(local+30, local+30+length)) === name)
      entries.set(name, { size, method, packed, offset, checksum: u32(p+16) })
      p += 46 + length + u16(p+30) + u16(p+32)
    }
    check(p === end && entries.has('[Content_Types].xml') && [...entries.keys()].filter(k => /\.model$/i.test(k)).length === 1,
      'Choose a single-model 3MF package with local components.')
    async function xml(name, limit) {
      const entry = entries.get(name)
      check(entry && entry.size <= limit)
      const { offset, packed, size, method, checksum } = entry
      let raw = bytes.subarray(offset, offset + packed)
      if (method === 8) {
        const reader = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader()
        raw = new Uint8Array(size)
        let used = 0
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            check(used + value.length <= size)
            raw.set(value, used); used += value.length
          }
          check(used === size)
        } finally { await reader.cancel() }
      }
      check(raw.length === size && crc(raw) === checksum, 'Corrupt 3MF data.')
      const text = decoder.decode(raw)
      check(!/<!DOCTYPE|<!ENTITY/i.test(text))
      let tags = 0
      for (let i = text.indexOf('<'); i !== -1; i = text.indexOf('<', i+1)) check(++tags <= 350000)
      const root = new DOMParser().parseFromString(text, 'application/xml').documentElement
      check(root && !root.getElementsByTagName('parsererror').length)
      return root
    }
    const rels = await xml('_rels/.rels', 65536)
    check(rels.localName === 'Relationships' && rels.namespaceURI === 'http://schemas.openxmlformats.org/package/2006/relationships')
    const targets = [...rels.children].filter(r => r.namespaceURI === rels.namespaceURI && r.localName === 'Relationship' && r.getAttribute('Type') === start)
    check(targets.length === 1 && (targets[0].getAttribute('TargetMode') ?? 'Internal') === 'Internal')
    const path = targets[0].getAttribute('Target')?.replace(/^\//, '')
    check(path && /\.model$/i.test(path) && !path.split('/').some(s => !s || s === '..' || s === '.'))
    return xml(path, maxBytes)
  }

  function model(root, name) {
    check(root.localName === 'model' && root.namespaceURI === core && !root.getAttribute('requiredextensions'),
      'Use a core 3MF model without required extensions.')
    const unit = root.getAttribute('unit') ?? 'millimeter'
    const scale = new Map([['micron', .001], ['millimeter', 1], ['centimeter', 10], ['inch', 25.4], ['foot', 304.8], ['meter', 1000]]).get(unit)
    check(scale)
    const children = (node, tag) => [...node.children].filter(c => c.localName === tag && c.namespaceURI === core)
    const one = (node, tag) => {
      const found = children(node, tag)
      check(found.length === 1)
      return found[0]
    }
    const index = (node, key) => {
      const s = node.getAttribute(key)
      check(s && s.length <= 16 && /^\d+$/.test(s) && +s < 2 ** 31)
      return +s
    }
    const objects = new Map(), ancestors = new Set(), output = []
    for (const obj of children(one(root, 'resources'), 'object')) {
      const id = index(obj, 'id')
      check(id && !objects.has(id) && objects.size < 2048 && obj.childElementCount <= 256)
      objects.set(id, obj)
    }
    // 3MF uses row vectors, with translation in row four. Apply each local
    // placement before its parent, and the package's unit conversion last.
    const transform = ([x,y,z], m, translate) => [0,1,2].map(i => x*m[i] + y*m[i+3] + z*m[i+6] + (translate ? m[i+9] : 0))
    let work = 0, triangles = 0, vertices = 0
    function visit(ref, parent, depth) {
      check(++work <= 2048 && depth <= 32 && ref.attributes.length <= 256 && ![...ref.attributes].some(a => a.localName === 'path'))
      const id = index(ref, 'objectid'), obj = objects.get(id)
      check(obj && !ancestors.has(id) && obj.getAttribute('type') !== 'other')
      let m = parent
      if (ref.hasAttribute('transform')) {
        const s = ref.getAttribute('transform')
        check(s.length <= 1024)
        const t = s.trim().split(/\s+/).map(number)
        check(t.length === 12)
        m = [0,3,6,9].flatMap(i => transform(t.slice(i, i+3), parent, i === 9))
      }
      const components = children(obj, 'components')
      if (components.length) {
        check(components.length === 1 && !children(obj, 'mesh').length)
        check(components[0].childElementCount <= 48, 'Use at most 48 component references per 3MF object.')
        const refs = children(components[0], 'component')
        check(refs.length && refs.length === components[0].childElementCount)
        ancestors.add(id)
        for (const c of refs) visit(c, m, depth + 1)
        ancestors.delete(id)
        return
      }
      const mesh = one(obj, 'mesh'), v = one(mesh, 'vertices'), t = one(mesh, 'triangles')
      check(output.length < 48 && (triangles += t.childElementCount) <= maxFaces && (vertices += v.childElementCount) <= maxFaces * 3,
        'Use at most 48 parts and 160,000 triangles in a 3MF file.')
      const det = dot(m, cross(m.slice(3,6), m.slice(6,9)))
      check(Number.isFinite(det) && det !== 0)
      const points = children(v, 'vertex').map(node => transform(['x','y','z'].map(k => number(node.getAttribute(k))), m, true).map(coordinate))
      const order = det < 0 ? ['v1','v3','v2'] : ['v1','v2','v3']
      const faces = children(t, 'triangle').map(node => order.map(k => index(node, k)))
      check(points.length === v.childElementCount && faces.length === t.childElementCount)
      output.push(stl(obj.getAttribute('name')?.trim() || name + ' ' + id, points, faces))
    }
    const build = one(root, 'build')
    check(build.childElementCount <= 48)
    const items = children(build, 'item')
    check(items.length === build.childElementCount)
    for (const item of items) {
      check(['1', 'true'].includes(item.getAttribute('printable') ?? 'true'), 'Remove nonprintable items before importing 3MF.')
      visit(item, [scale,0,0, 0,scale,0, 0,0,scale, 0,0,0], 0)
    }
    check(output.length)
    return output
  }

  window.importMesh = async file => {
    check(file.size <= maxBytes, 'Use an OBJ or 3MF of 16 MiB or less.')
    const bytes = new Uint8Array(await file.arrayBuffer()), name = file.name.slice(0, -4)
    if (/\.obj$/i.test(file.name)) return obj(decoder.decode(bytes), name)
    check(/\.3mf$/i.test(file.name), 'Choose STL, OBJ or 3MF files.')
    return model(await unpack(bytes), name)
  }

  // A small, stored ZIP with fixed ASCII paths. Directory and local records
  // carry the same CRC and sizes, so readers need no data descriptors.
  function zip(files, type = 'model/3mf') {
    const local = [], directory = []
    let offset = 0, length = 0
    for (const [path, text] of Object.entries(files)) {
      const bytes = typeof text === 'string' ? encoder.encode(text) : text, name = encoder.encode(path)
      const header = new DataView(new ArrayBuffer(30)), entry = new DataView(new ArrayBuffer(46))
      header.setUint32(0, 0x04034b50, true)
      header.setUint16(4, 20, true)
      header.setUint16(12, 33, true)
      header.setUint32(14, crc(bytes), true)
      for (const i of [18,22]) header.setUint32(i, bytes.length, true)
      header.setUint16(26, name.length, true)
      entry.setUint32(0, 0x02014b50, true)
      entry.setUint16(4, 20, true)
      new Uint8Array(entry.buffer, 6, 26).set(new Uint8Array(header.buffer, 4))
      entry.setUint32(42, offset, true)
      local.push(header, name, bytes); directory.push(entry, name)
      offset += 30 + name.length + bytes.length
      length += 46 + name.length
    }
    const end = new DataView(new ArrayBuffer(22))
    end.setUint32(0, 0x06054b50, true)
    for (const i of [8,10]) end.setUint16(i, directory.length / 2, true)
    end.setUint32(12, length, true)
    end.setUint32(16, offset, true)
    return new Blob([...local, ...directory, end], { type })
  }

  window.partArchive = (p, notes) => zip({
    [p.cad || p.file]: new Uint8Array(p.stepBytes || p.bytes), ...p.attachments, 'notes.txt': notes,
  }, 'application/zip')

  window.export3MF = async parts => {
    const objects = [], build = []
    let count = 0, nodes = 0
    for (const { v, name } of parts) {
      check((count += v.length / 9) <= maxFaces, 'Simplify to 160,000 triangles or fewer for 3MF export.')
      const id = objects.length + 1, indices = new Map(), points = [], faces = []
      function vertex(i) {
        const x = v[i], y = v[i+1], z = v[i+2], key = [x,y,z].join(',')
        if (!indices.has(key)) {
          indices.set(key, points.length)
          points.push('<vertex x="' + x + '" y="' + y + '" z="' + z + '"/>')
        }
        return indices.get(key)
      }
      for (let i = 0; i < v.length; i += 9) {
        faces.push('<triangle v1="' + vertex(i) + '" v2="' + vertex(i+3) + '" v3="' + vertex(i+6) + '"/>')
      }
      check((nodes += points.length + faces.length) <= 349000, 'Simplify the mesh before exporting 3MF.')
      const label = name.replace(/[\x00-\x1f\ufffe\uffff]/g, ' ').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
      objects.push('<object id="' + id + '" name="' + label + '"><mesh><vertices>' + points.join('') + '</vertices><triangles>' + faces.join('') + '</triangles></mesh></object>')
      build.push('<item objectid="' + id + '"/>')
    }
    const file = zip({
      '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>',
      '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="' + start + '"/></Relationships>',
      '3D/3dmodel.model': '<model xmlns="' + core + '" unit="millimeter" xml:lang="en-US"><resources>' + objects.join('') + '</resources><build>' + build.join('') + '</build></model>'
    })
    check(file.size <= maxBytes, 'Simplify the mesh to export a 3MF of 16 MiB or less.')
    return file
  }
})()
