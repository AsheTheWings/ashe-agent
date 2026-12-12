import { AIMessage, type AIMessageChunk } from "@langchain/core/messages"
import type { CheckpointWindowSnapshotItem, SessionEventBody } from "@ashe-agent/protocol"
import { context as otelContext } from "@opentelemetry/api"
import { Effect } from "effect"
import { RESERVE } from "../context/constants.ts"
import { allowanceMessage, toolDefinitionsIssue } from "../context/seed.ts"
import { itemTokens, projectedItemMedia } from "../context/sizes.ts"
import { callSettings, type ConfiguredModel } from "../models/registry.ts"
import type { TurnContext, TurnOutcome, TurnRunner } from "../sessions/hub.ts"
import { endSpan, recordDuration, startSpan, withSpan, type ErrorClass } from "../telemetry/signals.ts"
import { REQUEST_INSTRUCTIONS } from "./blocks.ts"
import { IntegrityFailure, TurnFailure } from "./failure.ts"
import { classifyModelCallError, ModelCallError, type ModelPort } from "./model.ts"
import { unfinishedResult } from "./notes.ts"
import { closestOfferedTool, failedResult, invokeTool, type Tool, type ToolResult } from "./tools.ts"
import { defaultImagePolicy, type ImagePolicy } from "../content/conversion.ts"
import type { ProjectedAttachment } from "../content/media.ts"
import { observeToolResult, type ContentPolicy } from "../content/retention.ts"
import type { Item } from "../sessions/conversation.ts"
import { contentDigest, measureCall, renderedMessageEvidence } from "./measurement.ts"
import { renderWindow, toolContentText, type ToolContent, type ToolContentPart, type ToolOutcome } from "./window.ts"

const DEFAULT_MAX_REQUEST_MEDIA_BYTES = 12 * 1024 * 1024

export interface AgentOptions {
  readonly port: ModelPort
  readonly models: ReadonlyArray<ConfiguredModel>
  readonly imageTokens?: number
  readonly pdfTokens?: number
  readonly pagesPerWindow?: number
  readonly imagePolicy?: ImagePolicy
  readonly maxRequestMediaBytes?: number
  readonly contentPolicy?: ContentPolicy
}

const base64DecodedBytes = (data: string): number => {
  if (data.length === 0) return 0
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding)
}

const measureWindowMedia = (
  items: ReadonlyArray<Item>,
  projectedAttachments: ReadonlyMap<string, ProjectedAttachment>,
  projectedResults: ReadonlyMap<string, ToolContent>,
  capabilities: { readonly image: boolean; readonly pdf: boolean },
) => {
  let imageBytes = 0
  let pdfBytes = 0
  let imageCount = 0
  for (const item of items) {
    if (item.kind === "user") {
      const projected = projectedAttachments.get(item.entryId)
      if (projected === undefined) continue
      for (const part of projected.parts) {
        if (part.type === "image" && capabilities.image) {
          imageBytes += base64DecodedBytes(part.data)
          imageCount += 1
        } else if (part.type === "pdf" && capabilities.pdf) {
          pdfBytes += base64DecodedBytes(part.data)
        }
      }
      continue
    }
    if (item.kind === "result" && !item.cleared) {
      const content = projectedResults.get(item.entryId) ?? item.content
      if (typeof content === "string") continue
      for (const part of content) {
        if (part.type === "image" && capabilities.image) {
          imageBytes += base64DecodedBytes(part.data)
          imageCount += 1
        } else if (part.type === "pdf" && capabilities.pdf) {
          pdfBytes += base64DecodedBytes(part.data)
        }
      }
    }
  }
  return { totalBytes: imageBytes + pdfBytes, imageBytes, pdfBytes, imageCount }
}

const omitUserAttachmentMedia = (
  projected: ProjectedAttachment,
): ProjectedAttachment => {
  const reason = "omitted to stay within the request media byte budget"
  const keptParts = projected.parts.filter((part) => part.type === "text")
  const contributions = projected.contributions.map((contribution) =>
    contribution.transformation !== "attachment-placeholder" &&
    (contribution.representation.mediaType.startsWith("image/") || contribution.representation.mediaType === "application/pdf")
      ? { representation: contribution.representation, transformation: "attachment-placeholder", reason }
      : contribution,
  )
  const brief = projected.brief.map((entry) =>
    !entry.summary.startsWith("not loaded;") &&
    (entry.mediaType.startsWith("image/") || entry.mediaType === "application/pdf")
      ? {
          ...entry,
          summary: `not loaded; ${reason}. The original is available via file_read(attachmentId="${entry.attachmentId}").`,
        }
      : entry,
  )
  return { parts: keptParts, contributions, brief }
}

const omitResultMedia = (content: ReadonlyArray<ToolContentPart>): ReadonlyArray<ToolContentPart> =>
  content.map((part) => {
    if (part.type === "text") return part
    const isImage = part.type === "image"
    const text = isImage
      ? `[Image ${part.path} omitted to stay within the request media byte budget.]`
      : `[PDF ${part.filename} omitted to stay within the request media byte budget.]`
    const transformation = isImage ? "image-omitted" : "pdf-omitted"
    const digest = contentDigest(text)
    return {
      type: "text" as const,
      text,
      representation: {
        representationId: `${transformation}:${digest}`,
        contentId: digest,
        mediaType: "text/plain",
        digest,
        transformation,
      },
      metadata: {
        ...(part.metadata ?? {}),
        ...(isImage ? { path: part.path } : { filename: part.filename }),
      },
    }
  })

