import { WEB_CHESS_ASSETS_PATH, type ChessAssetCatalog, type ChessSoundKey } from "../shared/types.ts"

export type { ChessSoundKey }

type WebAudioParamLike = {
  setValueAtTime(value: number, startTime: number): void
  linearRampToValueAtTime(value: number, endTime: number): void
  exponentialRampToValueAtTime(value: number, endTime: number): void
}

type WebOscillatorLike = {
  type: "sine" | "square" | "sawtooth" | "triangle"
  readonly frequency: WebAudioParamLike
  connect(dest: unknown): void
  start(when?: number): void
  stop(when?: number): void
}

type WebGainLike = {
  readonly gain: WebAudioParamLike
  connect(dest: unknown): void
}

type WebBufferSourceLike = {
  buffer: unknown
  connect(dest: unknown): void
  start(when?: number): void
}

type WebAudioContextLike = {
  readonly currentTime: number
  readonly state: string
  readonly destination: unknown
  resume(): Promise<void>
  close(): Promise<void>
  createOscillator(): WebOscillatorLike
  createGain(): WebGainLike
  createBufferSource(): WebBufferSourceLike
  decodeAudioData(audioData: ArrayBuffer): Promise<unknown>
}

type AudioContextCtor = new () => WebAudioContextLike

const getAudioContextCtor = (): AudioContextCtor | null => {
  const g = globalThis as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor }
  return g.AudioContext ?? g.webkitAudioContext ?? null
}

const SOUND_CANDIDATES: Readonly<Record<ChessSoundKey, ReadonlyArray<string>>> = {
  move: ["move-self.mp3", "move.mp3"],
  capture: ["capture.mp3"],
  check: ["move-check.mp3", "check.mp3"],
  castle: ["castle.mp3", "move-self.mp3", "move.mp3"],
  promote: ["promote.mp3", "move-self.mp3", "move.mp3"],
  gameEnd: ["game-end.mp3", "notify.mp3"],
}

/**
 * Pure Web Audio API chess sound engine.
 * Synthesizes crisp board/move cues locally and optionally decodes
 * authenticated external `.mp3` buffers without requiring `<audio>` elements.
 */
export class ChessSoundEngine {
  private ctx: WebAudioContextLike | null = null
  private readonly bufferCache = new Map<string, unknown>()
  private readonly pending = new Map<string, Promise<unknown | null>>()

  private ensureContext(): WebAudioContextLike | null {
    const Ctor = getAudioContextCtor()
    if (Ctor === null) return null
    if (this.ctx === null) {
      try {
        this.ctx = new Ctor()
      } catch {
        return null
      }
    }
    if (this.ctx.state === "suspended") {
      void this.ctx.resume().catch(() => {})
    }
    return this.ctx
  }

  private playSynth(ctx: WebAudioContextLike, key: ChessSoundKey): void {
    const now = ctx.currentTime
    const playTone = (
      freqStart: number,
      freqEnd: number,
      duration: number,
      gainPeak: number,
      type: WebOscillatorLike["type"],
      offset = 0,
    ) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = type
      osc.frequency.setValueAtTime(freqStart, now + offset)
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), now + offset + duration)
      gain.gain.setValueAtTime(0.0001, now + offset)
      gain.gain.linearRampToValueAtTime(gainPeak, now + offset + 0.006)
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + duration)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(now + offset)
      osc.stop(now + offset + duration + 0.01)
    }

    switch (key) {
      case "move":
        playTone(210, 120, 0.065, 0.16, "triangle")
        break
      case "capture":
        playTone(170, 75, 0.085, 0.22, "sawtooth")
        playTone(290, 140, 0.045, 0.12, "triangle", 0.01)
        break
      case "check":
        playTone(660, 520, 0.11, 0.14, "sine")
        playTone(880, 740, 0.09, 0.1, "triangle", 0.04)
        break
      case "castle":
        playTone(220, 130, 0.055, 0.14, "triangle", 0)
        playTone(260, 150, 0.055, 0.14, "triangle", 0.07)
        break
      case "promote":
        playTone(440, 660, 0.09, 0.13, "sine", 0)
        playTone(660, 880, 0.12, 0.13, "sine", 0.07)
        break
      case "gameEnd":
        playTone(440, 392, 0.14, 0.13, "sine", 0)
        playTone(392, 330, 0.22, 0.14, "sine", 0.12)
        break
    }
  }

  private async loadExternalBuffer(
    ctx: WebAudioContextLike,
    relPath: string,
    fetchAuthed: (path: string, init?: RequestInit) => Promise<Response>,
  ): Promise<unknown | null> {
    const cached = this.bufferCache.get(relPath)
    if (cached !== undefined) return cached
    const existing = this.pending.get(relPath)
    if (existing !== undefined) return await existing

    const task = (async (): Promise<unknown | null> => {
      try {
        const res = await fetchAuthed(`${WEB_CHESS_ASSETS_PATH}/${relPath}`)
        if (!res.ok) return null
        const raw = await res.arrayBuffer()
        const decoded = await ctx.decodeAudioData(raw.slice(0))
        this.bufferCache.set(relPath, decoded)
        return decoded
      } catch {
        return null
      } finally {
        this.pending.delete(relPath)
      }
    })()

    this.pending.set(relPath, task)
    return await task
  }

  async play(options: {
    readonly key: ChessSoundKey
    readonly muted: boolean
    readonly soundTheme: string
    readonly catalog: ChessAssetCatalog | null
    readonly fetchAuthed: (path: string, init?: RequestInit) => Promise<Response>
  }): Promise<void> {
    if (options.muted) return
    const ctx = this.ensureContext()
    if (ctx === null) return

    const pack = options.catalog?.sounds.find((t) => t.slug === options.soundTheme)
    if (pack !== undefined && pack.dir !== null && pack.files.length > 0) {
      const candidates = SOUND_CANDIDATES[options.key]
      const file = candidates.find((c) => pack.files.includes(c))
      if (file !== undefined) {
        const relPath = `${pack.dir.replace(/\/+$/, "")}/${file}`
        const buf = await this.loadExternalBuffer(ctx, relPath, options.fetchAuthed)
        if (this.ctx !== ctx || ctx.state === "closed") return
        if (buf !== null) {
          try {
            const src = ctx.createBufferSource()
            src.buffer = buf
            src.connect(ctx.destination)
            src.start(0)
          } catch {
            // AudioContext closed or unavailable during playback
          }
          return
        }
      }
    }

    if (this.ctx !== ctx || ctx.state === "closed") return
    try {
      this.playSynth(ctx, options.key)
    } catch {
      // AudioContext closed or unavailable during playback
    }
  }

  dispose(): void {
    this.bufferCache.clear()
    if (this.ctx !== null) {
      void this.ctx.close().catch(() => {})
      this.ctx = null
    }
  }
}
