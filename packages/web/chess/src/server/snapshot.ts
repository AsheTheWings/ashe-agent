/// <reference path="./types.d.ts" />
import { Chess } from "chess.js"
import { PNG, type PngImage } from "pngjs"
import { boardPaletteFor, parseHexColor, type RgbColor } from "../shared/boards.ts"
import {
  SQUARE_PATTERN,
  formatEvalScore,
  type ChessArrow,
  type ChessGlyph,
  type ChessHighlight,
  type ChessOverlayColor,
  type ChessPieceCode,
  type ChessSide,
  type ChessSnapshotRequest,
} from "../shared/types.ts"
import type { ChessAssetCatalogLoader } from "./assets.ts"

const OVERLAY_RGB: Readonly<Record<ChessOverlayColor, RgbColor>> = {
  green: [34, 178, 92],
  red: [224, 68, 68],
  amber: [235, 168, 36],
  blue: [54, 134, 224],
}

const BADGE_RGB: Readonly<Record<ChessGlyph, RgbColor>> = {
  "!!": [27, 172, 166],
  "!": [66, 133, 244],
  "!?": [146, 98, 220],
  "?!": [230, 168, 36],
  "?": [230, 118, 36],
  "??": [212, 48, 48],
}

/** Compact 5x7 bitmap font strictly for board coordinates (`a`-`h`, `1`-`8`), badges (`!`, `?`), and numeric eval (`0`-`9`, `+`, `-`, `.`, `M`). */
const BITMAP_5X7: Readonly<Record<string, ReadonlyArray<string>>> = {
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["01110", "10000", "11110", "10001", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  a: ["00000", "00000", "01110", "00001", "01111", "10001", "01111"],
  b: ["10000", "10000", "11110", "10001", "10001", "10001", "11110"],
  c: ["00000", "00000", "01110", "10000", "10000", "10001", "01110"],
  d: ["00001", "00001", "01111", "10001", "10001", "10001", "01111"],
  e: ["00000", "00000", "01110", "10001", "11111", "10000", "01110"],
  f: ["00110", "01001", "01000", "11100", "01000", "01000", "01000"],
  g: ["00000", "01111", "10001", "10001", "01111", "00001", "01110"],
  h: ["10000", "10000", "11110", "10001", "10001", "10001", "10001"],
  "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  "!": ["00100", "00100", "00100", "00100", "00100", "00000", "00100"],
  "?": ["01110", "10001", "00001", "00110", "00100", "00000", "00100"],
}

class RgbaCanvas {
  readonly data: Uint8Array

  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.data = new Uint8Array(width * height * 4)
  }

  blendPixel(x: number, y: number, r: number, g: number, b: number, a: number) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height || a <= 0) return
    const idx = (y * this.width + x) * 4
    const srcA = Math.min(1, Math.max(0, a))
    if (srcA >= 0.999) {
      this.data[idx] = Math.round(r)
      this.data[idx + 1] = Math.round(g)
      this.data[idx + 2] = Math.round(b)
      this.data[idx + 3] = 255
      return
    }
    const dstA = (this.data[idx + 3] ?? 0) / 255
    const outA = srcA + dstA * (1 - srcA)
    if (outA <= 0) return
    this.data[idx] = Math.round((r * srcA + (this.data[idx] ?? 0) * dstA * (1 - srcA)) / outA)
    this.data[idx + 1] = Math.round((g * srcA + (this.data[idx + 1] ?? 0) * dstA * (1 - srcA)) / outA)
    this.data[idx + 2] = Math.round((b * srcA + (this.data[idx + 2] ?? 0) * dstA * (1 - srcA)) / outA)
    this.data[idx + 3] = Math.round(outA * 255)
  }

  fillRect(x: number, y: number, w: number, h: number, rgb: RgbColor, alpha = 1) {
    const x0 = Math.max(0, Math.floor(x))
    const y0 = Math.max(0, Math.floor(y))
    const x1 = Math.min(this.width, Math.ceil(x + w))
    const y1 = Math.min(this.height, Math.ceil(y + h))
    for (let py = y0; py < y1; py += 1) {
      for (let px = x0; px < x1; px += 1) {
        this.blendPixel(px, py, rgb[0], rgb[1], rgb[2], alpha)
      }
    }
  }

  fillCircle(cx: number, cy: number, radius: number, rgb: RgbColor, alpha = 1) {
    const x0 = Math.max(0, Math.floor(cx - radius - 1))
    const y0 = Math.max(0, Math.floor(cy - radius - 1))
    const x1 = Math.min(this.width - 1, Math.ceil(cx + radius + 1))
    const y1 = Math.min(this.height - 1, Math.ceil(cy + radius + 1))
    for (let py = y0; py <= y1; py += 1) {
      for (let px = x0; px <= x1; px += 1) {
        const dist = Math.hypot(px + 0.5 - cx, py + 0.5 - cy)
        if (dist <= radius - 0.5) {
          this.blendPixel(px, py, rgb[0], rgb[1], rgb[2], alpha)
        } else if (dist < radius + 0.5) {
          this.blendPixel(px, py, rgb[0], rgb[1], rgb[2], alpha * (radius + 0.5 - dist))
        }
      }
    }
  }

  drawImageScaled(src: PngImage, dx: number, dy: number, dw: number, dh: number) {
    if (dw <= 0 || dh <= 0 || src.width <= 0 || src.height <= 0) return
    const x0 = Math.max(0, Math.floor(dx))
    const y0 = Math.max(0, Math.floor(dy))
    const x1 = Math.min(this.width, Math.ceil(dx + dw))
    const y1 = Math.min(this.height, Math.ceil(dy + dh))

    for (let py = y0; py < y1; py += 1) {
      const sy = ((py - dy + 0.5) / dh) * src.height - 0.5
      const sy0 = Math.max(0, Math.min(src.height - 1, Math.floor(sy)))
      const sy1 = Math.max(0, Math.min(src.height - 1, sy0 + 1))
      const fy = Math.max(0, Math.min(1, sy - sy0))
      for (let px = x0; px < x1; px += 1) {
        const sx = ((px - dx + 0.5) / dw) * src.width - 0.5
        const sx0 = Math.max(0, Math.min(src.width - 1, Math.floor(sx)))
        const sx1 = Math.max(0, Math.min(src.width - 1, sx0 + 1))
        const fx = Math.max(0, Math.min(1, sx - sx0))

        const i00 = (sy0 * src.width + sx0) * 4
        const i10 = (sy0 * src.width + sx1) * 4
        const i01 = (sy1 * src.width + sx0) * 4
        const i11 = (sy1 * src.width + sx1) * 4

        const w00 = (1 - fx) * (1 - fy)
        const w10 = fx * (1 - fy)
        const w01 = (1 - fx) * fy
        const w11 = fx * fy

        const a00 = (src.data[i00 + 3] ?? 0) / 255
        const a10 = (src.data[i10 + 3] ?? 0) / 255
        const a01 = (src.data[i01 + 3] ?? 0) / 255
        const a11 = (src.data[i11 + 3] ?? 0) / 255
        const a = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11
        if (a <= 0.002) continue

        const r =
          ((src.data[i00] ?? 0) * a00 * w00 +
            (src.data[i10] ?? 0) * a10 * w10 +
            (src.data[i01] ?? 0) * a01 * w01 +
            (src.data[i11] ?? 0) * a11 * w11) /
          a
        const g =
          ((src.data[i00 + 1] ?? 0) * a00 * w00 +
            (src.data[i10 + 1] ?? 0) * a10 * w10 +
            (src.data[i01 + 1] ?? 0) * a01 * w01 +
            (src.data[i11 + 1] ?? 0) * a11 * w11) /
          a
        const b =
          ((src.data[i00 + 2] ?? 0) * a00 * w00 +
            (src.data[i10 + 2] ?? 0) * a10 * w10 +
            (src.data[i01 + 2] ?? 0) * a01 * w01 +
            (src.data[i11 + 2] ?? 0) * a11 * w11) /
          a
        this.blendPixel(px, py, r, g, b, a)
      }
    }
  }

  drawBitmapText(text: string, x: number, y: number, scale: number, rgb: RgbColor, alpha = 1) {
    let cursorX = Math.round(x)
    const startY = Math.round(y)
    for (const ch of text) {
      const glyph = BITMAP_5X7[ch]
      if (glyph !== undefined) {
        for (let row = 0; row < glyph.length; row += 1) {
          const bits = glyph[row]!
          for (let col = 0; col < bits.length; col += 1) {
            if (bits[col] === "1") {
              this.fillRect(cursorX + col * scale, startY + row * scale, scale, scale, rgb, alpha)
            }
          }
        }
      }
      cursorX += 6 * scale
    }
  }

  drawArrow(x1: number, y1: number, x2: number, y2: number, shaftWidth: number, headLength: number, headWidth: number, rgb: RgbColor, alpha = 0.78) {
    const dx = x2 - x1
    const dy = y2 - y1
    const len = Math.hypot(dx, dy)
    if (len < 2) return
    const ux = dx / len
    const uy = dy / len
    const px = -uy
    const py = ux

    const actualHeadLen = Math.min(headLength, len * 0.45)
    const shaftEndX = x2 - ux * actualHeadLen
    const shaftEndY = y2 - uy * actualHeadLen
    const halfShaft = shaftWidth / 2
    const halfHead = headWidth / 2

    const minX = Math.max(0, Math.floor(Math.min(x1, x2) - halfHead - 2))
    const maxX = Math.min(this.width - 1, Math.ceil(Math.max(x1, x2) + halfHead + 2))
    const minY = Math.max(0, Math.floor(Math.min(y1, y2) - halfHead - 2))
    const maxY = Math.min(this.height - 1, Math.ceil(Math.max(y1, y2) + halfHead + 2))

    const ax = shaftEndX + px * halfHead
    const ay = shaftEndY + py * halfHead
    const bx = shaftEndX - px * halfHead
    const by = shaftEndY - py * halfHead

    const pointInTriangle = (qx: number, qy: number) => {
      const s1 = (x2 - ax) * (qy - ay) - (y2 - ay) * (qx - ax)
      const s2 = (bx - x2) * (qy - y2) - (by - y2) * (qx - x2)
      const s3 = (ax - bx) * (qy - by) - (ay - by) * (qx - bx)
      const hasNeg = s1 < 0 || s2 < 0 || s3 < 0
      const hasPos = s1 > 0 || s2 > 0 || s3 > 0
      return !(hasNeg && hasPos)
    }

    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const qx = x + 0.5
        const qy = y + 0.5
        const inHead = pointInTriangle(qx, qy)
        let inside = inHead
        if (!inside) {
          const t = ((qx - x1) * ux + (qy - y1) * uy)
          if (t >= 0 && t <= len - actualHeadLen + 1) {
            const perp = Math.abs((qx - x1) * px + (qy - y1) * py)
            if (perp <= halfShaft) inside = true
          } else if (t < 0 && Math.hypot(qx - x1, qy - y1) <= halfShaft) {
            inside = true
          }
        }
        if (inside) {
          this.blendPixel(x, y, rgb[0], rgb[1], rgb[2], alpha)
        }
      }
    }
  }
}