interface Call {
  readonly name: string
  readonly modelCallId: string
  readonly providerCallId: string
  readonly invocationId?: string
  started: boolean
  answered: boolean
  /** Whether a committed assistant item holds the call, so its result is an item too. */
  committed: boolean
  cancelNote?: string
}

/**
 * Streams a model call's events as they arrive and tracks what a cancel
 * must close: open text and reasoning messages, and tool calls without a
 * result. After `close`, nothing more is emitted or committed.
 */
class TurnEvents {
  private text: string | null = null
  private reasoning: string | null = null
  private readonly streaming = new Map<number, string>()
  /** Streamed calls before their assistant item supplies owned invocation ids. */
  private readonly streamingCalls = new Map<string, Call>()
  /** Committed calls, keyed by their owned invocation id. */
  private readonly ownedCalls = new Map<string, Call>()
  private invocationIds: ReadonlyArray<string> = []
  private assistantEntryId: string | null = null
  private committedCalls: NonNullable<AIMessage["tool_calls"]> = []
  private modelCallId: string | null = null
  private committed = false
  private closed = false

  constructor(private readonly context: TurnContext) {}

  emit(body: SessionEventBody) {
    if (!this.closed) this.context.emit(body)
  }

  private endText(into: Array<SessionEventBody>) {
    if (this.text !== null && this.modelCallId !== null) {
      into.push({ type: "TEXT_MESSAGE_END", modelCallId: this.modelCallId, messageId: this.text })
    }
    this.text = null
  }

  private endReasoning(into: Array<SessionEventBody>) {
    if (this.reasoning === null || this.modelCallId === null) return
    into.push({ type: "REASONING_MESSAGE_END", modelCallId: this.modelCallId, messageId: this.reasoning })
    into.push({ type: "REASONING_END", modelCallId: this.modelCallId, messageId: this.reasoning })
    this.reasoning = null
  }

  private emitAll(bodies: ReadonlyArray<SessionEventBody>) {
    for (const body of bodies) this.emit(body)
  }

  startCall(modelCallId: string, ordinal: number) {
    this.modelCallId = modelCallId
    this.committed = false
    this.streaming.clear()
    this.streamingCalls.clear()
    this.ownedCalls.clear()
    this.invocationIds = []
    this.assistantEntryId = null
    this.committedCalls = []
    this.emit({ type: "MODEL_CALL_STARTED", runId: this.context.turn.runId, modelCallId, ordinal })
  }

  private callKey(id: string) {
    return `${this.modelCallId}:${id}`
  }

  chunk(chunk: AIMessageChunk) {
    if (this.modelCallId === null) throw new IntegrityFailure("a model chunk arrived outside a model call")
    const parts = typeof chunk.content === "string" ? [{ type: "text", text: chunk.content }] : chunk.content
    for (const part of parts) {
      if (part.type === "reasoning" && typeof part.reasoning === "string" && part.reasoning !== "") {
        const ended: Array<SessionEventBody> = []
        this.endText(ended)
        this.emitAll(ended)
        if (this.reasoning === null) {
          this.reasoning = crypto.randomUUID()
          this.emit({ type: "REASONING_START", modelCallId: this.modelCallId, messageId: this.reasoning })
          this.emit({ type: "REASONING_MESSAGE_START", modelCallId: this.modelCallId, messageId: this.reasoning, role: "reasoning" })
        }
        this.emit({ type: "REASONING_MESSAGE_CONTENT", modelCallId: this.modelCallId, messageId: this.reasoning, delta: part.reasoning })
      } else if (part.type === "text" && typeof part.text === "string" && part.text !== "") {
        const ended: Array<SessionEventBody> = []
        this.endReasoning(ended)
        this.emitAll(ended)
        if (this.text === null) {
          this.text = crypto.randomUUID()
          this.emit({ type: "TEXT_MESSAGE_START", modelCallId: this.modelCallId, messageId: this.text, role: "assistant" })
        }
        this.emit({ type: "TEXT_MESSAGE_CONTENT", modelCallId: this.modelCallId, messageId: this.text, delta: part.text })
      }
    }
    for (const call of chunk.tool_call_chunks ?? []) {
      const index = call.index ?? 0
      let id = this.streaming.get(index)
      if (id === undefined && call.id !== undefined && call.name !== undefined) {
        const ended: Array<SessionEventBody> = []
        this.endText(ended)
        this.endReasoning(ended)
        this.emitAll(ended)
        id = call.id
        this.streaming.set(index, id)
        this.streamingCalls.set(this.callKey(id), {
          name: call.name,
          modelCallId: this.modelCallId,
          providerCallId: id,
          started: false,
          answered: false,
          committed: false,
        })
        this.emit({ type: "TOOL_CALL_START", modelCallId: this.modelCallId, toolCallId: id, toolCallName: call.name })
      }
      if (id !== undefined && call.args !== undefined && call.args !== "") {
        this.emit({ type: "TOOL_CALL_ARGS", modelCallId: this.modelCallId, toolCallId: id, delta: call.args })
      }
    }
  }

  /** The events that end the open messages and tool call streams of a model call, which the caller commits. */
  endEvents(): Array<SessionEventBody> {
    const ended: Array<SessionEventBody> = []
    this.endText(ended)
    this.endReasoning(ended)
    for (const id of this.streaming.values()) {
      ended.push({ type: "TOOL_CALL_END", modelCallId: this.modelCallId!, toolCallId: id })
    }
    this.streaming.clear()
    return ended
  }

