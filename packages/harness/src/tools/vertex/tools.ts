import { Schema } from "effect"
import { builtinTool, type Tool, type ToolResult } from "../../agent/tools.ts"
import {
  VertexError,
  extractMapsSources,
  extractResponseText,
  extractWebSources,
  type VertexClient,
  type VertexMapsSource,
  type VertexWebSource,
} from "./client.ts"

const YOUTUBE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"])

const isYouTubeUrl = (value: string): boolean => {
  const parsed = URL.parse(value)
  return (
    parsed !== null &&
    parsed.protocol === "https:" &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.port === "" &&
    YOUTUBE_HOSTS.has(parsed.hostname.toLowerCase())
  )
}

const YouTubeUrl = Schema.String.check(
  Schema.makeFilter((value: string) => isYouTubeUrl(value) || "must be a valid https:// youtube.com or youtu.be URL"),
).annotate({ description: "Public HTTPS YouTube video URL (youtube.com or youtu.be)." })

const MapsSearchArgs = Schema.Struct({
  query: Schema.NonEmptyString.annotate({
    description: "Natural language place, business, route, or geographic search query.",
  }),
  latitude: Schema.optionalKey(
    Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 })).annotate({
      description: "Optional latitude bias (-90 to 90). Must be provided together with longitude.",
    }),
  ),
  longitude: Schema.optionalKey(
    Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 })).annotate({
      description: "Optional longitude bias (-180 to 180). Must be provided together with latitude.",
    }),
  ),
  include_web_search: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Also ground results with Google Search in addition to Google Maps (default: false).",
    }),
  ),
}).check(
  Schema.makeFilter((args: { readonly latitude?: number; readonly longitude?: number }) => {
    const hasLat = args.latitude !== undefined
    const hasLng = args.longitude !== undefined
    return hasLat === hasLng || "latitude and longitude must both be provided together"
  }),
)

const YouTubeSearchArgs = Schema.Struct({
  query: Schema.NonEmptyString.annotate({
    description: "Search query for YouTube videos, channels, or topics.",
  }),
  max_results: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })).annotate({
      description: "Optional maximum number of YouTube video results to target (1 to 10).",
    }),
  ),
})

const YouTubeInspectArgs = Schema.Struct({
  url: YouTubeUrl,
  prompt: Schema.NonEmptyString.annotate({
    description: "Question or instruction describing what to analyze in the video and audio.",
  }),
})

const VertexWebSearchArgs = Schema.Struct({
  query: Schema.NonEmptyString.annotate({
    description: "Natural language search query for grounded web search.",
  }),
  numResults: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })).annotate({
      description: "Optional hint for the number of web results to return.",
    }),
  ),
})

const failed = (name: string, error: unknown): ToolResult => {
  if (!(error instanceof VertexError)) throw error
  const detail = error.status === null ? `upstream ${error.tag}` : `upstream HTTP ${error.status}${error.tag === null ? "" : ` (${error.tag})`}`
  return { outcome: "failed", content: `${name} failed: ${detail}` }
}

const resolveWebSources = async (
  vertex: VertexClient,
  sources: ReadonlyArray<VertexWebSource>,
  signal: AbortSignal,
): Promise<ReadonlyArray<VertexWebSource>> => {
  const uris = sources.map((source) => source.uri).filter((uri): uri is string => uri !== null)
  if (uris.length === 0) return sources
  const resolved = await vertex.unwrapRedirectUrls(uris, signal)
  return sources.map((source) => ({
    ...source,
    uri: source.uri === null ? null : (resolved.get(source.uri) ?? source.uri),
  }))
}

const formatMapsSources = (sources: ReadonlyArray<VertexMapsSource>): string =>
  sources
    .map((source) => {
      const parts: Array<string> = [`- ${source.title ?? "(untitled place)"}`]
      if (source.placeId !== null) parts.push(`placeId: ${source.placeId}`)
      if (source.uri !== null) parts.push(`uri: ${source.uri}`)
      return parts.join(" | ")
    })
    .join("\n")

const formatWebSources = (sources: ReadonlyArray<VertexWebSource>): string =>
  sources
    .map((source) => {
      const parts: Array<string> = [`- ${source.title ?? "(untitled)"}`]
      if (source.domain !== null) parts.push(`(${source.domain})`)
      if (source.uri !== null) parts.push(source.uri)
      return parts.join(" ")
    })
    .join("\n")

