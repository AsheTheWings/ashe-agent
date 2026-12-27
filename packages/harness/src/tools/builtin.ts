import { Redacted } from "effect"
import type { AgentDbStore } from "../agent-dbs/store.ts"
import type { Tool } from "../agent/tools.ts"
import { contextTools, type ContextToolPort } from "../context/tools.ts"
import { skillTool } from "../titles/skill-tool.ts"
import { browserTools, type BrowserManager } from "./browser/index.ts"
import { executeTool } from "./codemode/execute.ts"
import { dbTools } from "./db/index.ts"
import { fileTools } from "./file/index.ts"
import type { FileReadOptions } from "./file/read-tool.ts"
import type { ImageGenModels } from "../inputs/shapes.ts"
import { imageGenClient, imageGenTool, resolveImageGenConfig, type ImageGenClient } from "./image-gen/index.ts"
import { sessionTools, type SessionToolHost } from "./session/index.ts"
import { shellTools, type ShellProcesses } from "./shell/index.ts"
import {
  mapsTools,
  vertexClient,
  vertexWebSearchTool,
  youtubeTools,
  type VertexClient,
  type VertexThinkingLevel,
} from "./vertex/index.ts"
import { exaClient, webFetchTool, webTools, type ExaClient } from "./web/index.ts"
import type { WebSearchProvider } from "../inputs/shapes.ts"

const DEFAULT_VERTEX_BASE_URL = "https://aiplatform.googleapis.com/v1beta1/publishers/google/models"
const DEFAULT_VERTEX_MODEL = "gemini-3-flash-preview"
const DEFAULT_VERTEX_THINKING_LEVEL: VertexThinkingLevel = "LOW"

export interface BuiltinToolInputs {
  readonly shellYieldMs: number
  readonly shellMaxOutputTokens: number
  readonly exaBaseUrl: string
  readonly exaApiKey: Redacted.Redacted<string> | null
  readonly imageGenBaseUrl?: string
  readonly imageGenApiKey?: Redacted.Redacted<string> | null
  readonly imageGenModel?: string | null
  readonly imageGenModels?: ImageGenModels | null
  readonly imageGenSaveRoot?: string | null
  readonly vertexBaseUrl?: string
  readonly vertexApiKey?: Redacted.Redacted<string> | null
  readonly vertexModel?: string
  readonly vertexThinkingLevel?: VertexThinkingLevel
  readonly webSearchProvider?: WebSearchProvider
  readonly skillRoots: ReadonlyArray<string>
  readonly fileRead?: FileReadOptions
  readonly browserManager?: BrowserManager | null
}

/**
 * The built-in tools serve offers:
 * - file, shell, and skill tools always
 * - `web_search` backed by Exa or Vertex per `webSearchProvider` (`auto` prefers Exa, falls back to Vertex)
 * - `web_fetch` whenever an Exa key is delivered
 * - `maps_search`, `youtube_search`, and `youtube_inspect` whenever a Vertex API key is delivered
 * - `image_gen` whenever an image generation API key is delivered
 * - `browser_*` tools (Code Mode default) whenever a `BrowserManager` is configured
 */
export const builtinTools = (inputs: BuiltinToolInputs, processes: ShellProcesses, fetchFn: typeof fetch = fetch): ReadonlyArray<Tool> => {
  const provider = inputs.webSearchProvider ?? "auto"
  const exa = inputs.exaApiKey === null ? null : exaClient(inputs.exaBaseUrl, Redacted.value(inputs.exaApiKey), fetchFn)
  const vertex =
    inputs.vertexApiKey === undefined || inputs.vertexApiKey === null
      ? null
      : vertexClient(
          {
            baseUrl: inputs.vertexBaseUrl ?? DEFAULT_VERTEX_BASE_URL,
            apiKey: Redacted.value(inputs.vertexApiKey),
            model: inputs.vertexModel ?? DEFAULT_VERTEX_MODEL,
            thinkingLevel: inputs.vertexThinkingLevel ?? DEFAULT_VERTEX_THINKING_LEVEL,
          },
          fetchFn,
        )

  const useVertexForWebSearch = vertex !== null && (provider === "vertex" || (provider === "auto" && exa === null))
  const useExaForWebSearch = exa !== null && !useVertexForWebSearch && (provider === "exa" || provider === "auto")

  const web: Array<Tool> = []
  if (useExaForWebSearch) {
    web.push(...webTools(exa))
  } else if (useVertexForWebSearch) {
    web.push(vertexWebSearchTool(vertex))
    if (exa !== null) web.push(webFetchTool(exa))
  } else if (exa !== null) {
    web.push(webFetchTool(exa))
  }

  return [
    ...fileTools(inputs.fileRead),
    skillTool(inputs.skillRoots),
    ...shellTools(processes, { yieldMs: inputs.shellYieldMs, maxOutputTokens: inputs.shellMaxOutputTokens }),
    ...web,
    ...(vertex === null ? [] : [...mapsTools(vertex), ...youtubeTools(vertex)]),
    ...(inputs.browserManager === undefined || inputs.browserManager === null
      ? []
      : browserTools(inputs.browserManager)),
    ...(inputs.imageGenApiKey === undefined || inputs.imageGenApiKey === null
      ? []
      : [
          (() => {
            const resolved = resolveImageGenConfig({
              model: inputs.imageGenModel ?? null,
              models: inputs.imageGenModels ?? null,
            })
            return imageGenTool(
              imageGenClient(
                {
                  baseUrl: inputs.imageGenBaseUrl ?? "http://127.0.0.1:8317/v1",
                  apiKey: Redacted.value(inputs.imageGenApiKey),
                  model: resolved.defaultModel,
                  models: resolved.models,
                },
                fetchFn,
              ),
              {
                saveRoot: inputs.imageGenSaveRoot ?? null,
                defaultModel: resolved.defaultModel,
                models: resolved.models,
              },
            )
          })(),
        ]),
  ]
}

/**
 * Every built-in tool name the harness can offer across all namespaces
 * (file, skill, shell, web, maps, youtube, image_gen, execute, context, session, db),
 * derived directly from the real tool builders.
 */
export const allBuiltinToolNames = (): ReadonlySet<string> =>
  new Set(
    [
      ...fileTools(),
      skillTool([]),
      ...shellTools({} as ShellProcesses, { yieldMs: 10_000, maxOutputTokens: 10_000 }),
      ...webTools({} as ExaClient),
      ...mapsTools({} as VertexClient),
      ...youtubeTools({} as VertexClient),
      imageGenTool({} as ImageGenClient),
      executeTool(() => [], {}),
      ...contextTools({} as ContextToolPort),
      ...sessionTools({} as SessionToolHost),
      ...dbTools({} as AgentDbStore),
      ...browserTools({} as BrowserManager),
    ].map((tool) => tool.spec.name),
  )
