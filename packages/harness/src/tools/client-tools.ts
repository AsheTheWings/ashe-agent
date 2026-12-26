import Ajv2020, { type ValidateFunction } from "ajv/dist/2020"
import {
  ErrorCode,
  type ClientToolDeclaration,
  type ClientToolExtraPermission,
  type ClientToolOutcome,
} from "@ashe-agent/protocol"
import { ToolTimedOut, type Tool, type ToolResult } from "../agent/tools.ts"
import { RESERVED_NAMESPACES } from "../inputs/shapes.ts"
import { validatePublicHttpsOrigin } from "../permissions/origins.ts"
import type { PermissionCheck } from "../permissions/rules.ts"
import { ProtocolError } from "../server/websocket.ts"
import { endSpan, recordDuration, startSpan } from "../telemetry/signals.ts"

/** Maximum UTF-8 byte length accepted in a single `client.tool.respond` payload. */
export const MAX_CLIENT_TOOL_RESPONSE_BYTES = 1024 * 1024

const IDENTIFIER_PATTERN = /^[a-z0-9][a-z0-9_-]*$/
const TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/

interface CompiledClientTool {
  readonly fullName: string
  readonly declaration: ClientToolDeclaration
  readonly validate: ValidateFunction
}

interface NamespaceRegistration {
  readonly providerId: string
  readonly connectionId: string
  readonly send: (message: unknown) => void
  readonly namespace: string
  readonly permission: string
  readonly toolset: string | null
  readonly codemode: boolean
  readonly tools: ReadonlyArray<CompiledClientTool>
}

interface PendingInvocation {
  readonly invocationId: string
  readonly sessionId: string
  readonly providerId: string
  readonly connectionId: string
  readonly tool: string
  readonly startedAt: number
  readonly span: ReturnType<typeof startSpan>
  readonly signal: AbortSignal
  readonly onAbort: () => void
  readonly resolve: (result: ToolResult) => void
  readonly reject: (error: unknown) => void
}

const hasWildcards = (value: string) => value.includes("*") || value.includes("?")

const formatAjvErrors = (validate: ValidateFunction): string => {
  const errors = validate.errors ?? []
  if (errors.length === 0) return "arguments did not match schema"
  return errors
    .slice(0, 5)
    .map((err) => `${err.instancePath || "/"}: ${err.message ?? "invalid value"}`)
    .join("; ")
}

const validateExtraPermissions = (
  extraPermissions: ReadonlyArray<ClientToolExtraPermission> | undefined,
): ReadonlyArray<ClientToolExtraPermission> => {
  if (extraPermissions === undefined) return []
  for (const extra of extraPermissions) {
    if (extra.permission.trim() === "" || hasWildcards(extra.permission)) {
      throw new ProtocolError({
        code: ErrorCode.invalidInput,
        message: `extra permission ${JSON.stringify(extra.permission)} must be non-empty and free of wildcards`,
      })
    }
    if (extra.argArrayField.trim() === "") {
      throw new ProtocolError({
        code: ErrorCode.invalidInput,
        message: "extra permission argArrayField must be non-empty",
      })
    }
  }
  return extraPermissions
}

/**
 * Dynamic registry and invocation broker for tools registered by
 * authenticated owner Harness Clients via `client.registerTools`.
 */
export class ClientToolRegistry {
  /** Active registrations keyed by namespace. */
  private readonly byNamespace = new Map<string, NamespaceRegistration>()
  /** Active connection id currently owning each providerId. */
  private readonly providerConnection = new Map<string, string>()
  /** In-flight tool invocations awaiting `client.tool.respond`. */
  private readonly pending = new Map<string, PendingInvocation>()

  constructor(private readonly mcpNamespaces: () => ReadonlySet<string> = () => new Set()) {}

