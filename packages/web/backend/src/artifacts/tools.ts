import type { ClientToolDeclaration, ClientToolOutcome } from "@ashe-agent/protocol"
import { parseSessionWindowTarget, type ArtifactCommandDeclaration, type SessionWindowTarget } from "@ashe-agent/web-shared/artifacts"
import { ArtifactCompileError } from "./compiler.ts"
import { WebArtifactServiceError, type WebArtifactService } from "./service.ts"
import { ArtifactStoreError } from "./store.ts"

export const WEB_HARNESS_CLIENT_PROVIDER_ID = "ashe-agent-web" as const
export const WEB_ARTIFACT_NAMESPACE = "artifact" as const
export const WEB_ARTIFACT_PERMISSION = "artifact" as const

const commandDeclarationSchema = {
  type: "object",
  additionalProperties: false,
  required: ["name", "description"],
  properties: {
    name: { type: "string", minLength: 1 },
    description: { type: "string" },
    inputSchema: { type: "object" },
  },
}

const windowTargetSchema = {
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["kind", "artifactId"],
      properties: {
        kind: { const: "app" },
        artifactId: { type: "string", minLength: 1 },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["kind", "contentId", "referenceId", "title", "mediaType"],
      properties: {
        kind: { const: "document" },
        contentId: { type: "string", minLength: 1 },
        referenceId: { type: "string", minLength: 1 },
        title: { type: "string" },
        mediaType: { type: "string", minLength: 1 },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["kind", "app", "ref", "title"],
      properties: {
        kind: { const: "builtin" },
        app: { type: "string", minLength: 1 },
        ref: { type: "string", minLength: 1 },
        title: { type: "string" },
        focus: { type: "object" },
      },
    },
  ],
}

