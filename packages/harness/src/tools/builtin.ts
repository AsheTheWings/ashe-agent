import { Redacted } from "effect"
import type { AgentDbStore } from "../agent-dbs/store.ts"
import type { Tool } from "../agent/tools.ts"
import { contextTools, type ContextToolPort } from "../context/tools.ts"
import { skillTool } from "../titles/skill-tool.ts"
import { executeTool } from "./codemode/execute.ts"
import { dbTools } from "./db/index.ts"
import { fileTools } from "./file/index.ts"
import type { FileReadOptions } from "./file/read-tool.ts"
import { sessionTools, type SessionToolHost } from "./session/index.ts"
import { shellTools, type ShellProcesses } from "./shell/index.ts"
import { exaClient, webTools, type ExaClient } from "./web/index.ts"

export interface BuiltinToolInputs {
  readonly shellYieldMs: number
  readonly shellMaxOutputTokens: number
  readonly exaBaseUrl: string
  readonly exaApiKey: Redacted.Redacted<string> | null
  readonly skillRoots: ReadonlyArray<string>
  readonly fileRead?: FileReadOptions
}

/** The built-in tools serve offers: file, shell, and skill tools always, web tools exactly when an Exa key is delivered. */
export const builtinTools = (inputs: BuiltinToolInputs, processes: ShellProcesses, fetchFn: typeof fetch = fetch): ReadonlyArray<Tool> => [
  ...fileTools(inputs.fileRead),
  skillTool(inputs.skillRoots),
  ...shellTools(processes, { yieldMs: inputs.shellYieldMs, maxOutputTokens: inputs.shellMaxOutputTokens }),
  ...(inputs.exaApiKey === null ? [] : webTools(exaClient(inputs.exaBaseUrl, Redacted.value(inputs.exaApiKey), fetchFn))),
]

/**
 * Every built-in tool name the harness can offer across all namespaces
 * (file, skill, shell, web, execute, context, session, db),
 * derived directly from the real tool builders.
 */
export const allBuiltinToolNames = (): ReadonlySet<string> =>
  new Set(
    [
      ...fileTools(),
      skillTool([]),
      ...shellTools({} as ShellProcesses, { yieldMs: 10_000, maxOutputTokens: 10_000 }),
      ...webTools({} as ExaClient),
      executeTool(() => [], {}),
      ...contextTools({} as ContextToolPort),
      ...sessionTools({} as SessionToolHost),
      ...dbTools({} as AgentDbStore),
    ].map((tool) => tool.spec.name),
  )