  /** Ends the open messages and tool call streams of a model call that produced no message. */
  endCall() {
    this.emitAll(this.endEvents())
  }

  /**
   * Commits the model call's message as an item with the events that end
   * its streams, and the start of each call the message holds that
   * streamed none, such as one with unparsable arguments.
   */
  commitMessage(message: AIMessage, snapshotId: string) {
    const events = this.endEvents()
    for (const call of message.tool_calls ?? []) {
      if (this.streamingCalls.has(this.callKey(call.id!))) continue
      events.push(
        { type: "TOOL_CALL_START", modelCallId: this.modelCallId!, toolCallId: call.id!, toolCallName: call.name },
        { type: "TOOL_CALL_END", modelCallId: this.modelCallId!, toolCallId: call.id! },
      )
    }
    events.push({ type: "MODEL_CALL_COMMITTED", runId: this.context.turn.runId, modelCallId: this.modelCallId!, snapshotId })
    if (!this.closed) {
      this.committedCalls = message.tool_calls ?? []
      const committed = this.context.commitAssistant(message, events, this.modelCallId!)
      this.assistantEntryId = committed.entryId
      this.invocationIds = committed.invocationIds
      for (const [index, call] of this.committedCalls.entries()) {
        const invocationId = this.invocationIds[index]
        if (invocationId === undefined) continue
        const streamed = this.streamingCalls.get(this.callKey(call.id!))
        this.ownedCalls.set(invocationId, {
          name: call.name,
          modelCallId: this.modelCallId!,
          providerCallId: call.id!,
          invocationId,
          started: streamed?.started === true,
          answered: false,
          committed: true,
          ...(streamed?.cancelNote === undefined ? {} : { cancelNote: streamed.cancelNote }),
        })
      }
      this.streamingCalls.clear()
      this.committed = true
    }
  }

  invocationFor(call: NonNullable<AIMessage["tool_calls"]>[number]): string | undefined {
    return this.invocationIds[this.committedCalls.indexOf(call)]
  }

  started(invocationId: string | undefined) {
    if (invocationId === undefined) return
    const call = this.ownedCalls.get(invocationId)
    if (call === undefined || call.started) return
    call.started = true
    this.context.toolStarted(invocationId)
    this.emit({
      type: "TOOL_EXECUTION_STARTED",
      modelCallId: call.modelCallId,
      toolCallId: call.providerCallId,
      invocationId,
    })
  }

  /** Sets the note a canceled result of the call carries. */
  cancelNote(invocationId: string | undefined, note: string) {
    if (invocationId === undefined) return
    const call = this.ownedCalls.get(invocationId)
    if (call !== undefined) call.cancelNote = note
  }

  note(invocationId: string | undefined): string | undefined {
    return invocationId === undefined ? undefined : this.ownedCalls.get(invocationId)?.cancelNote
  }

  /** Records the call's result: an item with its event for a committed call, else the event alone. */
  result(
    invocationId: string,
    name: string,
    content: ToolContent,
    outcome: ToolOutcome,
    retention?: ToolResult["retention"],
    retentionFallback?: ToolResult["retentionFallback"],
  ) {
    const call = this.ownedCalls.get(invocationId)
    if (call === undefined || this.closed) return
    call.answered = true
    const id = call.providerCallId
    const event: SessionEventBody = {
      type: "TOOL_CALL_RESULT",
      modelCallId: call.modelCallId,
      messageId: crypto.randomUUID(),
      toolCallId: id,
      role: "tool",
      content: toolContentText(content),
      outcome,
      invocationId,
    }
    this.context.commitResult(
      { callId: id, name, content, outcome, ...(retentionFallback === undefined ? {} : { retentionFallback }) },
      event,
      call.modelCallId,
      invocationId,
      retention,
    )
  }

  /** Ends open streams and gives each of the turn's calls without a result a failed result of `outcome`. */
  settle(outcome: "canceled" | "failed") {
    this.endCall()
    for (const call of this.ownedCalls.values()) {
      if (call.answered || call.invocationId === undefined) continue
      const content = unfinishedResult(outcome, call.started)
      this.result(
        call.invocationId,
        call.name,
        outcome === "canceled" && call.cancelNote !== undefined ? `${content} ${call.cancelNote}` : content,
        outcome,
      )
    }
    for (const call of this.streamingCalls.values()) {
      if (call.answered) continue
      const content = unfinishedResult(outcome, call.started)
      this.emit({
        type: "TOOL_CALL_RESULT",
        modelCallId: call.modelCallId,
        messageId: crypto.randomUUID(),
        toolCallId: call.providerCallId,
        role: "tool",
        content,
        outcome,
      })
    }
  }

  /** On an interruption: settles the turn's calls as canceled when a cancel ended it, then stops emitting. */
  close(cancelled: boolean) {
    if (cancelled) this.settle("canceled")
    else this.endCall()
    if (this.modelCallId !== null && !this.committed) {
      this.context.discardModelCall(this.modelCallId, cancelled ? "cancelled" : "interrupted")
      this.emit({ type: "MODEL_CALL_DISCARDED", runId: this.context.turn.runId, modelCallId: this.modelCallId, reason: cancelled ? "cancelled" : "interrupted" })
    }
    this.closed = true
  }

