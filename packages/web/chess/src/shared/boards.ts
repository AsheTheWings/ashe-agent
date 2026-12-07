export type RgbColor = readonly [number, number, number]

export type ProceduralBoardPalette = {
  readonly slug: string
  readonly name: string
  readonly light: string
  readonly dark: string
  readonly coordLight: string
  readonly coordDark: string
}

export const PROCEDURAL_BOARD_PALETTES: ReadonlyArray<ProceduralBoardPalette> = [
  { slug: "green", name: "Green", light: "#eeeed2", dark: "#769656", coordLight: "#769656", coordDark: "#eeeed2" },
  { slug: "brown", name: "Brown", light: "#f0d9b5", dark: "#b58863", coordLight: "#b58863", coordDark: "#f0d9b5" },
  { slug: "walnut", name: "Walnut", light: "#d8be98", dark: "#7c5436", coordLight: "#7c5436", coordDark: "#d8be98" },
  { slug: "icy_sea", name: "Icy Sea", light: "#dee3e6", dark: "#7b9eb0", coordLight: "#5c7d8e", coordDark: "#dee3e6" },
  { slug: "glass", name: "Glass", light: "#d6dde5", dark: "#6d7d8f", coordLight: "#4d5c6c", coordDark: "#e6edf3" },
  { slug: "blue", name: "Blue", light: "#e3eaf2", dark: "#4b7399", coordLight: "#3d6082", coordDark: "#e3eaf2" },
]

export const DEFAULT_BOARD_PALETTE: ProceduralBoardPalette = PROCEDURAL_BOARD_PALETTES[0]!

export const boardPaletteFor = (
  slug: string | null | undefined,
  override?: {
    readonly light?: string | null
    readonly dark?: string | null
    readonly coordLight?: string | null
    readonly coordDark?: string | null
  },
): ProceduralBoardPalette => {
  const known = PROCEDURAL_BOARD_PALETTES.find((entry) => entry.slug === slug) ?? DEFAULT_BOARD_PALETTE
  if (override?.light && override?.dark) {
    return {
      slug: slug ?? known.slug,
      name: known.name,
      light: override.light,
      dark: override.dark,
      coordLight: override.coordLight ?? override.dark,
      coordDark: override.coordDark ?? override.light,
    }
  }
  return known
}

export const parseHexColor = (hex: string, fallback: RgbColor = [118, 150, 86]): RgbColor => {
  const clean = hex.trim().replace(/^#/, "")
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return fallback
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ] as const
}
