import { Schema } from "effect"
import {
  ArtifactCommandDeclaration,
  ArtifactDetail,
  ArtifactInteractActionResult,
  ArtifactSummary,
  Count,
  Id,
  SessionWindowState,
  SessionWindowTarget,
} from "@ashe-agent/protocol"
import { builtinTool, type Tool, type ToolResult, type ToolRun } from "../../agent/tools.ts"
import { validateArtifactNetworkAllowlist } from "../../artifacts/network.ts"
import { ArtifactCompileError } from "../../artifacts/compiler.ts"
import { ArtifactStoreError } from "../../artifacts/store.ts"
import { ActionCanceled, ActionDisconnected, ActionTimedOut, ActionUnavailable } from "../../sessions/actions.ts"
import { endSpan, startSpan } from "../../telemetry/signals.ts"

const recordNetworkDenied = (operation: "create" | "update") => {
  const span = startSpan("ashe_agent.artifact.operation", {
    "ashe_agent.artifact.operation": operation,
    "ashe_agent.artifact.kind": "app",
    "ashe_agent.artifact.source": "custom",
  })
  endSpan(span, {}, "artifact_network_denied")
}

export interface ArtifactToolsHub {
  createCustomArtifact(
    sessionId: string,
    input: {
      readonly title: string
      readonly description: string
      readonly sourceCode: string
      readonly initialState: unknown
      readonly commands: ReadonlyArray<ArtifactCommandDeclaration>
      readonly networkAllowlist: ReadonlyArray<string>
      readonly open: boolean
    },
    signal: AbortSignal,
  ): Promise<{ readonly artifact: ArtifactSummary; readonly window: SessionWindowState | null }>

  updateArtifactDefinition(
    input: {
      readonly artifactId: string
      readonly title?: string
      readonly description?: string
      readonly sourceCode?: string
      readonly commands?: ReadonlyArray<ArtifactCommandDeclaration>
      readonly networkAllowlist?: ReadonlyArray<string>
    },
    signal: AbortSignal,
  ): Promise<{
    readonly artifact: ArtifactSummary
    readonly revisionChanged: boolean
    readonly networkAllowlistChanged: boolean
  }>

  getArtifact(artifactId: string, includeSource?: boolean): ArtifactDetail

  listArtifacts(options: { readonly sessionId?: string; readonly scope?: "session" | "all" }): ReadonlyArray<ArtifactSummary>

  linkArtifact(sessionId: string, artifactId: string): { readonly artifact: ArtifactSummary; readonly newlyLinked: boolean }

  unlinkArtifact(sessionId: string, artifactId: string): { readonly artifactId: string; readonly unlinked: boolean }

  setSessionWindow(
    sessionId: string,
    isOpen: boolean,
    activeTarget: SessionWindowTarget | null,
    options?: { readonly autoLinkApp?: boolean },
  ): SessionWindowState

  updateArtifactState(input: {
    readonly artifactId: string
    readonly mode: "replace" | "patch"
    readonly state: unknown
    readonly expectedStateVersion?: number
  }): { readonly artifactId: string; readonly state: unknown; readonly stateVersion: number; readonly updatedAt: number }

  interactArtifactClient(
    sessionId: string,
    input: { readonly artifactId: string; readonly command: string; readonly args: unknown },
    run: ToolRun,
  ): Promise<ArtifactInteractActionResult>

  deleteArtifact(artifactId: string): { readonly artifactId: string; readonly deleted: boolean }
}

const jsonResult = (value: unknown): ToolResult => ({
  outcome: "success",
  content: JSON.stringify(value, null, 2),
})

const failResult = (error: unknown): ToolResult => {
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
  if (
    error instanceof ActionUnavailable ||
    error instanceof ActionDisconnected ||
    error instanceof ActionCanceled ||
    error instanceof ActionTimedOut
  ) {
    return { outcome: "failed", content: error.message }
  }
  return { outcome: "failed", content: error instanceof Error ? error.message : String(error) }
}

