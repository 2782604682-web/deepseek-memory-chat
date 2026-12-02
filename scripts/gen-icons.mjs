/**
 * 生成 PWA 图标（无第三方依赖）：圆角渐变底 + 白色对话气泡。
 * 用法：node scripts/gen-icons.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'public')
mkdirSync(outDir, { recursive: true })

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c
  }
  return table
})()

const crc32 = (buffer) => {
  let c = -1
  for (const byte of buffer) {
    c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  }
  return (c ^ -1) >>> 0
}

const chunk = (type, data) => {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

const encodePng = (size, pixels) => {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8 // bit depth
  header[9] = 6 // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (size * 4 + 1)
    raw[rowStart] = 0 // filter: none
    pixels.copy(raw, rowStart + 1, y * size * 4, (y + 1) * size * 4)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** 圆角矩形：把点夹到内矩形上，再看与圆角圆心的距离 */
const inRoundedRect = (x, y, x0, y0, x1, y1, r) => {
  const cx = Math.min(Math.max(x, x0 + r), x1 - r)
  const cy = Math.min(Math.max(y, y0 + r), y1 - r)
  const dx = x - cx
  const dy = y - cy
  return dx * dx + dy * dy <= r * r
}

/** 气泡下缘的小尾巴：从 (168,300) 起向下收成尖角，上端叠进气泡避免接缝 */
const inTail = (x, y) =>
  y >= 300 && y <= 404 && x >= 168 && x <= 168 + ((y - 300) * 104) / 104

const makeIcon = (size) => {
  const pixels = Buffer.alloc(size * size * 4)
  const scale = 512 / size
  const samples = [0.5 / 3, 1.5 / 3, 2.5 / 3]
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let bgCoverage = 0
      let fgCoverage = 0
      for (const sy of samples) {
        for (const sx of samples) {
          const x = (px + sx) * scale
          const y = (py + sy) * scale
          if (inRoundedRect(x, y, 0, 0, 512, 512, 116)) {
            bgCoverage += 1
          }
          if (
            inRoundedRect(x, y, 120, 140, 392, 336, 56) ||
            inTail(x, y)
          ) {
            fgCoverage += 1
          }
        }
      }
      bgCoverage /= 9
      fgCoverage = (fgCoverage / 9) * bgCoverage
      // 垂直渐变：#5B7CFF → #2F4BD8
      const t = py / size
      const r = Math.round(0x5b + (0x2f - 0x5b) * t)
      const g = Math.round(0x7c + (0x4b - 0x7c) * t)
      const b = Math.round(0xff + (0xd8 - 0xff) * t)
      const offset = (py * size + px) * 4
      const mix = (bg, fg) => Math.round(bg * (1 - fgCoverage / Math.max(bgCoverage, 1e-6)) + 255 * (fgCoverage / Math.max(bgCoverage, 1e-6)))
      pixels[offset] = bgCoverage > 0 ? mix(r, fgCoverage) : 255
      pixels[offset + 1] = bgCoverage > 0 ? mix(g, fgCoverage) : 255
      pixels[offset + 2] = bgCoverage > 0 ? mix(b, fgCoverage) : 255
      pixels[offset + 3] = Math.round(bgCoverage * 255)
    }
  }
  return encodePng(size, pixels)
}

for (const [name, size] of [
  ['icon-512.png', 512],
  ['icon-192.png', 192],
  ['apple-touch-icon.png', 180],
]) {
  writeFileSync(path.join(outDir, name), makeIcon(size))
  console.log(`${name} ${size}x${size}`)
}

writeFileSync(
  path.join(outDir, 'favicon.svg'),
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#5b7cff"/>
      <stop offset="1" stop-color="#2f4bd8"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="116" fill="url(#g)"/>
  <path d="M176 140h160a56 56 0 0 1 56 56v84a56 56 0 0 1-56 56H176a56 56 0 0 1-56-56v-84a56 56 0 0 1 56-56z" fill="#fff"/>
  <path d="M168 300v104l104-68z" fill="#fff"/>
</svg>
`
)
console.log('favicon.svg')