const squareToCoords = (
  square: string,
  orientation: ChessSide,
): { readonly col: number; readonly row: number } | null => {
  if (!SQUARE_PATTERN.test(square)) return null
  const fileIdx = square.charCodeAt(0) - 97 // 0..7 for a..h
  const rankIdx = Number.parseInt(square[1]!, 10) - 1 // 0..7 for 1..8
  if (orientation === "white") {
    return { col: fileIdx, row: 7 - rankIdx }
  }
  return { col: 7 - fileIdx, row: rankIdx }
}

export class ChessSnapshotRenderer {
  private readonly pngCache = new Map<string, PngImage | null>()

  constructor(private readonly assets: ChessAssetCatalogLoader) {}

  private loadPng(relativePath: string): PngImage | null {
    if (this.pngCache.has(relativePath)) {
      return this.pngCache.get(relativePath) ?? null
    }
    if (!relativePath.toLowerCase().endsWith(".png")) {
      this.pngCache.set(relativePath, null)
      return null
    }
    const asset = this.assets.readAsset(relativePath)
    if (asset === null) {
      this.pngCache.set(relativePath, null)
      return null
    }
    try {
      const decoded = PNG.sync.read(asset.bytes)
      this.pngCache.set(relativePath, decoded)
      return decoded
    } catch {
      this.pngCache.set(relativePath, null)
      return null
    }
  }