  discard(reason: "failed" | "cancelled" | "interrupted") {
    if (this.modelCallId !== null) {
      this.context.discardModelCall(this.modelCallId, reason)
      this.emit({ type: "MODEL_CALL_DISCARDED", runId: this.context.turn.runId, modelCallId: this.modelCallId, reason })
    }
    this.text = null
    this.reasoning = null
    this.streaming.clear()
    const modelCallId = this.modelCallId
    for (const [key, call] of this.streamingCalls) if (call.modelCallId === modelCallId) this.streamingCalls.delete(key)
    for (const [key, call] of this.ownedCalls) if (call.modelCallId === modelCallId) this.ownedCalls.delete(key)
    this.modelCallId = null
    this.committed = false
    this.assistantEntryId = null
  }

  /** A terminal failure: discard the uncommitted current call, then settle committed calls. */
  fail() {
    if (this.modelCallId !== null && !this.committed) this.discard("failed")
    this.settle("failed")
  }

  currentModelCallId() {
    return this.modelCallId
  }

  assistantEntry() {
    return this.assistantEntryId
  }
}

/** The final message of a model call, with calls whose arguments did not parse given empty arguments. */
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

const retainRendered = (context: TurnContext, text: string, renderer: string) => {
  const digest = contentDigest(text)
  context.storeContent(digest, text)
  return {
    representationId: digest,
    contentId: digest,
    mediaType: "text/plain",
    digest,
    byteLength: Buffer.byteLength(text),
    renderer,
  }
}

/**
 * The turn runner: a loop of model calls, their tool calls in order, and
 * step boundaries, over the session's current checkpoint window. It runs
 * under `Effect.promise`, whose `AbortSignal` it receives, so interrupting
 * the turn's fiber aborts the running model call and tool calls.
 */
export const agentRunner =
  (options: AgentOptions): TurnRunner =>
  (context) => {
    const events = new TurnEvents(context)
    let running: Promise<TurnOutcome> | null = null
    return Effect.promise((signal) => (running = runTurn(options, context, events, signal))).pipe(
      Effect.onInterrupt(() =>
        Effect.promise(async () => {
          await running?.catch(() => undefined)
          events.close(context.isCancelled())
        }),
      ),
    )
  }

const runTurn = async (options: AgentOptions, context: TurnContext, events: TurnEvents, signal: AbortSignal): Promise<TurnOutcome> => {
  try {
    return await loop(options, context, events, signal)
  } catch (error) {
    if (signal.aborted) throw error
    events.fail()
    if (error instanceof TurnFailure) return { status: "failed", message: error.message, code: error.code }
    return { status: "failed", message: error instanceof Error ? error.message : String(error), code: "internal" }
  }
}

/** The model port with every call traced as an `ashe_agent.model_call` span of the turn and timed. */
const tracedPort = (port: ModelPort, context: TurnContext): ModelPort => ({
  stream: async function* (call, callSignal) {
    const span = startSpan("ashe_agent.model_call", { "ashe_agent.model": call.model }, context.trace)
    const startedAt = performance.now()
    let failure: ErrorClass | undefined
    try {
      yield* port.stream(call, callSignal)
    } catch (error) {
      failure = callSignal.aborted
        ? "canceled"
        : error instanceof ModelCallError
          ? error.errorClass
          : classifyModelCallError(error)
      throw error
    } finally {
      // Also reached when the consumer stops reading early.
      endSpan(span, {}, failure)
      recordDuration("ashe_agent.model_call.duration", (performance.now() - startedAt) / 1000, {
        "ashe_agent.model": call.model,
        ...(failure === undefined ? {} : { "error.type": failure }),
      })
    }
  },
})