  /** Registers or replaces one namespace's tools for `providerId` on `connectionId`. */
  register(
    providerId: string,
    connectionId: string,
    send: (message: unknown) => void,
    input: {
      readonly namespace: string
      readonly permission: string
      readonly toolset: string | null
      readonly codemode?: boolean
      readonly tools: ReadonlyArray<ClientToolDeclaration>
    },
  ): ReadonlyArray<string> {
    const span = startSpan("ashe_agent.client.operation", { "ashe_agent.client.operation": "register_tools" })
    let spanEnded = false
    try {
      const cleanProvider = providerId.trim()
      if (cleanProvider === "") {
        throw new ProtocolError({ code: ErrorCode.invalidInput, message: "providerId must be non-empty" })
      }
      if (!IDENTIFIER_PATTERN.test(input.namespace)) {
        throw new ProtocolError({
          code: ErrorCode.invalidInput,
          message: `namespace ${JSON.stringify(input.namespace)} must match ${IDENTIFIER_PATTERN}`,
        })
      }
      if (input.permission.trim() === "" || hasWildcards(input.permission)) {
        throw new ProtocolError({
          code: ErrorCode.invalidInput,
          message: `permission ${JSON.stringify(input.permission)} must be non-empty and free of wildcards`,
        })
      }
      if (input.toolset !== null && input.toolset.trim() === "") {
        throw new ProtocolError({ code: ErrorCode.invalidInput, message: "toolset must be null or non-empty" })
      }
      if ((RESERVED_NAMESPACES as ReadonlyArray<string>).includes(input.namespace)) {
        endSpan(span, { "ashe_agent.client.outcome": "conflict" }, "client_provider_conflict")
        spanEnded = true
        throw new ProtocolError({
          code: ErrorCode.conflict,
          message: `namespace ${JSON.stringify(input.namespace)} collides with a core harness namespace`,
        })
      }
      if (this.mcpNamespaces().has(input.namespace)) {
        endSpan(span, { "ashe_agent.client.outcome": "conflict" }, "client_provider_conflict")
        spanEnded = true
        throw new ProtocolError({
          code: ErrorCode.conflict,
          message: `namespace ${JSON.stringify(input.namespace)} collides with a configured or active MCP server`,
        })
      }
      const existingNs = this.byNamespace.get(input.namespace)
      if (existingNs !== undefined && existingNs.providerId !== cleanProvider) {
        endSpan(span, { "ashe_agent.client.outcome": "conflict" }, "client_provider_conflict")
        spanEnded = true
        throw new ProtocolError({
          code: ErrorCode.conflict,
          message: `namespace ${JSON.stringify(input.namespace)} is already registered by provider ${existingNs.providerId}`,
        })
      }

      const priorConnectionId = this.providerConnection.get(cleanProvider)
      const isReconnect = priorConnectionId !== undefined && priorConnectionId !== connectionId
      const existingFullNames = new Map<string, string>()
      for (const [otherNs, otherReg] of this.byNamespace.entries()) {
        if (otherNs === input.namespace) continue
        if (isReconnect && otherReg.providerId === cleanProvider) continue
        for (const otherTool of otherReg.tools) {
          existingFullNames.set(otherTool.fullName, otherNs)
        }
      }

      const seenNames = new Set<string>()
      const compiled: Array<CompiledClientTool> = []
      for (const decl of input.tools) {
        if (!TOOL_NAME_PATTERN.test(decl.name)) {
          throw new ProtocolError({
            code: ErrorCode.invalidInput,
            message: `tool name ${JSON.stringify(decl.name)} must match ${TOOL_NAME_PATTERN}`,
          })
        }
        if (seenNames.has(decl.name)) {
          throw new ProtocolError({
            code: ErrorCode.invalidInput,
            message: `duplicate tool name ${JSON.stringify(decl.name)} in namespace ${JSON.stringify(input.namespace)}`,
          })
        }
        seenNames.add(decl.name)
        const fullName = `${input.namespace}_${decl.name}`
        const collidingNs = existingFullNames.get(fullName)
        if (collidingNs !== undefined) {
          endSpan(span, { "ashe_agent.client.outcome": "conflict" }, "client_provider_conflict")
          spanEnded = true
          throw new ProtocolError({
            code: ErrorCode.conflict,
            message: `tool ${JSON.stringify(fullName)} collides with an existing tool in namespace ${JSON.stringify(collidingNs)}`,
          })
        }
        if (decl.subjectField !== undefined && decl.subjectField.trim() === "") {
          throw new ProtocolError({
            code: ErrorCode.invalidInput,
            message: `subjectField on tool ${JSON.stringify(decl.name)} must be non-empty`,
          })
        }
        validateExtraPermissions(decl.extraPermissions)

        // Validate and compile JSON Schema Draft 2020-12 at registration time with an isolated Ajv instance.
        const ajv = new Ajv2020({ strict: false, allErrors: true })
        let validate: ValidateFunction
        try {
          if (
            decl.inputSchema === null ||
            typeof decl.inputSchema !== "object" ||
            Array.isArray(decl.inputSchema) ||
            decl.inputSchema.type !== "object"
          ) {
            throw new Error("inputSchema must be a JSON Schema object with type \"object\"")
          }
          validate = ajv.compile(decl.inputSchema)
        } catch (error) {
          throw new ProtocolError({
            code: ErrorCode.invalidInput,
            message: `invalid Draft 2020-12 inputSchema for tool ${decl.name}: ${error instanceof Error ? error.message : String(error)}`,
          })
        }

        compiled.push({
          fullName,
          declaration: decl,
          validate,
        })
      }

      // If this provider reconnected on a new socket, supersede only this provider's stale registrations and calls.
      if (isReconnect) {
        this.dropProviderRegistrations(cleanProvider)
        this.failPendingForProvider(cleanProvider, priorConnectionId, "provider reconnected on a new connection")
      }
      this.providerConnection.set(cleanProvider, connectionId)

      if (compiled.length === 0) {
        this.byNamespace.delete(input.namespace)
      } else {
        this.byNamespace.set(input.namespace, {
          providerId: cleanProvider,
          connectionId,
          send,
          namespace: input.namespace,
          permission: input.permission,
          toolset: input.toolset,
          codemode: input.codemode === true,
          tools: compiled,
        })
      }
      endSpan(span, { "ashe_agent.client.outcome": "ok" })
      spanEnded = true
      return compiled.map((entry) => entry.fullName)
    } catch (error) {
      if (!spanEnded) {
        if (error instanceof ProtocolError && error.error.code === ErrorCode.invalidInput) {
          endSpan(span, { "ashe_agent.client.outcome": "invalid" }, "invalid_input")
        } else if (error instanceof ProtocolError && error.error.code === ErrorCode.conflict) {
          endSpan(span, { "ashe_agent.client.outcome": "conflict" }, "conflict")
        } else {
          endSpan(span, { "ashe_agent.client.outcome": "failed" }, "internal")
        }
      }
      throw error
    }
  }