  /** Renders a deterministic RGBA PNG board snapshot from a FEN + overlays/eval bar. */
  render(input: ChessSnapshotRequest & { readonly fen: string }): { readonly png: Buffer; readonly width: number; readonly height: number } {
    const chess = new Chess(input.fen)
    const orientation: ChessSide = input.orientation ?? "white"
    const requestedSize = Math.max(256, Math.min(1024, Math.round(input.size ?? 560)))
    const squareSize = Math.max(32, Math.floor(requestedSize / 8))
    const boardSize = squareSize * 8
    const showEvalBar = Boolean(input.showEvalBar && input.evalScore !== undefined && input.evalScore !== null)
    const evalBarWidth = showEvalBar ? Math.max(26, Math.round(squareSize * 0.42)) : 0
    const totalWidth = boardSize + evalBarWidth
    const totalHeight = boardSize
    const canvas = new RgbaCanvas(totalWidth, totalHeight)
    const boardOffsetX = evalBarWidth

    const catalog = this.assets.getCatalog()
    const boardTheme =
      catalog.boards.find((b) => b.slug === input.boardTheme) ??
      catalog.boards[0]
    const palette = boardPaletteFor(input.boardTheme ?? boardTheme?.slug, boardTheme)
    const lightRgb = parseHexColor(palette.light, [238, 238, 210])
    const darkRgb = parseHexColor(palette.dark, [118, 150, 86])
    const coordLightRgb = parseHexColor(palette.coordLight, darkRgb)
    const coordDarkRgb = parseHexColor(palette.coordDark, lightRgb)

    // 1. Board texture (PNG only) or procedural square fallback
    const texturePng = boardTheme?.texture ? this.loadPng(boardTheme.texture) : null
    if (texturePng !== null) {
      canvas.drawImageScaled(texturePng, boardOffsetX, 0, boardSize, boardSize)
    } else {
      for (let row = 0; row < 8; row += 1) {
        for (let col = 0; col < 8; col += 1) {
          const isLight = (row + col) % 2 === 0
          canvas.fillRect(
            boardOffsetX + col * squareSize,
            row * squareSize,
            squareSize,
            squareSize,
            isLight ? lightRgb : darkRgb,
            1,
          )
        }
      }
    }

    // 2. Last move highlight
    if (input.lastMove !== undefined && input.lastMove !== null) {
      for (const sq of [input.lastMove.from, input.lastMove.to]) {
        const c = squareToCoords(sq, orientation)
        if (c !== null) {
          canvas.fillRect(
            boardOffsetX + c.col * squareSize,
            c.row * squareSize,
            squareSize,
            squareSize,
            [246, 236, 102],
            0.46,
          )
        }
      }
    }

    // 3. Explicit square highlights
    const highlights: ReadonlyArray<ChessHighlight> = input.highlights ?? []
    for (const hl of highlights) {
      const c = squareToCoords(hl.square, orientation)
      if (c === null) continue
      const rgb = OVERLAY_RGB[hl.color ?? "amber"] ?? OVERLAY_RGB.amber
      canvas.fillRect(boardOffsetX + c.col * squareSize, c.row * squareSize, squareSize, squareSize, rgb, 0.45)
    }

    // 4. Coordinates (`a`-`h`, `1`-`8`)
    if (input.showCoords !== false) {
      const coordScale = Math.max(1, Math.round(squareSize / 48))
      const pad = Math.max(3, Math.round(squareSize * 0.06))
      for (let row = 0; row < 8; row += 1) {
        const rankLabel = orientation === "white" ? String(8 - row) : String(row + 1)
        const isLight = row % 2 === 0
        canvas.drawBitmapText(
          rankLabel,
          boardOffsetX + pad,
          row * squareSize + pad,
          coordScale,
          isLight ? coordLightRgb : coordDarkRgb,
          0.95,
        )
      }
      for (let col = 0; col < 8; col += 1) {
        const fileChar = String.fromCharCode(97 + (orientation === "white" ? col : 7 - col))
        const isLight = (7 + col) % 2 === 0
        canvas.drawBitmapText(
          fileChar,
          boardOffsetX + (col + 1) * squareSize - 5 * coordScale - pad,
          8 * squareSize - 7 * coordScale - pad,
          coordScale,
          isLight ? coordLightRgb : coordDarkRgb,
          0.95,
        )
      }
    }

    // 5. Piece sprites
    const pieceTheme =
      catalog.pieces.find((p) => p.slug === input.pieceTheme) ??
      catalog.pieces.find((p) => p.slug === "burnett") ??
      catalog.pieces[0]

    const board = chess.board()
    for (let r = 0; r < 8; r += 1) {
      for (let f = 0; f < 8; f += 1) {
        const piece = board[r]?.[f]
        if (piece === null || piece === undefined) continue
        const code = `${piece.color}${piece.type}` as ChessPieceCode
        const col = orientation === "white" ? f : 7 - f
        const row = orientation === "white" ? r : 7 - r
        const sprite =
          pieceTheme !== undefined ? this.loadPng(`${pieceTheme.dir150}/${code}.png`) : null
        if (sprite !== null) {
          canvas.drawImageScaled(
            sprite,
            boardOffsetX + col * squareSize,
            row * squareSize,
            squareSize,
            squareSize,
          )
        }
      }
    }

    // 6. Arrows
    const arrows: ReadonlyArray<ChessArrow> = input.arrows ?? []
    for (const arrow of arrows) {
      const fromC = squareToCoords(arrow.from, orientation)
      const toC = squareToCoords(arrow.to, orientation)
      if (fromC === null || toC === null || (fromC.col === toC.col && fromC.row === toC.row)) continue
      const x1 = boardOffsetX + (fromC.col + 0.5) * squareSize
      const y1 = (fromC.row + 0.5) * squareSize
      const x2 = boardOffsetX + (toC.col + 0.5) * squareSize
      const y2 = (toC.row + 0.5) * squareSize
      const rgb = OVERLAY_RGB[arrow.color ?? "green"] ?? OVERLAY_RGB.green
      canvas.drawArrow(
        x1,
        y1,
        x2,
        y2,
        Math.max(4, squareSize * 0.16),
        Math.max(12, squareSize * 0.38),
        Math.max(12, squareSize * 0.42),
        rgb,
        0.8,
      )
    }

    // 7. Move-quality glyph badge
    if (input.badge !== undefined && input.badge !== null) {
      const c = squareToCoords(input.badge.square, orientation)
      if (c !== null) {
        const badgeRadius = Math.max(9, Math.round(squareSize * 0.21))
        const cx = boardOffsetX + (c.col + 1) * squareSize - badgeRadius * 0.9
        const cy = c.row * squareSize + badgeRadius * 0.9
        const bg = BADGE_RGB[input.badge.glyph] ?? BADGE_RGB["!"]
        canvas.fillCircle(cx, cy, badgeRadius + 1.5, [255, 255, 255], 0.95)
        canvas.fillCircle(cx, cy, badgeRadius, bg, 1)
        const scale = Math.max(1, Math.round(badgeRadius / 10))
        const textWidth = input.badge.glyph.length * 6 * scale - scale
        const textHeight = 7 * scale
        canvas.drawBitmapText(
          input.badge.glyph,
          cx - textWidth / 2,
          cy - textHeight / 2,
          scale,
          [255, 255, 255],
          1,
        )
      }
    }

    // 8. Optional Stockfish evaluation bar + compact numeric score
    if (showEvalBar && input.evalScore !== undefined && input.evalScore !== null) {
      const score = input.evalScore
      let whiteFraction: number
      if (score.type === "mate") {
        whiteFraction = score.value >= 0 ? 0.97 : 0.03
      } else {
        whiteFraction = 1 / (1 + Math.exp(-0.004 * score.value))
        whiteFraction = Math.max(0.05, Math.min(0.95, whiteFraction))
      }
      const whiteBg: RgbColor = [242, 242, 240]
      const blackBg: RgbColor = [42, 44, 48]
      const whiteHeight = Math.round(totalHeight * whiteFraction)
      if (orientation === "white") {
        // Black on top, White on bottom
        canvas.fillRect(0, 0, evalBarWidth, totalHeight - whiteHeight, blackBg, 1)
        canvas.fillRect(0, totalHeight - whiteHeight, evalBarWidth, whiteHeight, whiteBg, 1)
      } else {
        // White on top, Black on bottom
        canvas.fillRect(0, 0, evalBarWidth, whiteHeight, whiteBg, 1)
        canvas.fillRect(0, whiteHeight, evalBarWidth, totalHeight - whiteHeight, blackBg, 1)
      }
      // Subtle separator line
      canvas.fillRect(evalBarWidth - 1, 0, 1, totalHeight, [120, 124, 130], 0.7)

      const label = formatEvalScore(score).slice(0, 5)
      const scale = 1
      const labelW = label.length * 6 * scale - scale
      const tx = Math.max(1, Math.floor((evalBarWidth - labelW) / 2))
      const whiteWinning = score.type === "mate" ? score.value >= 0 : score.value >= 0
      const placeAtBottom = (orientation === "white") === whiteWinning
      const ty = placeAtBottom ? totalHeight - 12 : 5
      const textRgb: RgbColor = whiteWinning ? [30, 32, 36] : [240, 240, 238]
      canvas.drawBitmapText(label, tx, ty, scale, textRgb, 0.95)
    }

    const png = PNG.sync.write({ width: totalWidth, height: totalHeight, data: canvas.data })
    return { png, width: totalWidth, height: totalHeight }
  }
}