const loop = async (options: AgentOptions, context: TurnContext, events: TurnEvents, signal: AbortSignal): Promise<TurnOutcome> => {
  const { session, turn } = context
  if (turn.model === null) throw new TurnFailure("the session has no model selected", "model_unavailable")
  const model = options.models.find((candidate) => candidate.id === turn.model)
  if (model === undefined) throw new TurnFailure(`the model ${turn.model} is not configured`, "model_unavailable")
  if (turn.temperature !== null && !model.temperatureCapable) {
    throw new TurnFailure(`the model ${model.id} does not support a temperature`, "temperature_unavailable")
  }
  if (turn.reasoningEffort !== null && !model.efforts.includes(turn.reasoningEffort)) {
    throw new TurnFailure(
      `the model ${model.id} does not support the reasoning effort ${turn.reasoningEffort}`,
      "reasoning_effort_unavailable",
    )
  }
  const settings = callSettings(model, { temperature: turn.temperature, reasoningEffort: turn.reasoningEffort })
  const port = tracedPort(options.port, context)
  let modelCallOrdinal = context.nextModelCallOrdinal
  const projectedAttachments = new Map<string, ProjectedAttachment>()
  const projectedResults = new Map<string, ToolContent>()
  const toolImageSources = new Map<string, Map<number, Extract<ToolContentPart, { type: "image" }>>>()

  for (;;) {
    signal.throwIfAborted()
    // The tools of this model call, which its tool calls run against.
    const offered = context.tools()
    const tools = new Map(offered.map((tool) => [tool.spec.name, tool]))
    const specs = offered.map((tool) => tool.spec)
    const issue = toolDefinitionsIssue(specs)
    if (issue !== null) throw new TurnFailure(`the model call was not sent: ${allowanceMessage(issue)}`, "tool_definitions_over_allowance")

    const window = context.window()
    for (const item of window.items) {
      if (item.kind !== "user" || (item.attachments?.length ?? 0) === 0 || projectedAttachments.has(item.entryId)) continue
      try {
        projectedAttachments.set(item.entryId, await context.projectAttachment(
          item,
          { text: true, image: model.imageInput, pdf: model.pdfInput },
          item.runId === turn.runId,
          signal,
        ))
      } catch (error) {
        throw new TurnFailure(
          `The current input's attachment could not be represented for ${turn.model}: ${error instanceof Error ? error.message : String(error)}`,
          "attachment_unsupported",
        )
      }
    }
    for (const item of window.items) {
      if (item.kind !== "result" || item.cleared || typeof item.content === "string" || projectedResults.has(item.entryId)) continue
      const isForeign = item.runId === null || item.model !== turn.model || item.title !== turn.title
      const hasImages = item.content.some((part) => part.type === "image")
      const hasPdfs = item.content.some((part) => part.type === "pdf")
      if (!(hasImages && (isForeign || model.imageInput)) && !(isForeign && hasPdfs)) continue
      const parts: Array<ToolContentPart> = []
      const imageSources = new Map<number, Extract<ToolContentPart, { type: "image" }>>()
      for (const part of item.content) {
        if (part.type === "text") {
          parts.push(part)
          continue
        }
        if (part.type === "image") {
          const projected = await context.projectToolImage(
            {
              path: part.path,
              mimeType: part.mimeType,
              data: part.data,
              ...(part.representation === undefined ? {} : { representation: part.representation }),
              ...(part.metadata === undefined ? {} : { metadata: part.metadata }),
            },
            { text: true, image: model.imageInput, pdf: model.pdfInput },
            signal,
          )
          const index = parts.length
          if (projected.type === "image") {
            imageSources.set(index, part)
            parts.push({ ...projected, path: part.path })
          } else if (projected.type === "text") {
            parts.push(projected)
          } else {
            parts.push({ ...projected, path: part.path })
          }
          continue
        }
        if (!isForeign) {
          parts.push(part)
          continue
        }
        const attachmentId = part.metadata?.attachmentId
        const projected = await context.projectToolPdf(
          {
            filename: part.filename,
            data: part.data,
            path: part.path,
            ...(typeof attachmentId === "string" ? { attachmentId } : {}),
            ...(part.representation === undefined ? {} : { representation: part.representation }),
            ...(part.metadata === undefined ? {} : { metadata: part.metadata }),
          },
          { text: true, image: model.imageInput, pdf: model.pdfInput },
          signal,
        )
        for (const projectedPart of projected) {
          if (projectedPart.type === "text") parts.push(projectedPart)
          else if (projectedPart.type === "image") {
            parts.push({
              ...projectedPart,
              path: `${part.filename}#page=${String(projectedPart.metadata?.page ?? 1)}`,
            })
          } else parts.push({ ...projectedPart, path: part.filename })
        }
      }
      projectedResults.set(item.entryId, parts)
      if (imageSources.size > 0) toolImageSources.set(item.entryId, imageSources)
    }

    const capabilities = { text: true, image: model.imageInput, pdf: model.pdfInput }
    const maxRequestMediaBytes = options.maxRequestMediaBytes ?? DEFAULT_MAX_REQUEST_MEDIA_BYTES
    const baseImagePolicy = options.imagePolicy ?? defaultImagePolicy()
    const tightenWindowImages = async (onlyCurrentTurn: boolean) => {
      const usage = measureWindowMedia(window.items, projectedAttachments, projectedResults, capabilities)
      if (usage.totalBytes <= maxRequestMediaBytes || !capabilities.image || usage.imageCount === 0) return usage
      const remainingForImages = maxRequestMediaBytes - usage.pdfBytes
      if (remainingForImages <= 0) return usage
      const perImageMaxBytes = Math.max(32 * 1024, Math.floor(remainingForImages / usage.imageCount))
      const tightLongEdge = Math.min(baseImagePolicy.maxLongEdge, perImageMaxBytes < 256 * 1024 ? 768 : 1_024)
      const tightPolicy: ImagePolicy = {
        maxLongEdge: tightLongEdge,
        maxPixels: Math.min(baseImagePolicy.maxPixels, tightLongEdge * tightLongEdge),
        maxBytes: Math.min(baseImagePolicy.maxBytes, perImageMaxBytes),
      }
      for (const item of window.items) {
        if (onlyCurrentTurn && item.runId !== turn.runId) continue
        if (item.kind === "user" && (item.attachments?.length ?? 0) > 0) {
          const currentProjection = projectedAttachments.get(item.entryId)
          const hasOversizedImage = currentProjection?.parts.some(
            (part) => part.type === "image" && base64DecodedBytes(part.data) > tightPolicy.maxBytes,
          )
          if (hasOversizedImage) {
            try {
              const tightened = await context.projectAttachment(item, capabilities, true, signal, tightPolicy)
              projectedAttachments.set(item.entryId, tightened)
            } catch {
              // Keep the prior projection so historical omission can run before failing the current turn.
            }
          }
          continue
        }
        if (item.kind === "result" && !item.cleared && typeof item.content !== "string") {
          const currentParts = projectedResults.get(item.entryId)
          const sources = toolImageSources.get(item.entryId)
          if (currentParts === undefined || typeof currentParts === "string" || sources === undefined) continue
          const hasOversizedImage = currentParts.some(
            (part, idx) => part.type === "image" && sources.has(idx) && base64DecodedBytes(part.data) > tightPolicy.maxBytes,
          )
          if (!hasOversizedImage) continue
          const tightened: Array<ToolContentPart> = []
          for (let idx = 0; idx < currentParts.length; idx += 1) {
            const part = currentParts[idx]!
            const source = sources.get(idx)
            if (part.type !== "image" || source === undefined || base64DecodedBytes(part.data) <= tightPolicy.maxBytes) {
              tightened.push(part)
              continue
            }
            const projected = await context.projectToolImage(
              {
                path: source.path,
                mimeType: source.mimeType,
                data: source.data,
                ...(source.representation === undefined ? {} : { representation: source.representation }),
                ...(source.metadata === undefined ? {} : { metadata: source.metadata }),
              },
              capabilities,
              signal,
              tightPolicy,
            )
            // Keep the prior valid image if tightening could not fit the diluted policy.
            tightened.push(projected.type === "image" ? { ...projected, path: part.path } : part)
          }
          projectedResults.set(item.entryId, tightened)
        }
      }
      return measureWindowMedia(window.items, projectedAttachments, projectedResults, capabilities)
    }

    // Phase 1: tighten oversized images across the window without prematurely failing current-turn media.
    let mediaUsage = await tightenWindowImages(false)
    // Phase 2: omit oldest historical media items while keeping the current turn's media intact.
    if (mediaUsage.totalBytes > maxRequestMediaBytes) {
      for (const item of window.items) {
        if (mediaUsage.totalBytes <= maxRequestMediaBytes) break
        if (item.runId === turn.runId) continue
        if (item.kind === "user") {
          const currentProjection = projectedAttachments.get(item.entryId)
          if (currentProjection === undefined || !currentProjection.parts.some((part) => part.type === "image" || part.type === "pdf")) {
            continue
          }
          projectedAttachments.set(item.entryId, omitUserAttachmentMedia(currentProjection))
          mediaUsage = measureWindowMedia(window.items, projectedAttachments, projectedResults, capabilities)
          continue
        }
        if (item.kind === "result" && !item.cleared) {
          const currentContent = projectedResults.get(item.entryId) ?? item.content
          if (typeof currentContent === "string" || !currentContent.some((part) => part.type === "image" || part.type === "pdf")) {
            continue
          }
          projectedResults.set(item.entryId, omitResultMedia(currentContent))
          toolImageSources.delete(item.entryId)
          mediaUsage = measureWindowMedia(window.items, projectedAttachments, projectedResults, capabilities)
        }
      }
    }
    // Phase 3: once historical media is omitted, tighten the remaining current-turn images against the full budget.
    if (mediaUsage.totalBytes > maxRequestMediaBytes) {
      mediaUsage = await tightenWindowImages(true)
    }
    if (mediaUsage.totalBytes > maxRequestMediaBytes) {
      throw new TurnFailure(
        `The current input's media is ${mediaUsage.totalBytes} bytes, over the ${maxRequestMediaBytes}-byte request media limit.`,
        "attachment_unsupported",
      )
    }
    const renderedMessages: Array<{ readonly sourceEntryIds: ReadonlyArray<string>; readonly rendered: string }> = []
    const harnessDigest = contentDigest(window.harness)
    context.storeContent(harnessDigest, window.harness)
    const contextItems: Array<CheckpointWindowSnapshotItem> = [
      {
        kind: "system-message",
        sourceEntryId: window.systemEntryId ?? null,
        contentId: harnessDigest,
        byteLength: Buffer.byteLength(window.harness),
      },
    ]
    const messages = renderWindow(
      window.harness,
      window.items,
      turn.model,
      model.imageInput,
      turn.title,
      undefined,
      projectedAttachments,
      model.pdfInput,
      projectedResults,
      (sourceEntryIds, rendered) => renderedMessages.push({ sourceEntryIds: [...sourceEntryIds], rendered }),
      (item) => contextItems.push(item),
      window.thoughtEntryIds,
    )
    for (const content of projectedResults.values()) {
      if (typeof content === "string") continue
      for (const part of content) {
        if (part.representation === undefined) continue
        context.storeContent(
          part.representation.contentId,
          part.type === "text" ? part.text : Buffer.from(part.data, "base64"),
          part.representation.mediaType,
        )
      }
    }
    // Pre-call checkpoint window size: provider-anchored usage plus estimated delta since last call,
    // falling back to the local measurement on call 1, after a model switch, or after clearing.
    const estimatorOptions = {
      ...(options.imageTokens === undefined ? {} : { imageTokens: options.imageTokens }),
      ...(options.pdfTokens === undefined ? {} : { pdfTokens: options.pdfTokens }),
    }
    const measurement = measureCall(REQUEST_INSTRUCTIONS, messages, specs, estimatorOptions, {
      instruction: contentDigest(REQUEST_INSTRUCTIONS),
      messages: renderedMessageEvidence({
        harness: window.harness,
        messages,
        rendered: renderedMessages,
        items: window.items,
        attachments: projectedAttachments,
        results: projectedResults,
        imageInput: model.imageInput,
        pdfInput: model.pdfInput,
      }),
      tools: specs.map((spec) => contentDigest(JSON.stringify(spec))),
    })
    const currentClearedCount = window.items.filter((item) => item.kind === "result" && item.cleared === true).length
    const anchor = context.checkpointWindowAnchor(window.position)
    const checkpointWindowSize =
      anchor !== null && anchor.modelId === turn.model
        ? anchor.clearedCount === currentClearedCount
          ? anchor.providerInputTokens +
            anchor.providerOutputTokens +
            Math.round(
              window.items
                .filter((item) => item.position > anchor.maxEntryPosition)
                .reduce(
                  (sum, item) =>
                    sum +
                    itemTokens(item, estimatorOptions, (candidate) =>
                      projectedItemMedia(
                        candidate,
                        { image: model.imageInput, pdf: model.pdfInput },
                        options.pagesPerWindow,
                      ),
                    ),
                  0,
                ) * anchor.calibrationRatio,
            )
          : Math.round(measurement.knownSubtotal * anchor.calibrationRatio)
        : measurement.knownSubtotal
    if (checkpointWindowSize >= context.maxCheckpointWindowSize) {
      if ((await context.limitReached(signal)) !== "retry") return { status: "finished" }
      continue
    }
    if (context.activeWorkflow() === "none" && context.maxCheckpointWindowSize - checkpointWindowSize < RESERVE) {
      context.reserveReached(signal)
      return { status: "finished" }
    }
    const chunks: Array<AIMessageChunk> = []
    const modelCallId = crypto.randomUUID()
    const snapshotId = crypto.randomUUID()
    const providerRendered = retainRendered(
      context,
      JSON.stringify({ instructions: REQUEST_INSTRUCTIONS, messages, tools: specs }),
      "ashe-agent/window@1",
    )
    context.beginModelCall({
      modelCallId,
      snapshotId,
      ordinal: modelCallOrdinal,
      windowPosition: window.position,
      request: {
        version: 2,
        instructions: REQUEST_INSTRUCTIONS,
        measurement,
        providerInput: {
          renderer: "ashe-agent/window@1",
          digest: providerRendered.digest,
          representationId: providerRendered.representationId,
          contentId: providerRendered.contentId,
          byteLength: providerRendered.byteLength,
          messageCount: messages.length,
        },
        tools: specs.map((spec) => ({
          name: spec.name,
          description: spec.description,
          parameters: spec.parameters,
        })),
        items: contextItems,
      },
      offeredTools: specs,
    })
    events.startCall(modelCallId, modelCallOrdinal++)
    try {
      const call = { model: turn.model, instructions: REQUEST_INSTRUCTIONS, messages, tools: specs, ...settings }
      for await (const chunk of port.stream(call, signal)) {
        chunks.push(chunk)
        events.chunk(chunk)
      }
    } catch (error) {
      if (signal.aborted) throw error
      if (error instanceof ModelCallError && error.overflow) {
        // A provider failing the call as over its context window is the context limit too.
        events.discard("failed")
        if ((await context.limitReached(signal)) !== "retry") return { status: "finished" }
        continue
      }
      events.discard("failed")
      throw new TurnFailure(`the model call failed: ${error instanceof Error ? error.message : String(error)}`, "model_failed")
    }
    const { message, invalid } = finalMessage(chunks)
    const usage = (message as unknown as {
      readonly usage_metadata?: { readonly input_tokens?: unknown; readonly output_tokens?: unknown }
    }).usage_metadata
    const hasValidUsage =
      usage !== undefined &&
      typeof usage.input_tokens === "number" &&
      Number.isFinite(usage.input_tokens) &&
      usage.input_tokens >= 0 &&
      typeof usage.output_tokens === "number" &&
      Number.isFinite(usage.output_tokens) &&
      usage.output_tokens >= 0
    if (!hasValidUsage) {
      events.discard("failed")
      throw new TurnFailure(
        `the model ${turn.model} returned no provider token usage; provider token stats are required`,
        "missing_usage",
      )
    }
    events.commitMessage(message, snapshotId)
    for (const call of message.tool_calls ?? []) {
      const raw = invalid.get(call.id!)
      if (raw !== undefined) {
        const invocationId = events.invocationFor(call)
        if (invocationId === undefined) throw new IntegrityFailure("a committed call has no owned invocation")
        events.result(invocationId, call.name, `The arguments were not valid JSON: ${raw}`, "failed")
      }
    }

    const calls = (message.tool_calls ?? []).filter((call) => !invalid.has(call.id!))
    if (calls.length === 0 && invalid.size === 0) {
      // A step boundary after a reply without tool calls: eligible input ends the turn; ContextManagement idle may go on.
      const continues = context.deliver()
      const text = typeof message.content === "string"
        ? message.content
        : message.content.flatMap((part) => (typeof part === "object" && part.type === "text" ? [part.text] : [])).join("")
      const entryId = events.assistantEntry()
      if (context.activeWorkflow() === "none" && entryId !== null && text !== "") {
        context.publishAssistant(entryId, text, continues ? "agent_intermediate" : "agent_final")
      }
      if (continues) return { status: "finished" }
      if (context.activeWorkflow() === "none") return { status: "finished" }
      await context.idle(signal)
      return { status: "finished" }
    }
    let stopped = false
    let deferredFork: { readonly call: NonNullable<AIMessage["tool_calls"]>[number]; readonly invocationId: string } | null = null
    for (const call of calls) {
      const callId = call.id!
      const invocationId = events.invocationFor(call)
      if (invocationId === undefined) throw new IntegrityFailure("a committed call has no owned invocation")
      if (stopped) {
        events.result(invocationId, call.name, unfinishedResult("canceled", false, "declined"), "canceled")
        continue
      }
      const selected = tools.get(call.name)
      if (selected?.defer === "fork") {
        if (deferredFork === null) {
          deferredFork = { call, invocationId }
        } else {
          events.result(invocationId, call.name, "Only the first agent fork request in a response is accepted.", "failed")
        }
        continue
      }
      const result = await runTool(
        selected,
        call.name,
        call.args,
        callId,
        modelCallId,
        invocationId,
        context,
        events,
        signal,
        model.imageInput,
        model.pdfInput,
        specs,
        options.contentPolicy,
      )
      signal.throwIfAborted()
      if (result.outcome === "declined" && result.endTurn) stopped = true
      events.result(invocationId, call.name, result.content, result.outcome, result.retention, result.retentionFallback)
    }
    if (deferredFork !== null) {
      if (stopped || signal.aborted) {
        events.result(
          deferredFork.invocationId,
          deferredFork.call.name,
          unfinishedResult("canceled", false, stopped ? "declined" : "user"),
          "canceled",
        )
      } else {
        const forkTool = tools.get(deferredFork.call.name)
        const result = await runTool(
          forkTool,
          deferredFork.call.name,
          deferredFork.call.args,
          deferredFork.call.id!,
          modelCallId,
          deferredFork.invocationId,
          context,
          events,
          signal,
          model.imageInput,
          model.pdfInput,
          specs,
          options.contentPolicy,
        )
        // The fork host commits its source receipt with the branch transaction.
        if (!(forkTool?.defer === "fork" && result.outcome === "success")) {
          events.result(
            deferredFork.invocationId,
            deferredFork.call.name,
            result.content,
            result.outcome,
            result.retention,
            result.retentionFallback,
          )
        }
      }
    }
    if (stopped) return { status: "cancelled" }
    // A step boundary after the tool results: eligible input ends this AgentTurn.
    if (context.deliver()) return { status: "finished" }
  }
}