  /** Settles one dispatched `client.tool.invoke` call, verifying owning connection and 1 MiB response bound. */
  respond(connectionId: string, invocationId: string, outcome: ClientToolOutcome, content: string) {
    const pending = this.pending.get(invocationId)
    if (pending === undefined) {
      throw new ProtocolError({
        code: ErrorCode.alreadyResolved,
        message: `tool invocation ${invocationId} is already settled or unknown`,
      })
    }
    if (pending.connectionId !== connectionId) {
      throw new ProtocolError({
        code: ErrorCode.conflict,
        message: `tool invocation ${invocationId} belongs to another connection`,
      })
    }
    if (Buffer.byteLength(content, "utf8") > MAX_CLIENT_TOOL_RESPONSE_BYTES) {
      this.pending.delete(invocationId)
      pending.signal.removeEventListener("abort", pending.onAbort)
      endSpan(pending.span, { "ashe_agent.client.outcome": "invalid" }, "invalid_input")
      recordDuration("ashe_agent.client.tool_invocation.duration", (performance.now() - pending.startedAt) / 1000, {
        "ashe_agent.tool": pending.tool,
        "ashe_agent.client.outcome": "invalid",
      })
      pending.resolve({
        outcome: "failed",
        content: `Client tool ${pending.tool} returned a response exceeding the 1 MiB limit.`,
      })
      throw new ProtocolError({
        code: ErrorCode.invalidInput,
        message: `tool response content exceeds the ${MAX_CLIENT_TOOL_RESPONSE_BYTES} byte limit`,
      })
    }
    this.pending.delete(invocationId)
    pending.signal.removeEventListener("abort", pending.onAbort)
    const metricOutcome = outcome === "success" ? "ok" : "failed"
    endSpan(pending.span, { "ashe_agent.client.outcome": metricOutcome }, outcome === "failed" ? "internal" : undefined)
    recordDuration("ashe_agent.client.tool_invocation.duration", (performance.now() - pending.startedAt) / 1000, {
      "ashe_agent.tool": pending.tool,
      "ashe_agent.client.outcome": metricOutcome,
    })
    pending.resolve({ outcome, content })
  }

