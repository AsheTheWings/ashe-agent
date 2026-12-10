import { createHash } from "node:crypto"
import { AIMessage, HumanMessage, ToolMessage, type AIMessageChunk, type BaseMessage } from "@langchain/core/messages"
import type { ModelPort } from "../agent/model.ts"
import { invokeTool, toolPolicy, type Tool, type ToolClock, type ToolExecutionPolicy, type ToolRun } from "../agent/tools.ts"
import { toolContentText } from "../agent/window.ts"
import type { Prompt } from "../context/auxiliary.ts"
import { codePoints } from "../context/entries.ts"
import coherencePromptText from "../context/prompts/memory-coherence.md" with { type: "text" }
import { unifiedDiff } from "../context/seed.ts"
import { callSettings, lowestAuxiliaryEffort, type ConfiguredModel } from "../models/registry.ts"
import { PermissionDenied } from "../permissions/rules.ts"
import { endSpan, recordDuration, startSpan, type ErrorClass } from "../telemetry/signals.ts"
import { parse as parsePatch, PatchParseError } from "../tools/file/patch.ts"
import { filePatchTool } from "../tools/file/patch-tool.ts"
import { fileReadTool } from "../tools/file/read-tool.ts"
import { classifyMemoryPath, type MemoryLimits } from "./contract.ts"
import type { SharedMemoryFile, SharedMemoryRevision, SharedMemoryStore } from "./store.ts"
import type { SharedMemorySessionAccess } from "./index.ts"

/** Maximum tool-call steps per background coherence verification run. */
export const MEMORY_COHERENCE_MAX_STEPS = 8

/** Default idle delay after a dirty turn before running background coherence (30 minutes). */
export const DEFAULT_MEMORY_COHERENCE_IDLE_MS = 1_800_000

const SYNTHETIC_CWD = "/memory-coherence"

const trimmedPrompt = coherencePromptText.trim()
export const MEMORY_COHERENCE_PROMPT: Prompt = {
  text: trimmedPrompt,
  revision: createHash("sha256").update(trimmedPrompt).digest("hex").slice(0, 12),
}

export type MemoryCoherenceTrigger = "compaction" | "idle"
export type MemoryCoherenceOutcome = "clean" | "updated" | "max_steps" | "failed" | "canceled"

const escapeXml = (text: string) =>
  text.replace(/<(\/?)(memory_limits|current_files|file|revisions|revision|diff|content)\b/g, "&lt;$1$2")

const attribute = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")

/** Formats current shared-memory files and ordered unverified diffs for a coherence run. */
export const buildCoherenceInput = (input: {
  readonly limits: MemoryLimits
  readonly headRevision: number
  readonly lastVerifiedRevision: number
  readonly files: ReadonlyArray<SharedMemoryFile>
  readonly revisions: ReadonlyArray<SharedMemoryRevision>
}): string => {
  const lines: Array<string> = [
    `<memory_limits max_file_chars="${input.limits.maxFileChars}" max_files="${input.limits.maxFiles}" current_files="${input.files.length}" head_revision="${input.headRevision}" last_verified_revision="${input.lastVerifiedRevision}" />`,
    "<current_files>",
  ]
  for (const file of input.files) {
    const chars = codePoints(file.content)
    lines.push(
      `<file name="${attribute(`memory/${file.name}`)}" chars="${chars}" max_chars="${input.limits.maxFileChars}" revision="${file.revision}">`,
      escapeXml(file.content),
      "</file>",
    )
  }
  lines.push("</current_files>", "<revisions>")
  for (const rev of input.revisions) {
    const path = `memory/${rev.name}`
    const body =
      rev.op === "delete"
        ? `Deleted ${path}.\n${rev.prevContent ?? ""}`
        : rev.op === "create" || rev.op === "seed" || rev.prevContent === null
          ? rev.nextContent ?? ""
          : unifiedDiff(path, rev.prevContent, rev.nextContent ?? "")
    const tag = rev.op === "update" && rev.prevContent !== null ? "diff" : "content"
    lines.push(
      `<revision number="${rev.revision}" op="${rev.op}" name="${attribute(path)}" actor="${rev.actorKind}">`,
      `<${tag}>`,
      escapeXml(body),
      `</${tag}>`,
      "</revision>",
    )
  }
  lines.push("</revisions>")
  return lines.join("\n")
}

