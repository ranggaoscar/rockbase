import { colors, fmt, type Point } from './model'
export interface Hit {
  x: number
  y: number
  w: number
  h: number
  r: Point
}
interface Tower {
  r: Point
  x: number
  z: number
  X: number
  Y: number
  height: number
  col: string
  on: boolean
  depth: number
  idx: number
}

// Orthographic projection. Sort by camera depth before painting and hit-test in reverse.
export function draw(
  canvas: HTMLCanvasElement,
  scene: Point[][],
  active: Point,
  rot: number,
  flat: boolean,
  compare: boolean,
  hover: string,
): Hit[] {
  const ctx = canvas.getContext('2d')
  if (!ctx) return []
  const W = canvas.clientWidth,
    H = canvas.clientHeight
  if (!W || !H) return []
  const d = Math.min(devicePixelRatio || 1, 3)
  if (canvas.width !== Math.round(W * d) || canvas.height !== Math.round(H * d)) {
    canvas.width = Math.round(W * d)
    canvas.height = Math.round(H * d)
  }
  ctx.setTransform(d, 0, 0, d, 0, 0)
  ctx.clearRect(0, 0, W, H)
  const pick: Hit[] = []
  const outline = (pts: number[][], color: string, width = 1, fill: string | CanvasGradient | null = null) => {
    ctx.beginPath()
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)))
    if (fill) {
      ctx.closePath()
      ctx.fillStyle = fill
      ctx.fill()
    }
    if (width) {
      ctx.strokeStyle = color
      ctx.lineWidth = width
      ctx.stroke()
    }
  }
  const text = (
    s: string,
    x: number,
    y: number,
    col: string,
    sz = 12,
    weight = 500,
    align: CanvasTextAlign = 'left',
  ) => {
    ctx.font = weight + ' ' + sz + 'px "Segoe UI",sans-serif'
    ctx.textAlign = align
    ctx.fillStyle = col
    ctx.fillText(s, x, y)
  }
  const max = Math.max(1, ...scene.flat().map((r) => Math.max(r.i, compare ? r.prev?.impressions || 0 : 0)))
  const mobile = W < 470
  if (flat) {
    const sorted = scene.flat().sort((a, b) => b.i - a.i)
    const len = Math.min(12, Math.floor((H - 14) / 27), sorted.length),
      top = sorted.slice(0, len)
    if (!top.includes(active)) top[len - 1] = active
    const gap = Math.min((H - 10) / len, 40)
    top.forEach((r, i) => {
      const y = (H - top.length * gap) / 2 + (i + 0.5) * gap,
        x = W * 0.49
      let k = r.label.slice(0, 110)
      ctx.font = (r === active ? '700 ' : '400 ') + (mobile ? '11' : '13') + 'px Segoe UI,sans-serif'
      while (k.length > 4 && ctx.measureText(k + '…').width > x - 34) k = k.slice(0, -1)
      if (k !== r.label) k += '…'
      if (r === active || r.k === hover) {
        ctx.fillStyle = '#ffffff11'
        ctx.fillRect(4, y - gap / 2, W - 8, gap)
      }
      text(k, 14, y + 4, r === active ? '#ffffff' : '#bfcfdd', mobile ? 11 : 13, r === active ? 700 : 400)
      ctx.fillStyle = colors[r.g]
      ctx.fillRect(x, y - 5, ((W - x - 58) * r.i) / max, 10)
      if (compare && r.prev) {
        const xp = x + ((W - x - 58) * r.prev.impressions) / max
        outline(
          [
            [xp, y - 8],
            [xp, y + 8],
          ],
          '#fbce7d',
          3,
        )
      }
      if (compare && !r.prev) text('—', x - 12, y + 4, '#fbce7d', 10)
      text(fmt(r.i), W - 16, y + 4, '#edf6ff', 12, 600, 'right')
      pick.push({ r, x: 0, y: y - gap / 2, w: W, h: gap })
    })
    return pick
  }
  const rows = scene.filter((s) => s.length),
    cols = Math.max(3, ...rows.map((row) => row.length))
  const sr = Math.sin(rot),
    cr = Math.cos(rot),
    lean = 0.47,
    spaceZ = 1.95
  const nx = cols / 2,
    nz = Math.max(1, (rows.length * spaceZ) / 2)
  const sx = Math.abs(cr) * nx + Math.abs(sr) * nz,
    sy = Math.abs(sr) * nx + Math.abs(cr) * nz
  const unit = Math.min((W - 42) / (2 * sx), (H * 0.55) / (lean * 2 * sy), W * 0.22)
  const mid = H - 32 - sy * unit * lean,
    amplitude = Math.max(30, mid - sy * unit * lean - 42 + unit * lean * 0.7)
  const proj = (x: number, z: number, h = 0) => [
    W / 2 + (x * cr - z * sr) * unit,
    mid + (x * sr + z * cr) * unit * lean - h,
  ]
  const grid = (x: number, z: number, xx: number, zz: number, alpha: number) =>
    outline([proj(x, z), proj(xx, zz)], 'rgba(123,179,210,' + alpha + ')', 0.85)
  for (let i = -20; i <= 20; i++) {
    grid(i, -22, i, 22, 0.055)
    grid(-22, i, 22, i, 0.055)
  }
  const base = [
    [-nx, -nz],
    [nx, -nz],
    [nx, nz],
    [-nx, nz],
  ]
  for (let j = 0; j < 4; j++) {
    const [a, b] = base[j],
      [c, e] = base[(j + 1) % 4]
    outline([proj(a, b), proj(c, e), proj(c, e, -7), proj(a, b, -7)], '#314b60', 0.85, '#0d1824')
  }
  outline(
    base.map(([a, b]) => proj(a, b)),
    '#486579',
    1,
    '#142434',
  )
  for (let i = 0; i <= cols; i++) grid(i - nx, -nz, i - nx, nz, 0.25)
  for (let j = 0; j <= rows.length; j++)
    grid(-nx, j * ((2 * nz) / rows.length) - nz, nx, j * ((2 * nz) / rows.length) - nz, 0.32)
  const tops: Tower[] = []
  const rect = (x: number, z: number, w: number, h: number) =>
    [
      [x - w, z - w],
      [x + w, z - w],
      [x + w, z + w],
      [x - w, z + w],
    ].map(([a, b]) => proj(a, b, h))
  rows.forEach((row, j) => {
    const z = ((rows.length - 1) / 2 - j) * spaceZ
    for (let n = 0; n < cols; n++) {
      const x = (row[0]?.g === 1 && rows.length === 3 ? cols - 1 - n : n) - (cols - 1) / 2
      const r = row[n - Math.floor((cols - row.length) / 2)]
      if (!r) {
        outline(rect(x, z, 0.21, 0), '#2d4659', 1, '#152838')
        continue
      }
      const col = colors[r.g],
        on = active === r || hover === r.k
      const height = Math.sqrt(r.i / max) * amplitude
      const [X, Y] = proj(x, z, height)
      tops.push({ r, x, z, X, Y, height, col, on, depth: x * sr + z * cr, idx: n })
      outline(rect(x, z, 0.45, 0), on ? '#ffffff' : col + '44', on ? 1.5 : 0.9, col + (on ? '55' : '17'))
    }
  })
  tops.sort((a, b) => a.depth - b.depth)
  for (const b of tops) {
    const { r, x, z, X, Y, height, col, on } = b
    const w = on ? 0.32 : 0.28
    const foot = rect(x, z, w, 0),
      top = rect(x, z, w, height)
    if (on) {
      ctx.shadowBlur = 21
      ctx.shadowColor = col + '88'
    }
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4
      if (foot[i][0] < foot[j][0]) continue
      const grad = ctx.createLinearGradient(0, Y, 0, Y + height)
      grad.addColorStop(0, col + (i % 2 ? 'c2' : 'fa'))
      grad.addColorStop(1, col + (i % 2 ? '30' : '65'))
      outline([foot[i], foot[j], top[j], top[i]], col + 'ac', 0.7, grad)
    }
    outline(top, on ? '#ffffff' : col, 1.1, on ? '#f3fffe' : col)
    ctx.shadowBlur = 0
    if (compare && r.prev) {
      const oldH = Math.sqrt(r.prev.impressions / max) * amplitude
      const oldTop = rect(x, z, w + 0.014, oldH)
      if (oldH > height)
        for (let i = 0; i < 4; i++) {
          ctx.setLineDash([3, 3])
          outline([oldTop[i], top[i]], '#ffd386ab', 1)
          ctx.setLineDash([])
        }
      outline([...oldTop, oldTop[0]], '#ffce77', 1.7)
    }
    if (r.c) text('◆', X, Y + 3, '#142437', 10, 700, 'center')
    const half = w * unit * (Math.abs(sr) + Math.abs(cr))
    pick.push({ r, x: X - half - 3, y: Y - half * lean - 3, w: 2 * half + 6, h: height + 2 * half * lean + 6 })
  }
  const labels: Hit[] = []
  const captions: Array<() => void> = []
  const candidates = [
    tops.find((i) => i.r === active),
    ...tops.filter((i) => i.idx === 0),
    ...tops.sort((a, b) => b.r.i - a.r.i),
  ]
  for (const b of new Set(candidates)) {
    if (!b || labels.length >= (mobile ? 3 : W < 620 ? 4 : 5)) break
    const { r, X, Y, col, on } = b
    const maxChar = mobile ? 22 : 25
    const fs = mobile ? 10.5 : 12
    ctx.font = '600 ' + fs + 'px "Segoe UI",sans-serif'
    const value = '  ·  ' + (compare ? fmt(r.prev?.impressions) + ' → ' : '') + fmt(r.i)
    let title = r.label.slice(0, maxChar)
    while (title.length > 1 && ctx.measureText(title + '…' + value).width > W - 32) title = title.slice(0, -1)
    const name = title + (title === r.label ? '' : '…') + value
    const w = ctx.measureText(name).width + 18,
      h = 25
    let box = null
    for (const [dx, dy] of [
      [0, -43],
      [-w * 0.42, -56],
      [w * 0.42, -66],
      [0, -90],
      [0, 24],
      [-w * 0.65, 12],
      [w * 0.65, 25],
    ]) {
      const x = Math.max(6, Math.min(W - w - 6, X - w / 2 + dx)),
        y = Y + dy
      if (
        y < 4 ||
        y + h > H - 3 ||
        labels.some((t) => x < t.x + t.w + 4 && x + w + 4 > t.x && y < t.y + t.h + 4 && y + h + 4 > t.y)
      )
        continue
      if (
        !on &&
        b.idx !== 0 &&
        tops.some((t) => t !== b && t.X > x - 10 && t.X < x + w + 10 && t.Y > y - 8 && t.Y < y + h + 8)
      )
        continue
      box = { x, y, w, h, r }
      break
    }
    if (!box) continue
    const { x, y } = box
    labels.push(box)
    outline(
      [
        [X, Y],
        [Math.min(Math.max(x + 8, X), x + w - 8), y > Y ? y : y + h],
      ],
      col + 'dd',
      1,
    )
    captions.push(() => {
      ctx.beginPath()
      ctx.roundRect(x, y, w, h, 6)
      ctx.fillStyle = on ? col : '#0b1726'
      ctx.fill()
      ctx.strokeStyle = on ? '#dafaf1' : col + '7d'
      ctx.lineWidth = 1
      ctx.stroke()
      text(name, x + 9, y + 16.5, on ? '#082529' : '#e1edf8', fs, 600)
    })
    pick.push(box)
  }
  captions.forEach((paint) => paint())

  return pick
}