  /** Unregisters all tools bound to `connectionId` and fails its in-flight invocations with `client_tool_unavailable`. */
  disconnect(connectionId: string) {
    for (const [namespace, reg] of [...this.byNamespace.entries()]) {
      if (reg.connectionId === connectionId) this.byNamespace.delete(namespace)
    }
    for (const [providerId, ownerConnectionId] of [...this.providerConnection.entries()]) {
      if (ownerConnectionId === connectionId) this.providerConnection.delete(providerId)
    }
    this.failPendingForConnection(connectionId, "provider disconnected")
  }

  /** All distinct permission names declared with `explicitAsk: true` across active registered client tools. */
  explicitAskPermissions(): ReadonlyArray<string> {
    const names = new Set<string>()
    for (const reg of this.byNamespace.values()) {
      for (const compiled of reg.tools) {
        for (const extra of compiled.declaration.extraPermissions ?? []) {
          if (extra.explicitAsk === true) names.add(extra.permission)
        }
      }
    }
    return [...names].sort()
  }

  /** Secondary permissions declared by client tools enabled for `activeToolsets`. */
  extraPermissionsForToolsets(
    activeToolsets: ReadonlySet<string>,
  ): ReadonlyArray<{ readonly permission: string; readonly explicitAsk: boolean }> {
    const byPermission = new Map<string, boolean>()
    for (const reg of this.byNamespace.values()) {
      if (reg.toolset !== null && !activeToolsets.has(reg.toolset)) continue
      for (const compiled of reg.tools) {
        for (const extra of compiled.declaration.extraPermissions ?? []) {
          const current = byPermission.get(extra.permission) ?? false
          byPermission.set(extra.permission, current || extra.explicitAsk === true)
        }
      }
    }
    return [...byPermission.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([permission, explicitAsk]) => ({ permission, explicitAsk }))
  }

  /**
   * `Tool` objects offered for a turn whose active title enables `activeToolsets`.
   * `direct` selects tools offered directly (`codemode: false`, default) or via Code Mode (`codemode: true`).
   */
  toolsForToolsets(activeToolsets: ReadonlySet<string>, direct = true): ReadonlyArray<Tool> {
    const offered: Array<Tool> = []
    for (const reg of this.byNamespace.values()) {
      if (reg.toolset !== null && !activeToolsets.has(reg.toolset)) continue
      if (reg.codemode === direct) continue
      for (const compiled of reg.tools) {
        offered.push(this.buildTool(reg, compiled))
      }
    }
    return offered
  }

  private dropProviderRegistrations(providerId: string) {
    for (const [namespace, reg] of [...this.byNamespace.entries()]) {
      if (reg.providerId === providerId) this.byNamespace.delete(namespace)
    }
  }