const finalMessage = (chunks: ReadonlyArray<AIMessageChunk>): { message: AIMessage; invalid: Map<string, string> } => {
  const merged = chunks.reduce<AIMessageChunk | null>((all, chunk) => (all === null ? chunk : all.concat(chunk)), null)
  const invalid = new Map<string, string>()
  if (merged === null) return { message: new AIMessage({ content: "" }), invalid }
  const calls = [...(merged.tool_calls ?? [])]
  for (const call of merged.invalid_tool_calls ?? []) {
    const id = call.id ?? crypto.randomUUID()
    invalid.set(id, call.args ?? "")
    calls.push({ id, name: call.name ?? "", args: {}, type: "tool_call" })
  }
  const message = new AIMessage({
    content: merged.content,
    tool_calls: calls,
    additional_kwargs: merged.additional_kwargs,
    response_metadata: merged.response_metadata,
    ...(merged.usage_metadata === undefined ? {} : { usage_metadata: merged.usage_metadata }),
    ...(merged.id === undefined ? {} : { id: merged.id }),
  })
  return { message, invalid }
}

/**
 * Wraps `file_read` and `file_patch` so the background coherence agent can only
 * inspect and patch paths inside `memory/` without ever touching the host filesystem.
 */
const memoryScopedTools = (): ReadonlyArray<Tool> => {
  const baseRead = fileReadTool()
  const basePatch = filePatchTool()

  const readTool: Tool = {
    ...baseRead,
    spec: {
      ...baseRead.spec,
      description: "Reads one or more files or globs inside `memory/` and refreshes the coherence view to HEAD.",
    },
    run: async (args, run) => {
      if (typeof args === "object" && args !== null && !Array.isArray(args)) {
        const record = args as Record<string, unknown>
        if (record.attachmentId !== undefined) {
          return { outcome: "failed", content: "Coherence `file_read` only reads files inside `memory/`." }
        }
        const rawPath = record.path
        const paths = typeof rawPath === "string" ? [rawPath] : Array.isArray(rawPath) ? rawPath : null
        if (paths !== null) {
          for (const candidate of paths) {
            if (typeof candidate !== "string") continue
            const kind = classifyMemoryPath(candidate, run.cwd).kind
            if (kind !== "memory_file" && kind !== "memory_dir") {
              return { outcome: "failed", content: `Coherence \`file_read\` only reads paths inside \`memory/\` (refused \`${candidate}\`).` }
            }
          }
        }
      }
      return baseRead.run(args, run)
    },
  }

  const patchTool: Tool = {
    ...basePatch,
    spec: {
      ...basePatch.spec,
      description: "Applies a Codex-format patch to files inside `memory/` through canonical shared-memory CAS.",
    },
    run: async (args, run) => {
      if (typeof args === "object" && args !== null && !Array.isArray(args)) {
        const patch = (args as Record<string, unknown>).patch
        if (typeof patch === "string") {
          try {
            const hunks = parsePatch(patch)
            for (const hunk of hunks) {
              if (classifyMemoryPath(hunk.path, run.cwd).kind !== "memory_file") {
                return { outcome: "failed", content: `Coherence \`file_patch\` only modifies files inside \`memory/\` (refused \`${hunk.path}\`).` }
              }
              if (hunk.type === "update" && hunk.movePath !== undefined) {
                if (classifyMemoryPath(hunk.movePath, run.cwd).kind !== "memory_file") {
                  return {
                    outcome: "failed",
                    content: `Coherence \`file_patch\` only modifies files inside \`memory/\` (refused \`${hunk.movePath}\`).`,
                  }
                }
              }
            }
          } catch (error) {
            if (error instanceof PatchParseError) return { outcome: "failed", content: `The patch is invalid: ${error.message}` }
            throw error
          }
        }
      }
      return basePatch.run(args, run)
    },
  }

  return [readTool, patchTool]
}

export interface MemoryCoherenceDeps {
  readonly store: SharedMemoryStore
  readonly port: ModelPort
  readonly models: ReadonlyArray<ConfiguredModel>
  readonly defaultModel: string
  readonly coherenceModel: string | null
  readonly idleMs: number
  readonly clock: ToolClock
  readonly now: () => number
  readonly toolPolicy?: ToolExecutionPolicy
  readonly isSessionRunning: (sessionId: string) => boolean
}

/**
 * Serialized background runner that semantically verifies shared `memory/`
 * after dirty compaction workflows or after a dirty session stays idle.
 * Runs as an internal auxiliary agent (not a visible session) with a hard
 * 8-step cap, `memory/`-scoped `file_read`/`file_patch`, and OTLP telemetry.
 */