/** The 8 direct-only `artifact_*` tools registered by `packages/web/backend` over `/v1/ws`. */
export const ARTIFACT_TOOL_DECLARATIONS: ReadonlyArray<ClientToolDeclaration> = [
  {
    name: "create",
    description:
      "Create an owner-scoped custom React/TSX app artifact, compile it, link it to this session, and optionally open it in the Secondary Window.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "sourceCode"],
      properties: {
        title: { type: "string", minLength: 1, description: "Display title of the custom app artifact." },
        sourceCode: { type: "string", minLength: 1, description: "Single-file React/TSX source exporting a default component." },
        description: { type: "string", description: "Short summary of what the artifact shows." },
        initialState: { description: "Initial durable JSON state (default {})." },
        commands: { type: "array", items: commandDeclarationSchema, description: "Declared interactive client commands." },
        networkAllowlist: {
          type: "array",
          items: { type: "string" },
          description: "Optional public https:// origins allowed for iframe fetch.",
        },
        open: { type: "boolean", description: "Open the new artifact in the session Secondary Window (default true)." },
      },
    },
    extraPermissions: [
      {
        permission: "artifact_network",
        argArrayField: "networkAllowlist",
        explicitAsk: true,
        format: "public_https_origin",
      },
    ],
  },
  {
    name: "update",
    description:
      "Update an artifact's definition (title, description, TSX sourceCode, commands, or networkAllowlist). Use artifact_interact for runtime state.",
    subjectField: "artifactId",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["artifactId"],
      properties: {
        artifactId: { type: "string", minLength: 1, description: "Target artifact id." },
        title: { type: "string", minLength: 1, description: "Updated display title." },
        description: { type: "string", description: "Updated summary." },
        sourceCode: { type: "string", minLength: 1, description: "Replacement TSX source compiling a new revision." },
        commands: { type: "array", items: commandDeclarationSchema, description: "Updated command declarations." },
        networkAllowlist: {
          type: "array",
          items: { type: "string" },
          description: "Updated public https:// origins allowed for iframe fetch.",
        },
      },
    },
    extraPermissions: [
      {
        permission: "artifact_network",
        argArrayField: "networkAllowlist",
        explicitAsk: true,
        format: "public_https_origin",
      },
    ],
  },
  {
    name: "get",
    description: "Inspect an artifact's metadata, declared commands, networkAllowlist, durable JSON state, and optional TSX source.",
    subjectField: "artifactId",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["artifactId"],
      properties: {
        artifactId: { type: "string", minLength: 1, description: "Target artifact id." },
        includeSource: { type: "boolean", description: "Include the current revision's TSX source." },
      },
    },
  },
  {
    name: "list",
    description: "List interactive artifacts linked to this session or across the owner's artifact catalog.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        scope: {
          enum: ["session", "all"],
          description: "List artifacts linked to this session (default) or all owner artifacts.",
        },
      },
    },
  },
  {
    name: "link",
    description: "Link or unlink an existing owner-scoped artifact to or from the current session.",
    subjectField: "artifactId",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["artifactId", "action"],
      properties: {
        artifactId: { type: "string", minLength: 1, description: "Owner-scoped artifact id to link or unlink." },
        action: { enum: ["link", "unlink"], description: "Link or unlink the artifact from this session." },
      },
    },
  },
  {
    name: "window",
    description: "Open, focus, or close an app artifact, built-in app, or session document in the synced Secondary Window.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          enum: ["open", "close", "focus"],
          description: "Open or focus a target in the Secondary Window, or close the viewer/window.",
        },
        target: {
          anyOf: [{ type: "null" }, windowTargetSchema],
          description:
            "App, builtin, or document target for open/focus; pass null (or keepOpen: true) with close to clear viewer while keeping window open.",
        },
        keepOpen: {
          type: "boolean",
          description: "When closing an active viewer target, keep the Secondary Window open on the picker.",
        },
      },
    },
  },
  {
    name: "interact",
    description:
      "Interact with an artifact: mode='state' updates durable JSON state headlessly; mode='client' invokes a declared command on a mounted browser client.",
    subjectField: "artifactId",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["artifactId"],
      properties: {
        artifactId: { type: "string", minLength: 1, description: "Target artifact id." },
        mode: {
          enum: ["state", "client"],
          description: "state (default) updates durable JSON state headlessly; client invokes a live mounted browser command.",
        },
        stateOp: {
          enum: ["replace", "patch"],
          description: "State update operation for mode=state (default patch).",
        },
        state: { description: "Replacement or shallow-patch JSON object for mode=state." },
        expectedStateVersion: {
          type: "integer",
          minimum: 0,
          description: "Optional optimistic concurrency check against current stateVersion.",
        },
        command: { type: "string", minLength: 1, description: "Declared command name for mode=client." },
        args: { description: "JSON arguments for mode=client." },
      },
    },
  },
  {
    name: "delete",
    description: "Delete an owner-scoped artifact, unlinking it from every session and clearing active Secondary Windows displaying it.",
    subjectField: "artifactId",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["artifactId"],
      properties: {
        artifactId: { type: "string", minLength: 1, description: "Owner-scoped artifact id to delete." },
      },
    },
  },
]

export type ClientToolResponse = {
  readonly outcome: ClientToolOutcome
  readonly content: string
}

const okJson = (value: unknown): ClientToolResponse => ({
  outcome: "success",
  content: JSON.stringify(value, null, 2),
})

const failError = (error: unknown): ClientToolResponse => {
  if (error instanceof ArtifactCompileError) {
    const details =
      error.diagnostics.length === 0
        ? ""
        : `\nDiagnostics:\n${error.diagnostics
            .map((d) => `- ${d.line === null ? "" : `L${d.line}${d.column === null ? "" : `:${d.column}`}: `}${d.message}`)
            .join("\n")}`
    return { outcome: "failed", content: `Artifact compilation failed (${error.kind}): ${error.message}${details}` }
  }
  if (error instanceof ArtifactStoreError) {
    return { outcome: "failed", content: `Artifact operation failed (${error.code}): ${error.message}` }
  }
  if (error instanceof WebArtifactServiceError) {
    return { outcome: "failed", content: `Artifact operation failed (${error.code}): ${error.message}` }
  }
  return { outcome: "failed", content: error instanceof Error ? error.message : String(error) }
}

