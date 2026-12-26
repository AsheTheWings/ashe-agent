/** A minimal Vertex AI Express Mode REST client: x-goog-api-key auth, no query keys, and errors that never leak the key. */

const TIMEOUT_MS = 120_000
const REDIRECT_TIMEOUT_MS = 5_000
const GROUNDING_REDIRECT_HOST = "vertexaisearch.cloud.google.com"
const GROUNDING_REDIRECT_PREFIX = "/grounding-api-redirect/"

export type VertexThinkingLevel = "MINIMAL" | "LOW" | "MEDIUM" | "HIGH"

/** A failed Vertex AI request: its HTTP status and error status tag when Vertex answered, else the transport failure class. */
export class VertexError extends Error {
  constructor(
    readonly status: number | null,
    readonly tag: string | null,
  ) {
    super(status === null ? (tag ?? "unavailable") : `HTTP ${status}${tag === null ? "" : ` (${tag})`}`)
    this.name = "VertexError"
  }
}

export interface VertexClientConfig {
  readonly baseUrl: string
  readonly apiKey: string
  readonly model: string
  readonly thinkingLevel: VertexThinkingLevel
}

export interface VertexGenerateOptions {
  readonly contents: ReadonlyArray<Record<string, unknown>>
  readonly tools?: ReadonlyArray<Record<string, unknown>>
  readonly toolConfig?: Record<string, unknown>
}

export interface VertexMapsSource {
  readonly title: string | null
  readonly placeId: string | null
  readonly uri: string | null
}

export interface VertexWebSource {
  readonly title: string | null
  readonly domain: string | null
  readonly uri: string | null
}

export interface VertexClient {
  generateContent(options: VertexGenerateOptions, signal: AbortSignal): Promise<Record<string, unknown>>
  unwrapRedirectUrl(uri: string, signal: AbortSignal): Promise<string>
  unwrapRedirectUrls(uris: ReadonlyArray<string>, signal: AbortSignal): Promise<ReadonlyMap<string, string>>
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

const asString = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null)

export const isGroundingRedirectUrl = (uri: string): boolean => {
  const parsed = URL.parse(uri)
  return (
    parsed !== null &&
    (parsed.protocol === "https:" || parsed.protocol === "http:") &&
    parsed.hostname === GROUNDING_REDIRECT_HOST &&
    parsed.pathname.startsWith(GROUNDING_REDIRECT_PREFIX)
  )
}

const resolveLocation = (location: string, baseUri: string): string | null => {
  const resolved = URL.parse(location, baseUri)
  if (resolved === null) return null
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null
  return resolved.toString()
}

/**
 * Creates a Vertex AI Express Mode client sending `x-goog-api-key` in headers (never in URLs),
 * with `generationConfig.thinkingConfig.thinkingLevel` and parallel no-follow redirect unwrapping.
 */
export const vertexClient = (config: VertexClientConfig, fetchFn: typeof fetch = fetch): VertexClient => {
  const baseUrl = config.baseUrl.replace(/\/+$/, "")
  const endpoint = `${baseUrl}/${encodeURIComponent(config.model)}:generateContent`

  const unwrapRedirectUrl = async (uri: string, signal: AbortSignal): Promise<string> => {
    if (!isGroundingRedirectUrl(uri)) return uri
    try {
      const response = await fetchFn(uri, {
        method: "HEAD",
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(REDIRECT_TIMEOUT_MS)]),
      })
      const location = response.headers.get("location")
      if (location === null) return uri
      return resolveLocation(location, uri) ?? uri
    } catch (error) {
      if (signal.aborted) throw error
      return uri
    }
  }

  return {
    async generateContent(options, signal) {
      const payload: Record<string, unknown> = {
        contents: options.contents,
        generationConfig: {
          thinkingConfig: {
            thinkingLevel: config.thinkingLevel,
          },
        },
      }
      if (options.tools !== undefined && options.tools.length > 0) {
        payload.tools = options.tools
      }
      if (options.toolConfig !== undefined) {
        payload.toolConfig = options.toolConfig
      }

      let response: Response
      let text: string
      try {
        response = await fetchFn(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-goog-api-key": config.apiKey,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
        })
        text = await response.text()
      } catch (error) {
        if (signal.aborted) throw error
        throw new VertexError(null, error instanceof DOMException && error.name === "TimeoutError" ? "timeout" : "unavailable")
      }

      const body = record(parse(text))
      if (!response.ok) {
        const errorObj = record(body?.error)
        const tag = asString(errorObj?.status)
        throw new VertexError(response.status, tag)
      }
      if (body === null) throw new VertexError(response.status, "non-JSON response")
      return body
    },

    unwrapRedirectUrl,

    async unwrapRedirectUrls(uris, signal) {
      const unique = [...new Set(uris.filter((uri) => uri.length > 0))]
      const entries = await Promise.all(
        unique.map(async (uri) => [uri, await unwrapRedirectUrl(uri, signal)] as const),
      )
      return new Map(entries)
    },
  }
}

const firstCandidate = (body: Record<string, unknown>): Record<string, unknown> | null => {
  const candidates = Array.isArray(body.candidates) ? body.candidates : []
  return candidates.length > 0 ? record(candidates[0]) : null
}

const groundingChunks = (body: Record<string, unknown>): ReadonlyArray<Record<string, unknown>> => {
  const metadata = record(firstCandidate(body)?.groundingMetadata)
  if (metadata === null || !Array.isArray(metadata.groundingChunks)) return []
  return metadata.groundingChunks.map(record).filter((entry) => entry !== null)
}

/** Extracts concatenated text parts from the first Vertex AI candidate. */
export const extractResponseText = (body: Record<string, unknown>): string => {
  const content = record(firstCandidate(body)?.content)
  const parts = Array.isArray(content?.parts) ? content.parts : []
  const texts: Array<string> = []
  for (const part of parts) {
    const text = asString(record(part)?.text)
    if (text !== null) texts.push(text)
  }
  return texts.join("\n").trim()
}

/** Extracts deduplicated Google Maps grounding sources from `groundingChunks[].maps`. */
export const extractMapsSources = (body: Record<string, unknown>): ReadonlyArray<VertexMapsSource> => {
  const seen = new Set<string>()
  const sources: Array<VertexMapsSource> = []
  for (const chunk of groundingChunks(body)) {
    const maps = record(chunk.maps)
    if (maps === null) continue
    const title = asString(maps.title)
    const placeId = asString(maps.placeId)
    const uri = asString(maps.uri)
    if (title === null && placeId === null && uri === null) continue
    const key = placeId ?? uri ?? title!
    if (seen.has(key)) continue
    seen.add(key)
    sources.push({ title, placeId, uri })
  }
  return sources
}

/** Extracts deduplicated web grounding sources from `groundingChunks[].web`. */
export const extractWebSources = (body: Record<string, unknown>): ReadonlyArray<VertexWebSource> => {
  const seen = new Set<string>()
  const sources: Array<VertexWebSource> = []
  for (const chunk of groundingChunks(body)) {
    const web = record(chunk.web)
    if (web === null) continue
    const title = asString(web.title)
    const domain = asString(web.domain)
    const uri = asString(web.uri)
    if (title === null && domain === null && uri === null) continue
    const key = uri ?? `${domain ?? ""}\0${title ?? ""}`
    if (seen.has(key)) continue
    seen.add(key)
    sources.push({ title, domain, uri })
  }
  return sources
}