export class MemoryCoherenceRunner {
  private readonly abort = new AbortController()
  private readonly idleTimers = new Map<string, unknown>()
  private readonly tools = memoryScopedTools()
  private readonly toolMap = new Map(this.tools.map((tool) => [tool.spec.name, tool]))
  private readonly toolSpecs = this.tools.map((tool) => tool.spec)
  private inFlight: Promise<void> | null = null
  private pending: { readonly trigger: MemoryCoherenceTrigger; readonly modelId: string | null } | null = null
  private stopping = false

  constructor(private readonly deps: MemoryCoherenceDeps) {}

  /** Schedules (or resets) the idle coherence timer for `sessionId`. */
  scheduleIdle(sessionId: string, modelId: string | null): void {
    if (this.stopping) return
    this.cancelIdle(sessionId)
    const timer = this.deps.clock.setTimeout(() => {
      this.idleTimers.delete(sessionId)
      if (this.stopping || this.deps.isSessionRunning(sessionId)) return
      void this.trigger("idle", modelId)
    }, this.deps.idleMs)
    this.idleTimers.set(sessionId, timer)
  }

  /** Cancels any pending idle coherence timer for `sessionId`. */
  cancelIdle(sessionId: string): void {
    const existing = this.idleTimers.get(sessionId)
    if (existing !== undefined) {
      this.deps.clock.clearTimeout(existing)
      this.idleTimers.delete(sessionId)
    }
  }

  /** Triggers a serialized coherence check if shared memory has unverified revisions. */
  trigger(trigger: MemoryCoherenceTrigger, modelId: string | null): Promise<void> {
    if (this.stopping) return Promise.resolve()
    const state = this.deps.store.state()
    if (state.headRevision <= state.lastVerifiedRevision) return Promise.resolve()
    if (this.inFlight !== null) {
      this.pending = {
        trigger: this.pending?.trigger === "compaction" || trigger === "compaction" ? "compaction" : "idle",
        modelId: modelId ?? this.pending?.modelId ?? null,
      }
      return this.whenIdle()
    }
    const run = this.drain({ trigger, modelId }).finally(() => {
      if (this.inFlight === run) this.inFlight = null
    })
    this.inFlight = run
    return run
  }

  /** Resolves once no coherence run is active or queued. */
  async whenIdle(): Promise<void> {
    while (this.inFlight !== null) {
      await this.inFlight
    }
  }

  private async drain(initial: { readonly trigger: MemoryCoherenceTrigger; readonly modelId: string | null }): Promise<void> {
    let next: { readonly trigger: MemoryCoherenceTrigger; readonly modelId: string | null } | null = initial
    while (next !== null && !this.stopping && !this.abort.signal.aborted) {
      await this.executeOnce(next.trigger, next.modelId)
      next = this.pending
      this.pending = null
    }
  }

  private resolveModel(triggeringModelId: string | null): ConfiguredModel | null {
    const preferred = this.deps.coherenceModel ?? triggeringModelId ?? this.deps.defaultModel
    return (
      this.deps.models.find((candidate) => candidate.id === preferred) ??
      this.deps.models.find((candidate) => candidate.id === this.deps.defaultModel) ??
      null
    )
  }

