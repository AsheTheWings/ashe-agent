import { afterEach, describe, expect, test } from "bun:test"
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PNG } from "pngjs"
import { DEFAULT_CHESS_FEN } from "../src/shared/types.ts"
import {
  ChessAssetCatalogLoader,
  defaultBundledChessAssetsDir,
  normalizeRelativeAssetPath,
} from "../src/server/assets.ts"
import { ChessSnapshotRenderer } from "../src/server/snapshot.ts"

const tempDirs: Array<string> = []
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "ashe-chess-assets-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("Chess asset catalog security and PNG snapshot compositing (component)", () => {
  test("bundled BSD-3-Clause catalog loads cleanly and exposes allowlisted SVG and 150px PNG pieces", () => {
    const loader = new ChessAssetCatalogLoader(defaultBundledChessAssetsDir())
    const catalog = loader.getCatalog()
    expect(catalog.boards.length).toBe(6)
    expect(catalog.pieces.map((p) => p.slug)).toContain("burnett")
    expect(catalog.svgPieces?.license?.name).toBe("BSD-3-Clause")
    expect(catalog.sounds.some((s) => s.slug === "synth")).toBe(true)

    const wkPng = loader.readAsset("pieces/burnett/150/wk.png")
    expect(wkPng).not.toBeNull()
    expect(wkPng!.contentType).toBe("image/png")
    const decoded = PNG.sync.read(wkPng!.bytes)
    expect(decoded.width).toBe(150)
    expect(decoded.height).toBe(150)

    const wkSvg = loader.readAsset("pieces/svg/Chess_klt45.svg")
    expect(wkSvg).not.toBeNull()
    expect(wkSvg!.contentType).toBe("image/svg+xml")

    expect(loader.readAsset("catalog.json")).toBeNull()
    expect(loader.readAsset("../package.json")).toBeNull()
    expect(normalizeRelativeAssetPath("../etc/passwd")).toBeNull()
    expect(normalizeRelativeAssetPath("/etc/passwd")).toBeNull()
    expect(normalizeRelativeAssetPath("a\\b.png")).toBeNull()
  })

  test("rejects symlinks, unlisted files, and disallowed extensions", () => {
    const dir = makeTempDir()
    cpSync(defaultBundledChessAssetsDir(), dir, { recursive: true })
    const secretFile = join(makeTempDir(), "secret.png")
    writeFileSync(secretFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    // Add a symlinked board texture and a disallowed .txt entry in catalog.json
    mkdirSync(join(dir, "boards/sym"), { recursive: true })
    symlinkSync(secretFile, join(dir, "boards/sym/texture.png"))
    writeFileSync(join(dir, "boards/sym/evil.txt"), "forbidden")
    writeFileSync(join(dir, "boards/sym/unlisted.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    const catalogPath = join(dir, "catalog.json")
    const catalog = JSON.parse(Bun.file(catalogPath).size ? require("node:fs").readFileSync(catalogPath, "utf8") : "{}")
    catalog.boards.push({
      name: "Sym",
      slug: "sym",
      preview: "boards/sym/evil.txt",
      texture: "boards/sym/texture.png",
    })
    writeFileSync(catalogPath, JSON.stringify(catalog))

    const loader = new ChessAssetCatalogLoader(dir)
    expect(loader.readAsset("boards/sym/texture.png")).toBeNull()
    expect(loader.readAsset("boards/sym/evil.txt")).toBeNull()
    expect(loader.readAsset("boards/sym/unlisted.png")).toBeNull()
  })

  test("renders deterministic composited PNG snapshots with overlays, badges, eval bar, and non-PNG texture fallback", () => {
    const dir = makeTempDir()
    cpSync(defaultBundledChessAssetsDir(), dir, { recursive: true })
    mkdirSync(join(dir, "boards/sky_and_sea"), { recursive: true })
    writeFileSync(join(dir, "boards/sky_and_sea/texture.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]))

    const catalogPath = join(dir, "catalog.json")
    const catalog = JSON.parse(require("node:fs").readFileSync(catalogPath, "utf8"))
    catalog.boards.push({
      name: "Sky and Sea",
      slug: "sky_and_sea",
      preview: null,
      texture: "boards/sky_and_sea/texture.jpg",
    })
    writeFileSync(catalogPath, JSON.stringify(catalog))

    const loader = new ChessAssetCatalogLoader(dir)
    const renderer = new ChessSnapshotRenderer(loader)

    const request = {
      fen: DEFAULT_CHESS_FEN,
      orientation: "white" as const,
      boardTheme: "green",
      pieceTheme: "burnett",
      arrows: [{ from: "e2", to: "e4", color: "green" as const }],
      highlights: [{ square: "d5", color: "red" as const }],
      lastMove: { from: "g1", to: "f3" },
      badge: { square: "f3", glyph: "!!" as const },
      evalScore: { type: "cp" as const, value: 140 },
      showEvalBar: true,
      showCoords: true,
      size: 512,
    }
    const first = renderer.render(request)
    const second = renderer.render(request)
    expect(first.png.equals(second.png)).toBe(true)
    expect(first.height).toBe(512)
    expect(first.width).toBeGreaterThan(512)

    const decoded = PNG.sync.read(first.png)
    expect(decoded.width).toBe(first.width)
    expect(decoded.height).toBe(first.height)

    // Non-PNG board texture (.jpg) falls back cleanly to procedural board squares without throwing
    const jpgFallback = renderer.render({
      fen: DEFAULT_CHESS_FEN,
      orientation: "black",
      boardTheme: "sky_and_sea",
      pieceTheme: "burnett",
      showEvalBar: false,
      size: 400,
    })
    expect(jpgFallback.width).toBe(400)
    expect(jpgFallback.height).toBe(400)
    expect(PNG.sync.read(jpgFallback.png).width).toBe(400)
  })
})