const runTool = async (
  tool: Tool | undefined,
  name: string,
  args: unknown,
  callId: string,
  modelCallId: string,
  invocationId: string | undefined,
  context: TurnContext,
  events: TurnEvents,
  signal: AbortSignal,
  imageInput: boolean,
  pdfInput: boolean,
  offered: ReadonlyArray<{ readonly name: string }>,
  contentPolicy: ContentPolicy | undefined,
): Promise<ToolResult> => {
  // A name no offered tool has is the model's text, so it is not recorded.
  const toolName = tool === undefined ? "unknown" : name
  const span = startSpan("ashe_agent.tool_call", { "ashe_agent.tool": toolName, "ashe_agent.tool.in_program": false }, context.trace)
  const startedAt = performance.now()
  const ended = (outcome: ToolOutcome, timedOut = false) => {
    endSpan(
      span,
      { "ashe_agent.tool.outcome": outcome, "ashe_agent.tool.timed_out": timedOut },
      outcome === "canceled" ? "canceled" : undefined,
    )
    recordDuration("ashe_agent.tool_call.duration", (performance.now() - startedAt) / 1000, {
      "ashe_agent.tool": toolName,
      "ashe_agent.tool.outcome": outcome,
      "ashe_agent.tool.in_program": false,
      "ashe_agent.tool.timed_out": timedOut,
    })
  }
  let result: ToolResult
  if (tool === undefined) {
    const offeredNames = offered.map((spec) => spec.name)
    const suggestion = closestOfferedTool(name, offeredNames)
    const hint = suggestion === null ? "" : ` Did you mean \`${suggestion}\`?`
    result = {
      outcome: "failed",
      content: `\`${name}\` is not offered in this request, so the call did not run.${hint}\nOffered tools: ${offeredNames.join(", ")}.`,
    }
  } else {
    try {
      result = await otelContext.with(withSpan(span, context.trace), () =>
        invokeTool(tool, args, {
          sessionId: context.session.id,
          runId: context.turn.runId,
          title: context.turn.title,
          modelId: context.turn.model,
          temperature: context.turn.temperature,
          reasoningEffort: context.turn.reasoningEffort,
          maxCheckpointWindowSize: context.turn.maxCheckpointWindowSize,
          modelCallId,
          ...(invocationId === undefined ? {} : { invocationId }),
          toolCallId: callId,
          cwd: context.session.sessionDir,
          imageInput,
          pdfInput,
          retainedAttachmentInfo: context.retainedAttachmentInfo,
          readRetainedAttachment: context.readRetainedAttachment,
          ...(context.sharedMemory === undefined ? {} : { sharedMemory: context.sharedMemory }),
          signal,
          deadline: Number.POSITIVE_INFINITY,
          clock: context.toolPolicy.clock,
          authorize: (check, also) => context.authorize(callId, check, also === undefined ? signal : AbortSignal.any([signal, also])),
          started: () => events.started(invocationId),
          onCancel: (note) => events.cancelNote(invocationId, note),
          note: () => events.note(invocationId),
          programCall: (program, outcome) => events.emit({
            type: "PROGRAM_CALL_FINISHED",
            modelCallId,
            toolCallId: callId,
            tool: program,
            outcome,
          }),
          offered: context.offered,
        }, context.toolPolicy),
      )
      result = observeToolResult(
        result,
        contentPolicy ?? { collectionBytes: 1024 * 1024, previewLines: 2_000, previewBytes: 50 * 1024 },
        invocationId ?? callId,
      )
    } catch (error) {
      if (signal.aborted || error instanceof IntegrityFailure) {
        ended("canceled")
        throw error
      }
      result = failedResult(error)
    }
  }
  ended(result.outcome, result.timedOut === true)
  return result
}