  private async executeOnce(trigger: MemoryCoherenceTrigger, triggeringModelId: string | null): Promise<void> {
    const snapshot = this.deps.store.beginCoherenceSnapshot()
    if (snapshot.headRevision <= snapshot.lastVerifiedRevision) return
    const model = this.resolveModel(triggeringModelId)
    if (model === null) return

    const startedAt = this.deps.now()
    const span = startSpan("ashe_agent.memory.coherence", {
      "ashe_agent.model": model.id,
      "ashe_agent.memory.coherence.trigger": trigger,
    })
    let outcome: MemoryCoherenceOutcome = "failed"
    let errorClass: ErrorClass | undefined = "memory_coherence_failed"

    try {
      const baseShas = new Map<string, string | null>(snapshot.files.map((file) => [file.name, file.contentSha256]))
      let appliedChanges = false
      const access: SharedMemorySessionAccess = {
        listNames: () => this.deps.store.listNames(),
        readFile: (name) => {
          const file = this.deps.store.getFile(name)
          if (file === null) {
            baseShas.delete(name)
            return { exists: false, content: null }
          }
          baseShas.set(name, file.contentSha256)
          return { exists: true, content: file.content }
        },
        applyPatch: (hunks) => {
          const result = this.deps.store.applyPatch(hunks, { kind: "coherence", baseShas })
          if (result.ok && result.changed) appliedChanges = true
          return result
        },
      }
      const settings = callSettings(model, {
        temperature: null,
        reasoningEffort: lowestAuxiliaryEffort(model.efforts) ?? null,
      })
      const policy = this.deps.toolPolicy ?? toolPolicy(300_000, {}, this.deps.clock)
      const messages: Array<BaseMessage> = [
        new HumanMessage(
          buildCoherenceInput({
            limits: this.deps.store.limits,
            headRevision: snapshot.headRevision,
            lastVerifiedRevision: snapshot.lastVerifiedRevision,
            files: snapshot.files,
            revisions: snapshot.revisions,
          }),
        ),
      ]

      let completed = false
      for (let step = 0; step < MEMORY_COHERENCE_MAX_STEPS; step += 1) {
        if (this.stopping || this.abort.signal.aborted) {
          outcome = "canceled"
          errorClass = "canceled"
          return
        }
        const chunks: Array<AIMessageChunk> = []
        const stream = this.deps.port.stream(
          {
            model: model.id,
            instructions: MEMORY_COHERENCE_PROMPT.text,
            messages,
            tools: this.toolSpecs,
            ...settings,
          },
          this.abort.signal,
        )
        for await (const chunk of stream) {
          chunks.push(chunk)
        }
        const { message, invalid } = finalMessage(chunks)
        messages.push(message)
        const calls = message.tool_calls ?? []
        if (calls.length === 0) {
          completed = true
          break
        }
        for (const call of calls) {
          if (this.stopping || this.abort.signal.aborted) {
            outcome = "canceled"
            errorClass = "canceled"
            return
          }
          const callId = call.id ?? crypto.randomUUID()
          if (invalid.has(callId)) {
            messages.push(new ToolMessage({ tool_call_id: callId, content: `The arguments were not valid JSON: ${invalid.get(callId)}` }))
            continue
          }
          const tool = this.toolMap.get(call.name)
          if (tool === undefined) {
            messages.push(
              new ToolMessage({
                tool_call_id: callId,
                content: `Tool \`${call.name}\` is unavailable in coherence mode; only \`file_read\` and \`file_patch\` on \`memory/\` are offered.`,
              }),
            )
            continue
          }
          const toolRun: ToolRun = {
            sessionId: "memory-coherence",
            runId: `coherence-${snapshot.headRevision}-${step + 1}`,
            toolCallId: callId,
            cwd: SYNTHETIC_CWD,
            imageInput: false,
            pdfInput: false,
            sharedMemory: access,
            signal: this.abort.signal,
            deadline: Number.POSITIVE_INFINITY,
            clock: policy.clock,
            authorize: async (check) => {
              if (check.permission !== "memory") throw new PermissionDenied(check.subjects)
            },
            started: () => {},
            onCancel: () => {},
            note: () => undefined,
            programCall: () => {},
            offered: (candidate) => this.toolMap.has(candidate.spec.name),
          }
          const result = await invokeTool(tool, call.args, toolRun, policy)
          messages.push(new ToolMessage({ tool_call_id: callId, content: toolContentText(result.content) }))
        }
      }

      if (this.stopping || this.abort.signal.aborted) {
        outcome = "canceled"
        errorClass = "canceled"
        return
      }
      if (completed) {
        this.deps.store.markVerifiedAfterRun(snapshot.headRevision)
        outcome = appliedChanges ? "updated" : "clean"
        errorClass = undefined
      } else {
        outcome = "max_steps"
        errorClass = undefined
      }
    } catch (error) {
      if (this.stopping || this.abort.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
        outcome = "canceled"
        errorClass = "canceled"
      } else {
        outcome = "failed"
        errorClass = "memory_coherence_failed"
      }
    } finally {
      endSpan(span, { "ashe_agent.memory.coherence.outcome": outcome }, errorClass)
      recordDuration("ashe_agent.memory.coherence.duration", Math.max(0, this.deps.now() - startedAt) / 1_000, {
        "ashe_agent.memory.coherence.trigger": trigger,
        "ashe_agent.memory.coherence.outcome": outcome,
      })
    }
  }

  /** Cancels all idle timers, aborts any in-flight coherence run, and waits for it to settle. */
  async stop(): Promise<void> {
    this.stopping = true
    for (const timer of this.idleTimers.values()) this.deps.clock.clearTimeout(timer)
    this.idleTimers.clear()
    this.pending = null
    this.abort.abort()
    await this.whenIdle()
  }
}
