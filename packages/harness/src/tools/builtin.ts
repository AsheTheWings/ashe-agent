import { Redacted } from "effect"
import type { AgentDbStore } from "../agent-dbs/store.ts"
import type { Tool } from "../agent/tools.ts"
import { contextTools, type ContextToolPort } from "../context/tools.ts"
import { skillTool } from "../titles/skill-tool.ts"
import { executeTool } from "./codemode/execute.ts"
import { dbTools } from "./db/index.ts"
import { fileTools } from "./file/index.ts"
import type { FileReadOptions } from "./file/read-tool.ts"
import type { ImageGenModels } from "../inputs/shapes.ts"
import { imageGenClient, imageGenTool, resolveImageGenConfig, type ImageGenClient } from "./image-gen/index.ts"
import { sessionTools, type SessionToolHost } from "./session/index.ts"
import { shellTools, type ShellProcesses } from "./shell/index.ts"
import { exaClient, webTools, type ExaClient } from "./web/index.ts"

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
  readonly skillRoots: ReadonlyArray<string>
  readonly fileRead?: FileReadOptions
}

/** The built-in tools serve offers: file, shell, and skill tools always; web and image_gen when their API keys are delivered. */
export const builtinTools = (inputs: BuiltinToolInputs, processes: ShellProcesses, fetchFn: typeof fetch = fetch): ReadonlyArray<Tool> => [
  ...fileTools(inputs.fileRead),
  skillTool(inputs.skillRoots),
  ...shellTools(processes, { yieldMs: inputs.shellYieldMs, maxOutputTokens: inputs.shellMaxOutputTokens }),
  ...(inputs.exaApiKey === null ? [] : webTools(exaClient(inputs.exaBaseUrl, Redacted.value(inputs.exaApiKey), fetchFn))),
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

/**
 * Every built-in tool name the harness can offer across all namespaces
 * (file, skill, shell, web, image_gen, execute, context, session, db),
 * derived directly from the real tool builders.
 */
export const allBuiltinToolNames = (): ReadonlySet<string> =>
  new Set(
    [
      ...fileTools(),
      skillTool([]),
      ...shellTools({} as ShellProcesses, { yieldMs: 10_000, maxOutputTokens: 10_000 }),
      ...webTools({} as ExaClient),
      imageGenTool({} as ImageGenClient),
      executeTool(() => [], {}),
      ...contextTools({} as ContextToolPort),
      ...sessionTools({} as SessionToolHost),
      ...dbTools({} as AgentDbStore),
    ].map((tool) => tool.spec.name),
  )