/** Google Maps grounding tool backed by Vertex AI Express Mode. */
export const mapsTools = (vertex: VertexClient): ReadonlyArray<Tool> => [
  builtinTool({
    namespace: "maps",
    name: "search",
    permission: "maps",
    codemode: true,
    description:
      "Search Google Maps for places, businesses, addresses, and local details using Vertex AI Maps grounding.",
    args: MapsSearchArgs,
    prepare: (args) => ({ check: { permission: "maps", subjects: [args.query], patterns: [args.query] }, plan: undefined }),
    run: async (args, run) => {
      const includeWeb = args.include_web_search === true
      const tools: Array<Record<string, unknown>> = [{ googleMaps: {} }]
      if (includeWeb) tools.push({ googleSearch: {} })
      const toolConfig =
        args.latitude !== undefined && args.longitude !== undefined
          ? { retrievalConfig: { latLng: { latitude: args.latitude, longitude: args.longitude } } }
          : undefined
      try {
        const body = await vertex.generateContent(
          {
            contents: [{ role: "user", parts: [{ text: args.query }] }],
            tools,
            ...(toolConfig === undefined ? {} : { toolConfig }),
          },
          run.signal,
        )
        const text = extractResponseText(body)
        const mapsSources = extractMapsSources(body)
        const webSources = includeWeb ? await resolveWebSources(vertex, extractWebSources(body), run.signal) : []
        const sections: Array<string> = []
        if (text.length > 0) sections.push(text)
        if (mapsSources.length > 0) sections.push(`Maps Sources:\n${formatMapsSources(mapsSources)}`)
        if (webSources.length > 0) sections.push(`Web Sources:\n${formatWebSources(webSources)}`)
        return { outcome: "success", content: sections.join("\n\n") || "No Maps results found." }
      } catch (error) {
        return failed("maps_search", error)
      }
    },
  }),
]

/** YouTube search and video inspection tools backed by Vertex AI Express Mode. */
export const youtubeTools = (vertex: VertexClient): ReadonlyArray<Tool> => [
  builtinTool({
    namespace: "youtube",
    name: "search",
    permission: "youtube",
    codemode: true,
    description:
      "Search for YouTube videos via Google Search grounding on Vertex AI and return titles, channels, summaries, and unwrapped URLs.",
    args: YouTubeSearchArgs,
    prepare: (args) => ({ check: { permission: "youtube", subjects: [args.query], patterns: [args.query] }, plan: undefined }),
    run: async (args, run) => {
      const countClause = args.max_results === undefined ? "" : ` Return up to ${args.max_results} videos.`
      const prompt = `Find YouTube videos matching: ${args.query}.${countClause} Include video titles, channel names, and concise summaries.`
      try {
        const body = await vertex.generateContent(
          {
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            tools: [{ googleSearch: {} }],
          },
          run.signal,
        )
        const text = extractResponseText(body)
        const resolved = await resolveWebSources(vertex, extractWebSources(body), run.signal)
        const prioritized = [...resolved].sort((a, b) => {
          const aYt = a.uri !== null && isYouTubeUrl(a.uri) ? 0 : 1
          const bYt = b.uri !== null && isYouTubeUrl(b.uri) ? 0 : 1
          return aYt - bYt
        })
        const limited = args.max_results === undefined ? prioritized : prioritized.slice(0, args.max_results)
        const sections: Array<string> = []
        if (text.length > 0) sections.push(text)
        if (limited.length > 0) sections.push(`Sources:\n${formatWebSources(limited)}`)
        return { outcome: "success", content: sections.join("\n\n") || "No YouTube results found." }
      } catch (error) {
        return failed("youtube_search", error)
      }
    },
  }),
  builtinTool({
    namespace: "youtube",
    name: "inspect",
    permission: "youtube",
    codemode: true,
    description:
      "Inspect a public YouTube video URL using Vertex AI multimodal video/audio understanding.",
    args: YouTubeInspectArgs,
    prepare: (args) => ({ check: { permission: "youtube", subjects: [args.url], patterns: [args.url] }, plan: undefined }),
    run: async (args, run) => {
      try {
        const body = await vertex.generateContent(
          {
            contents: [
              {
                role: "user",
                parts: [
                  // Vertex AI requires mimeType "video/mp4" for YouTube fileUri parts.
                  { fileData: { fileUri: args.url, mimeType: "video/mp4" } },
                  { text: args.prompt },
                ],
              },
            ],
          },
          run.signal,
        )
        const text = extractResponseText(body)
        return { outcome: "success", content: text || "No analysis returned for the provided video." }
      } catch (error) {
        return failed("youtube_inspect", error)
      }
    },
  }),
]

/** Built-in `web_search` tool backed by Vertex AI Google Search grounding. */
export const vertexWebSearchTool = (vertex: VertexClient): Tool =>
  builtinTool({
    namespace: "web",
    name: "search",
    permission: "web",
    codemode: true,
    description:
      "Search the web for any topic using Google Search grounding on Vertex AI and return grounded content with source URLs.",
    args: VertexWebSearchArgs,
    prepare: (args) => ({ check: { permission: "web", subjects: [args.query], patterns: [args.query] }, plan: undefined }),
    run: async (args, run) => {
      const prompt =
        args.numResults === undefined
          ? args.query
          : `${args.query}\n\nProvide up to ${args.numResults} relevant results with concise summaries.`
      try {
        const body = await vertex.generateContent(
          {
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            tools: [{ googleSearch: {} }],
          },
          run.signal,
        )
        const text = extractResponseText(body)
        const resolved = await resolveWebSources(vertex, extractWebSources(body), run.signal)
        const limited = args.numResults === undefined ? resolved : resolved.slice(0, args.numResults)
        const sections: Array<string> = []
        if (text.length > 0) sections.push(text)
        if (limited.length > 0) sections.push(`Sources:\n${formatWebSources(limited)}`)
        return { outcome: "success", content: sections.join("\n\n") || "No search results found. Please try a different query." }
      } catch (error) {
        return failed("web_search", error)
      }
    },
  })
