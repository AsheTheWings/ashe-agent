import { describe, expect, test } from "bun:test"
import { CHESS_TOOL_DECLARATIONS } from "@ashe-agent/web-chess/server"
import { ARTIFACT_TOOL_DECLARATIONS } from "../src/artifacts/tools.ts"

describe("web client tool JSON schemas", () => {
  test("every artifact_* and chess_* declaration emits an object root schema with an object properties map when closed", () => {
    const declarations = [
      ...ARTIFACT_TOOL_DECLARATIONS.map((tool) => ({ fullName: `artifact_${tool.name}`, tool })),
      ...CHESS_TOOL_DECLARATIONS.map((tool) => ({ fullName: `chess_${tool.name}`, tool })),
    ]
    expect(declarations.length).toBeGreaterThan(0)

    for (const { fullName, tool } of declarations) {
      const schema = tool.inputSchema
      expect(schema.type, `${fullName} root type`).toBe("object")
      if (schema.additionalProperties === false) {
        expect(schema.properties, `${fullName} properties map`).toBeObject()
        expect(Array.isArray(schema.properties), `${fullName} properties not array`).toBe(false)
      }
    }
  })
})