const CreateArgs = Schema.Struct({
  title: Schema.NonEmptyString.annotate({ description: "Display title of the custom app artifact." }),
  sourceCode: Schema.NonEmptyString.annotate({ description: "Single-file React/TSX source exporting a default component." }),
  description: Schema.optionalKey(Schema.String.annotate({ description: "Short summary of what the artifact shows." })),
  initialState: Schema.optionalKey(Schema.Unknown.annotate({ description: "Initial durable JSON state (default {})." })),
  commands: Schema.optionalKey(
    Schema.Array(ArtifactCommandDeclaration).annotate({ description: "Declared interactive client commands." }),
  ),
  networkAllowlist: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({ description: "Optional public https:// origins allowed for iframe fetch." }),
  ),
  open: Schema.optionalKey(
    Schema.Boolean.annotate({ description: "Open the new artifact in the session Secondary Window (default true)." }),
  ),
})

const UpdateArgs = Schema.Struct({
  artifactId: Id.annotate({ description: "Target artifact id." }),
  title: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: "Updated display title." })),
  description: Schema.optionalKey(Schema.String.annotate({ description: "Updated summary." })),
  sourceCode: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: "Replacement TSX source compiling a new revision." })),
  commands: Schema.optionalKey(Schema.Array(ArtifactCommandDeclaration).annotate({ description: "Updated command declarations." })),
  networkAllowlist: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({ description: "Updated public https:// origins allowed for iframe fetch." }),
  ),
})

const GetArgs = Schema.Struct({
  artifactId: Id.annotate({ description: "Target artifact id." }),
  includeSource: Schema.optionalKey(Schema.Boolean.annotate({ description: "Include the current revision's TSX source." })),
})

const ListArgs = Schema.Struct({
  scope: Schema.optionalKey(
    Schema.Literals(["session", "all"]).annotate({ description: "List artifacts linked to this session (default) or all owner artifacts." }),
  ),
})

const LinkArgs = Schema.Struct({
  artifactId: Id.annotate({ description: "Owner-scoped artifact id to link or unlink." }),
  action: Schema.Literals(["link", "unlink"]).annotate({ description: "Link or unlink the artifact from this session." }),
})

const WindowArgs = Schema.Struct({
  action: Schema.Literals(["open", "close", "focus"]).annotate({
    description: "Open or focus a target in the Secondary Window, or close the viewer/window.",
  }),
  target: Schema.optionalKey(
    Schema.NullOr(SessionWindowTarget).annotate({
      description: "App or document target for open/focus; pass null (or keepOpen: true) with close to clear viewer while keeping window open.",
    }),
  ),
  keepOpen: Schema.optionalKey(
    Schema.Boolean.annotate({ description: "When closing an active viewer target, keep the Secondary Window open on the picker." }),
  ),
})

const InteractArgs = Schema.Struct({
  artifactId: Id.annotate({ description: "Target artifact id." }),
  mode: Schema.optionalKey(
    Schema.Literals(["state", "client"]).annotate({
      description: "state (default) updates durable harness JSON state headlessly; client invokes a live mounted browser command.",
    }),
  ),
  stateOp: Schema.optionalKey(
    Schema.Literals(["replace", "patch"]).annotate({ description: "State update operation for mode=state (default patch)." }),
  ),
  state: Schema.optionalKey(Schema.Unknown.annotate({ description: "Replacement or shallow-patch JSON object for mode=state." })),
  expectedStateVersion: Schema.optionalKey(
    Count.annotate({ description: "Optional optimistic concurrency check against current stateVersion." }),
  ),
  command: Schema.optionalKey(Id.annotate({ description: "Declared command name for mode=client." })),
  args: Schema.optionalKey(Schema.Unknown.annotate({ description: "JSON arguments for mode=client." })),
})

const DeleteArgs = Schema.Struct({
  artifactId: Id.annotate({ description: "Owner-scoped artifact id to delete." }),
})

