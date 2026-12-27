import { describe, expect, test } from "bun:test"
import type { AgentDbStore } from "../src/agent-dbs/store.ts"
import type { Tool } from "../src/agent/tools.ts"
import { contextTools, type ContextToolPort } from "../src/context/tools.ts"
import { skillTool } from "../src/titles/skill-tool.ts"
import { allBuiltinToolNames } from "../src/tools/builtin.ts"
import { browserTools, type BrowserManager } from "../src/tools/browser/index.ts"
import { executeTool } from "../src/tools/codemode/execute.ts"
import { dbTools } from "../src/tools/db/index.ts"
import { fileTools } from "../src/tools/file/index.ts"
import { imageGenTool, type ImageGenClient } from "../src/tools/image-gen/index.ts"
import { sessionTools, type SessionToolHost } from "../src/tools/session/index.ts"
import { shellTools, type ShellProcesses } from "../src/tools/shell/index.ts"
import { mapsTools, vertexWebSearchTool, youtubeTools, type VertexClient } from "../src/tools/vertex/index.ts"
import { webTools, type ExaClient } from "../src/tools/web/index.ts"

const allBuiltinTools = (): ReadonlyArray<Tool> => [
  ...fileTools(),
  skillTool([]),
  ...shellTools({} as ShellProcesses, { yieldMs: 10_000, maxOutputTokens: 10_000 }),
  ...webTools({} as ExaClient),
  vertexWebSearchTool({} as VertexClient),
  ...mapsTools({} as VertexClient),
  ...youtubeTools({} as VertexClient),
  imageGenTool({} as ImageGenClient),
  executeTool(() => [], {}),
  ...contextTools({} as ContextToolPort),
  ...sessionTools({} as SessionToolHost),
  ...dbTools({} as AgentDbStore),
  ...browserTools({} as BrowserManager),
]

describe("built-in tool JSON schemas", () => {
  test("every built-in tool across all namespaces emits an object root schema with an object properties map when closed", () => {
    const tools = allBuiltinTools()
    expect([...new Set(tools.map((tool) => tool.spec.name))].sort()).toEqual([...allBuiltinToolNames()].sort())

    for (const tool of tools) {
      const schema = tool.spec.parameters
      expect(schema.type, `${tool.spec.name} root type`).toBe("object")
      if (schema.additionalProperties === false) {
        expect(schema.properties, `${tool.spec.name} properties map`).toBeObject()
        expect(Array.isArray(schema.properties), `${tool.spec.name} properties not array`).toBe(false)
      }
    }
  })
})