/** Creates the Web Backend Harness Client tool handler for all 8 `artifact_*` tools. */
export const createArtifactToolHandler = (service: WebArtifactService) => ({
  providerId: WEB_HARNESS_CLIENT_PROVIDER_ID,
  namespace: WEB_ARTIFACT_NAMESPACE,
  permission: WEB_ARTIFACT_PERMISSION,
  toolset: null as string | null,
  declarations: ARTIFACT_TOOL_DECLARATIONS,
  execute: async (
    toolName: string,
    sessionId: string,
    rawArgs: unknown,
    signal: AbortSignal,
  ): Promise<ClientToolResponse> => {
    const args = (rawArgs !== null && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {}) as Record<
      string,
      unknown
    >
    try {
      switch (toolName) {
        case "artifact_create": {
          const created = await service.createCustom(
            sessionId,
            {
              title: String(args.title ?? ""),
              description: typeof args.description === "string" ? args.description : "",
              sourceCode: String(args.sourceCode ?? ""),
              initialState: args.initialState,
              commands: Array.isArray(args.commands) ? (args.commands as ReadonlyArray<ArtifactCommandDeclaration>) : [],
              networkAllowlist: Array.isArray(args.networkAllowlist) ? (args.networkAllowlist as ReadonlyArray<string>) : [],
              open: typeof args.open === "boolean" ? args.open : true,
            },
            signal,
          )
          return okJson(created)
        }
        case "artifact_update": {
          const updated = await service.updateDefinition(
            {
              artifactId: String(args.artifactId ?? ""),
              ...(typeof args.title === "string" ? { title: args.title } : {}),
              ...(typeof args.description === "string" ? { description: args.description } : {}),
              ...(typeof args.sourceCode === "string" ? { sourceCode: args.sourceCode } : {}),
              ...(Array.isArray(args.commands) ? { commands: args.commands as ReadonlyArray<ArtifactCommandDeclaration> } : {}),
              ...(Array.isArray(args.networkAllowlist)
                ? { networkAllowlist: args.networkAllowlist as ReadonlyArray<string> }
                : {}),
            },
            signal,
          )
          return okJson(updated)
        }
        case "artifact_get": {
          const artifact = service.get(String(args.artifactId ?? ""), args.includeSource === true)
          return okJson({ artifact })
        }
        case "artifact_list": {
          const scope = args.scope === "all" ? "all" : "session"
          const artifacts = service.list({ sessionId, scope })
          return okJson({ artifacts })
        }
        case "artifact_link": {
          const artifactId = String(args.artifactId ?? "")
          if (args.action === "link") {
            return okJson(service.link(sessionId, artifactId))
          }
          return okJson(service.unlink(sessionId, artifactId))
        }
        case "artifact_window": {
          if (args.action === "close") {
            const keepOpen = args.keepOpen === true || (args.keepOpen === undefined && args.target === null)
            const window = await service.setWindow(sessionId, keepOpen, null)
            return okJson({ window })
          }
          const rawTarget = args.target === undefined ? null : args.target
          let target: SessionWindowTarget | null = null
          if (rawTarget !== null) {
            const parsed = parseSessionWindowTarget(rawTarget)
            if (parsed === null) {
              return { outcome: "failed", content: "invalid Secondary Window target" }
            }
            target = parsed
          }
          const window = await service.setWindow(sessionId, true, target, { autoLinkApp: true })
          return okJson({ window })
        }
        case "artifact_interact": {
          const artifactId = String(args.artifactId ?? "")
          const mode = args.mode === "client" ? "client" : "state"
          if (mode === "state") {
            if (args.state === undefined) {
              return { outcome: "failed", content: "artifact_interact with mode='state' requires a state value" }
            }
            const updated = service.updateState({
              artifactId,
              mode: args.stateOp === "replace" ? "replace" : "patch",
              state: args.state,
              ...(typeof args.expectedStateVersion === "number" ? { expectedStateVersion: args.expectedStateVersion } : {}),
            })
            return okJson(updated)
          }
          if (typeof args.command !== "string" || args.command.trim() === "") {
            return { outcome: "failed", content: "artifact_interact with mode='client' requires a non-empty command" }
          }
          const result = await service.interactClient(
            sessionId,
            { artifactId, command: args.command, args: args.args === undefined ? null : args.args },
            signal,
          )
          if (!result.ok) {
            return { outcome: "failed", content: `Artifact command failed (${result.code}): ${result.message}` }
          }
          return okJson(result)
        }
        case "artifact_delete": {
          return okJson(service.delete(String(args.artifactId ?? "")))
        }
        default:
          return { outcome: "failed", content: `unknown artifact tool ${toolName}` }
      }
    } catch (error) {
      return failError(error)
    }
  },
})