/** The 8 direct-only built-in `artifact_*` tools registered on `SessionHub`. */
export const artifactTools = (hub: ArtifactToolsHub): ReadonlyArray<Tool> => [
  builtinTool({
    namespace: "artifact",
    name: "create",
    permission: "artifact",
    description:
      "Create an owner-scoped custom React/TSX app artifact, compile it, link it to this session, and optionally open it in the Secondary Window.",
    args: CreateArgs,
    prepare: (args) => {
      const validated = validateArtifactNetworkAllowlist(args.networkAllowlist ?? [])
      if (!validated.ok) {
        recordNetworkDenied("create")
        return {
          outcome: "failed",
          content: `Invalid networkAllowlist origin ${JSON.stringify(validated.invalidOrigin)}: ${validated.reason}`,
        }
      }
      const extraChecks = validated.origins.map((origin) => ({
        permission: "artifact_network",
        subjects: [origin],
        patterns: [origin],
      }))
      return {
        check: { permission: "artifact", subjects: ["create"], patterns: ["create"] },
        ...(extraChecks.length === 0 ? {} : { extraChecks }),
        plan: { origins: validated.origins },
      }
    },
    run: async (args, run, plan) => {
      try {
        const created = await hub.createCustomArtifact(
          run.sessionId,
          {
            title: args.title,
            description: args.description ?? "",
            sourceCode: args.sourceCode,
            initialState: args.initialState,
            commands: args.commands ?? [],
            networkAllowlist: plan.origins,
            open: args.open ?? true,
          },
          run.signal,
        )
        return jsonResult(created)
      } catch (error) {
        return failResult(error)
      }
    },
  }),

  builtinTool({
    namespace: "artifact",
    name: "update",
    permission: "artifact",
    description:
      "Update an artifact's definition (title, description, TSX sourceCode, commands, or networkAllowlist). Use artifact_interact for runtime state.",
    args: UpdateArgs,
    prepare: (args) => {
      let origins: ReadonlyArray<string> | undefined
      if (args.networkAllowlist !== undefined) {
        const validated = validateArtifactNetworkAllowlist(args.networkAllowlist)
        if (!validated.ok) {
          recordNetworkDenied("update")
          return {
            outcome: "failed",
            content: `Invalid networkAllowlist origin ${JSON.stringify(validated.invalidOrigin)}: ${validated.reason}`,
          }
        }
        origins = validated.origins
      }
      const subject = `update:${args.artifactId}`
      const extraChecks =
        origins === undefined
          ? []
          : origins.map((origin) => ({
              permission: "artifact_network",
              subjects: [origin],
              patterns: [origin],
            }))
      return {
        check: { permission: "artifact", subjects: [subject], patterns: [subject] },
        ...(extraChecks.length === 0 ? {} : { extraChecks }),
        plan: { origins },
      }
    },
    run: async (args, run, plan) => {
      try {
        const updated = await hub.updateArtifactDefinition(
          {
            artifactId: args.artifactId,
            ...(args.title === undefined ? {} : { title: args.title }),
            ...(args.description === undefined ? {} : { description: args.description }),
            ...(args.sourceCode === undefined ? {} : { sourceCode: args.sourceCode }),
            ...(args.commands === undefined ? {} : { commands: args.commands }),
            ...(plan.origins === undefined ? {} : { networkAllowlist: plan.origins }),
          },
          run.signal,
        )
        return jsonResult(updated)
      } catch (error) {
        return failResult(error)
      }
    },
  }),

  builtinTool({
    namespace: "artifact",
    name: "get",
    permission: "artifact",
    description: "Inspect an artifact's metadata, declared commands, networkAllowlist, durable JSON state, and optional TSX source.",
    args: GetArgs,
    prepare: (args) => {
      const subject = `get:${args.artifactId}`
      return { check: { permission: "artifact", subjects: [subject], patterns: [subject] }, plan: undefined }
    },
    run: async (args) => {
      try {
        return jsonResult({ artifact: hub.getArtifact(args.artifactId, args.includeSource) })
      } catch (error) {
        return failResult(error)
      }
    },
  }),

  builtinTool({
    namespace: "artifact",
    name: "list",
    permission: "artifact",
    description: "List interactive artifacts linked to this session or across the owner's artifact catalog.",
    args: ListArgs,
    prepare: () => ({ check: { permission: "artifact", subjects: ["list"], patterns: ["list"] }, plan: undefined }),
    run: async (args, run) => {
      try {
        const scope = args.scope ?? "session"
        return jsonResult({ artifacts: hub.listArtifacts({ sessionId: run.sessionId, scope }) })
      } catch (error) {
        return failResult(error)
      }
    },
  }),

  builtinTool({
    namespace: "artifact",
    name: "link",
    permission: "artifact",
    description: "Link or unlink an existing owner-scoped artifact to or from the current session.",
    args: LinkArgs,
    prepare: (args) => {
      const subject = `${args.action}:${args.artifactId}`
      return { check: { permission: "artifact", subjects: [subject], patterns: [subject] }, plan: undefined }
    },
    run: async (args, run) => {
      try {
        if (args.action === "link") {
          return jsonResult(hub.linkArtifact(run.sessionId, args.artifactId))
        }
        return jsonResult(hub.unlinkArtifact(run.sessionId, args.artifactId))
      } catch (error) {
        return failResult(error)
      }
    },
  }),

  builtinTool({
    namespace: "artifact",
    name: "window",
    permission: "artifact",
    description: "Open, focus, or close an app artifact or session document in the synced Secondary Window.",
    args: WindowArgs,
    prepare: () => ({ check: { permission: "artifact", subjects: ["window"], patterns: ["window"] }, plan: undefined }),
    run: async (args, run) => {
      try {
        if (args.action === "close") {
          const keepOpen = args.keepOpen === true || (args.keepOpen === undefined && args.target === null)
          const window = hub.setSessionWindow(run.sessionId, keepOpen, null)
          return jsonResult({ window })
        }
        const target = args.target ?? null
        const window = hub.setSessionWindow(run.sessionId, true, target, { autoLinkApp: true })
        return jsonResult({ window })
      } catch (error) {
        return failResult(error)
      }
    },
  }),

  builtinTool({
    namespace: "artifact",
    name: "interact",
    permission: "artifact",
    description:
      "Interact with an artifact: mode='state' updates durable JSON state headlessly; mode='client' invokes a declared command on a mounted browser client.",
    args: InteractArgs,
    prepare: (args) => {
      const mode = args.mode ?? "state"
      if (mode === "client" && (args.command === undefined || args.command.trim() === "")) {
        return { outcome: "failed", content: "artifact_interact with mode='client' requires a non-empty command" }
      }
      if (mode === "state" && args.state === undefined) {
        return { outcome: "failed", content: "artifact_interact with mode='state' requires a state value" }
      }
      const subject = `interact:${args.artifactId}`
      return {
        check: { permission: "artifact", subjects: [subject], patterns: [subject] },
        plan: { mode },
      }
    },
    run: async (args, run, plan) => {
      try {
        if (plan.mode === "state") {
          const updated = hub.updateArtifactState({
            artifactId: args.artifactId,
            mode: args.stateOp ?? "patch",
            state: args.state,
            ...(args.expectedStateVersion === undefined ? {} : { expectedStateVersion: args.expectedStateVersion }),
          })
          return jsonResult(updated)
        }
        const result = await hub.interactArtifactClient(
          run.sessionId,
          {
            artifactId: args.artifactId,
            command: args.command!,
            args: args.args ?? null,
          },
          run,
        )
        if (!result.ok) {
          return { outcome: "failed", content: `Artifact command failed (${result.code}): ${result.message}` }
        }
        return jsonResult(result)
      } catch (error) {
        return failResult(error)
      }
    },
  }),

  builtinTool({
    namespace: "artifact",
    name: "delete",
    permission: "artifact",
    description: "Delete an owner-scoped artifact, unlinking it from every session and clearing active Secondary Windows displaying it.",
    args: DeleteArgs,
    prepare: (args) => {
      const subject = `delete:${args.artifactId}`
      return { check: { permission: "artifact", subjects: [subject], patterns: [subject] }, plan: undefined }
    },
    run: async (args) => {
      try {
        return jsonResult(hub.deleteArtifact(args.artifactId))
      } catch (error) {
        return failResult(error)
      }
    },
  }),
]