  private failPendingForProvider(providerId: string, connectionId: string, reason: string) {
    for (const [invocationId, pending] of [...this.pending.entries()]) {
      if (pending.connectionId !== connectionId || pending.providerId !== providerId) continue
      this.failPending(invocationId, pending, reason)
    }
  }

  private failPendingForConnection(connectionId: string, reason: string) {
    for (const [invocationId, pending] of [...this.pending.entries()]) {
      if (pending.connectionId !== connectionId) continue
      this.failPending(invocationId, pending, reason)
    }
  }

  private failPending(invocationId: string, pending: PendingInvocation, reason: string) {
    this.pending.delete(invocationId)
    pending.signal.removeEventListener("abort", pending.onAbort)
    endSpan(pending.span, { "ashe_agent.client.outcome": "unavailable" }, "client_tool_unavailable")
    recordDuration("ashe_agent.client.tool_invocation.duration", (performance.now() - pending.startedAt) / 1000, {
      "ashe_agent.tool": pending.tool,
      "ashe_agent.client.outcome": "unavailable",
    })
    pending.resolve({
      outcome: "failed",
      content: `Client tool ${pending.tool} failed (client_tool_unavailable): ${reason}.`,
    })
  }

  private buildTool(reg: NamespaceRegistration, compiled: CompiledClientTool): Tool {
    const decl = compiled.declaration
    return {
      namespace: reg.namespace,
      name: decl.name,
      permission: reg.permission,
      ...(reg.codemode ? { codemode: true } : {}),
      spec: {
        name: compiled.fullName,
        description: decl.description,
        parameters: decl.inputSchema,
      },
      run: async (args, run): Promise<ToolResult> => {
        if (args === null || typeof args !== "object" || Array.isArray(args)) {
          return {
            outcome: "failed",
            content: `The arguments do not match the tool's schema: expected a JSON object.`,
          }
        }
        if (!compiled.validate(args)) {
          return {
            outcome: "failed",
            content: `The arguments do not match the tool's schema: ${formatAjvErrors(compiled.validate)}`,
          }
        }
        const record = args as Record<string, unknown>

        // 1. Validate & derive primary permission check BEFORE calling run.authorize.
        let primarySubject: string
        if (decl.subjectField === undefined) {
          primarySubject = decl.name
        } else {
          const rawValue = record[decl.subjectField]
          if (typeof rawValue !== "string" || rawValue.trim() === "" || hasWildcards(rawValue)) {
            return {
              outcome: "failed",
              content: `Invalid ${decl.subjectField}: must be a non-empty string without wildcard characters (* or ?).`,
            }
          }
          primarySubject = `${decl.name}:${rawValue}`
        }
        const primaryCheck: PermissionCheck = {
          permission: reg.permission,
          subjects: [primarySubject],
          patterns: [primarySubject],
        }

        // 2. Validate & derive extra permission checks BEFORE calling run.authorize.
        const extraChecks: Array<PermissionCheck> = []
        for (const extra of decl.extraPermissions ?? []) {
          const rawArray = record[extra.argArrayField]
          if (rawArray === undefined) continue
          if (!Array.isArray(rawArray)) {
            return {
              outcome: "failed",
              content: `Invalid ${extra.argArrayField}: must be an array of strings.`,
            }
          }
          if (rawArray.length === 0) continue
          const seen = new Set<string>()
          const subjects: Array<string> = []
          for (const item of rawArray) {
            if (typeof item !== "string" || item.trim() === "" || hasWildcards(item)) {
              return {
                outcome: "failed",
                content: `Invalid entry in ${extra.argArrayField}: every entry must be a non-empty string without wildcard characters (* or ?).`,
              }
            }
            let normalized = item
            if (extra.format === "public_https_origin") {
              const checked = validatePublicHttpsOrigin(item)
              if (!checked.ok) {
                return {
                  outcome: "failed",
                  content: `Invalid origin ${JSON.stringify(item)} in ${extra.argArrayField}: ${checked.reason}.`,
                }
              }
              normalized = checked.origin
            }
            if (!seen.has(normalized)) {
              seen.add(normalized)
              subjects.push(normalized)
            }
          }
          extraChecks.push({
            permission: extra.permission,
            subjects,
            patterns: subjects,
            ...(extra.explicitAsk === true ? { explicitAsk: true } : {}),
          })
        }

        // 3. Enforce all server-owned permissions before emitting TOOL_EXECUTION_STARTED.
        await run.authorize(primaryCheck)
        for (const extraCheck of extraChecks) {
          await run.authorize(extraCheck)
        }

        // 4. Check abort and verify provider connection + tool are still registered BEFORE emitting TOOL_EXECUTION_STARTED.
        if (run.signal.aborted) throw run.signal.reason
        const activeReg = this.byNamespace.get(reg.namespace)
        if (
          activeReg === undefined ||
          activeReg.connectionId !== reg.connectionId ||
          !activeReg.tools.some((entry) => entry.fullName === compiled.fullName)
        ) {
          const span = startSpan("ashe_agent.client.tool_invocation", { "ashe_agent.tool": compiled.fullName })
          endSpan(span, { "ashe_agent.client.outcome": "unavailable" }, "client_tool_unavailable")
          return {
            outcome: "failed",
            content: `Client tool ${compiled.fullName} failed (client_tool_unavailable): provider is no longer connected.`,
          }
        }

        run.started()

        const invocationId = crypto.randomUUID()
        const span = startSpan("ashe_agent.client.tool_invocation", { "ashe_agent.tool": compiled.fullName })
        const startedAt = performance.now()

        return new Promise<ToolResult>((resolve, reject) => {
          const onAbort = () => {
            if (!this.pending.delete(invocationId)) return
            const isTimeout = run.signal.reason instanceof ToolTimedOut
            const outcome = isTimeout ? "timeout" : "canceled"
            const errorClass = isTimeout ? "client_tool_timeout" : "canceled"
            endSpan(span, { "ashe_agent.client.outcome": outcome }, errorClass)
            recordDuration("ashe_agent.client.tool_invocation.duration", (performance.now() - startedAt) / 1000, {
              "ashe_agent.tool": compiled.fullName,
              "ashe_agent.client.outcome": outcome,
            })
            try {
              activeReg.send({
                jsonrpc: "2.0",
                method: "client.tool.cancel",
                params: {
                  invocationId,
                  sessionId: run.sessionId,
                  reason: isTimeout ? "timed out" : "canceled",
                },
              })
            } catch {
              // Best-effort cancel delivery on an already-closing socket.
            }
            reject(run.signal.reason)
          }

          this.pending.set(invocationId, {
            invocationId,
            sessionId: run.sessionId,
            providerId: activeReg.providerId,
            connectionId: activeReg.connectionId,
            tool: compiled.fullName,
            startedAt,
            span,
            signal: run.signal,
            onAbort,
            resolve,
            reject,
          })
          run.signal.addEventListener("abort", onAbort, { once: true })

          try {
            activeReg.send({
              jsonrpc: "2.0",
              method: "client.tool.invoke",
              params: {
                invocationId,
                sessionId: run.sessionId,
                tool: compiled.fullName,
                arguments: args,
              },
            })
          } catch {
            if (this.pending.delete(invocationId)) {
              run.signal.removeEventListener("abort", onAbort)
              endSpan(span, { "ashe_agent.client.outcome": "unavailable" }, "client_tool_unavailable")
              recordDuration("ashe_agent.client.tool_invocation.duration", (performance.now() - startedAt) / 1000, {
                "ashe_agent.tool": compiled.fullName,
                "ashe_agent.client.outcome": "unavailable",
              })
              resolve({
                outcome: "failed",
                content: `Client tool ${compiled.fullName} failed (client_tool_unavailable): failed to dispatch to provider.`,
              })
            }
          }
        })
      },
    }
  }
}
