// A scale figure in the setting. Local X points down the path, Z is up.
// Use distance along the path to keep the stride independent of playback rate.
function person(p, fraction, scale) {
  const t = fraction * (p.path.length - 1), i = Math.min(Math.floor(t), p.path.length - 2)
  const h = p.heightMM, vertices = []
  let distance = 0, angle = 0
  for (let j = 0; j <= i; j++) {
    const [dx, dy] = p.path[j + 1].map((x, d) => x - p.path[j][d])
    if (dx || dy) angle = Math.atan2(dy, dx)
    distance += Math.hypot(dx, dy) * (j === i ? t - i : 1)
  }
  const c = Math.cos(angle), s = Math.sin(angle), phase = distance * scale / (.82 * h) * 2 * Math.PI
  function form(...rings) {
    let last
    for (const [x, y, z, r, w = r] of rings) {
      const ring = Array.from({ length: 8 }, (_, j) => {
        const u = x + r * Math.cos(j * Math.PI / 4), v = y + w * Math.sin(j * Math.PI / 4)
        return [(c * u - s * v) * h, (s * u + c * v) * h, z * h]
      })
      if (last) for (let j = 0; j < 8; j++) {
        const k = (j + 1) % 8
        vertices.push(...last[j], ...ring[j], ...ring[k], ...last[j], ...ring[k], ...last[k])
      }
      last = ring
    }
  }
  form([0,0,.46,0], [0,0,.52,.07,.105], [0,0,.64,.055,.086], [0,0,.79,.068,.136], [0,0,.84,.04,.056], [0,0,.9,.03])
  form([.017,0,.865,.023], [.01,0,.918,.064,.05], [0,0,.967,.053,.048], [0,0,1,0])
  for (const side of [-1, 1]) {
    const x = side * .18 * Math.sin(phase), z = Math.max(0, side * Math.cos(phase)) * .046
    const y = side * .057, arm = side * .133
    form([0,y,.565,.044], [.55*x+z,y,.3,.039], [x,y,z+.05,.026], [x+.03,y,z+.027,.073,.033], [x+.03,y,z,0])
    form([0,arm,.81,.022], [0,arm,.76,.039], [-x*.42,arm,.63,.029], [-x*.8+.04,arm,.47,.023], [-x*.8+.05,arm,.42,0])
  }
  return vertices
}
