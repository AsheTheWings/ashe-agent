import { dirname, join } from "node:path"
import type { AIMessage } from "@langchain/core/messages"
import { context as otelContext, ROOT_CONTEXT, type Context as TraceContext, type Span } from "@opentelemetry/api"
import { Context, Effect, Exit, Fiber, Layer } from "effect"
import {
  ARTIFACT_INTERACT_ACTION,
  type ActiveWorkflow,
  type Agent,
  type AgentSender,
  type ArtifactCommandDeclaration,
  type ArtifactDetail,
  type ArtifactInteractActionResult,
  type ArtifactSummary,
  type ClientTitleRegistration,
  type ClientToolDeclaration,
  type ClientToolOutcome,
  ErrorCode,
  type HistoryTarget,
  type InputMode,
  type InputReceipt,
  type MessageCategory,
  type MessageSender,
  type Model,
  type MutationScope,
  PERMISSION_ACTION,
  type PathCompletionResult,
  type PermissionActionResult,
  type RepresentationRef,
  type RetainedAttachmentRef,
  type SelectionPatch,
  type SemanticHistory,
  type SemanticPage,
  type Sender,
  type SessionEvent,
  type SessionEventBody,
  type SessionSelection,
  type SessionSummary,
  type SessionTitleSource,
  type SessionTitleView,
  type SessionWindowState,
  type SessionWindowTarget,
  type StagePathResult,
  type Title,
  type TitleSettings,
  type TurnInput,
  UNTITLED_TITLE,
} from "@ashe-agent/protocol"
import type { ModelPort } from "../agent/model.ts"
import { programCallsNote, unfinishedResult } from "../agent/notes.ts"
import { withholdingName, type Tool, type ToolResult, type ToolRun } from "../agent/tools.ts"
import type { ConversionPort, ImagePolicy } from "../content/conversion.ts"
import { AttachmentMedia, type ModelCapabilities, type ProjectedAttachment, type ProjectedPart } from "../content/media.ts"
import { ContentReferences, type ContentPolicy, type RetainedResult } from "../content/retention.ts"
import { databaseGuide, sessionTools, type SessionToolHost } from "../tools/session/index.ts"
import { artifactTools, type ArtifactToolsHub } from "../tools/artifact/index.ts"
import { dbTools } from "../tools/db/index.ts"
import { AgentDbStore, type AgentDbStoreOptions } from "../agent-dbs/store.ts"
import { ArtifactCompileError, type ArtifactCompilerPort } from "../artifacts/compiler.ts"
import { ArtifactRateLimiter } from "../artifacts/rate-limit.ts"
import { ArtifactStoreError } from "../artifacts/store.ts"
import { toolContentText, type ToolContent, type ToolOutcome } from "../agent/window.ts"
import { TitleRegistry, untitledTitle, type SessionTitle } from "../titles/registry.ts"
import { AttachmentError, AttachmentStore, type UploadLimits } from "../content/attachments.ts"
import { parseMarkdownContentImages, readHostNonTextFile, snapshotMarkdownImagesSync, sniffImageMediaType } from "../content/local-files.ts"
import { completeHostPaths } from "./path-completion.ts"
import { clientTitleInstructionsPath, clientTitleMetadata, InstructionsUnreadable, sha256, type KnownInstructions } from "../titles/setup.ts"
import { displayTitle, type FileMetadata } from "../titles/titles.ts"
import {
  clientNotification,
  currentDates,
  abnormalIdle,
  subscriptionTimeout,
  datesChanged,
  forkComponent,
  harnessInstructions,
  memoryRestored,
  rewindComponent,
  sessionMessage,
  scratchLost,
  sameDates,
  sameSubscribers,
  subscribersChanged,
  type Component,
  type SourceStates,
} from "../context/components.ts"
import { RESERVE, SCRATCH_FORK_MAX_BYTES, WORKING_MARGIN } from "../context/constants.ts"
import { allowanceMessage, catalogChanges, instructionsChange, renderSeed, seedTokens } from "../context/seed.ts"
import { itemTokens, projectedItemMedia } from "../context/sizes.ts"
import { CONTEXT_MANAGEMENT_TOOLS, UNCHECKED_CONTEXT_TOOLS } from "../context/tools.ts"
import type { AuxiliaryModels, Permission } from "../inputs/shapes.ts"
import {
  defaultReasoningEffort,
  effectiveReasoningEffort,
  effectiveTemperature,
  maxCheckpointWindowSize,
  workingMargin,
  type ConfiguredModel,
} from "../models/registry.ts"
import {
  compileRules,
  decide,
  PermissionDenied,
  PermissionRejected,
  whollyDenied,
  type PermissionCheck,
  type Rule,
} from "../permissions/rules.ts"
import { ProtocolError } from "../server/websocket.ts"
import { Store } from "../store/database.ts"
import { endSpan, isErrorClass, recordDuration, startLinkedRootSpan, startSpan, traced, withSpan, type ErrorClass } from "../telemetry/signals.ts"
import { toolPolicy as defaultToolPolicy, type ToolExecutionPolicy } from "../agent/tools.ts"
import { ContextManagement } from "./context-management.ts"
import { ActionBroker, ActionCanceled, ActionDisconnected, ActionTimedOut, ActionUnavailable } from "./actions.ts"
import { CommunicationStore, type Delivery, type Publication, type Reaction } from "./communication.ts"
import { IntegrityFailure } from "../agent/failure.ts"
import { ClientToolRegistry } from "../tools/client-tools.ts"
import {
  MAX_NOTIFY_BODY_BYTES,
  MAX_NOTIFY_HEADING_CHARS,
  MAX_NOTIFY_SOURCE_CHARS,
  MAX_STORED_CONTENT_METADATA_BYTES,
  MAX_STORED_CONTENTS_PER_SESSION,
  SlidingWindowRateLimiter,
} from "./client-primitives.ts"
import type { EmbeddedAgentImage, Item, NewWaitingEntry, WaitingEntry } from "./conversation.ts"
import type { FileRef } from "./file-state.ts"
import { SessionFiles, type StoredFile } from "./files.ts"
import {
  coalesceSelectionPatch,
  conflict,
  effectiveSelection,
  errorText,
  historyFingerprint,
  invalid,
  isContextInput,
  isContinuation,
  isForkAttach,
  isIndependent,
  notFound,
  randomSessionId,
  sameSelection,
  senderOwner,
  submissionFingerprint,
  takeCause,
  wire,
} from "./hub-helpers.ts"
import { SessionQueries } from "./queries.ts"
import { compactReplayEvents } from "./replay.ts"
import { SessionStore, type Catalogs, type SessionRecord, type TurnRecord } from "./store.ts"
import { SessionTitleUpdater } from "./title-updater.ts"
import { deriveBaseSessionTitle, normalizeManualTitle } from "./titles.ts"

export { randomSessionId } from "./hub-helpers.ts"
export type { Catalogs } from "./store.ts"

/** What a turn's runner gets from the hub. */
export interface TurnContext {
  readonly session: SessionRecord
  readonly turn: TurnRecord
  /** Persists an event of the turn and sends it to every subscriber. */
  readonly emit: (body: SessionEventBody) => SessionEvent
  /** The session's current checkpoint window: its harness instructions and its items. */
  readonly window: () => {
    readonly position: number
    readonly harness: string
    readonly systemEntryId?: string | null
    readonly thoughtEntryIds?: ReadonlyMap<string, string>
    readonly items: ReadonlyArray<Item>
  }
  /** The tools the session's rules leave offered now. */
  readonly tools: () => ReadonlyArray<Tool>
  /** Freezes a model call's request before it is sent and records that it started. */
  readonly storeContent: (sha256: string, data: string | Uint8Array, format?: string) => void
  /** Freezes a model call's request before it is sent and records that it started. */
  readonly beginModelCall: (call: {
    readonly modelCallId: string
    readonly snapshotId: string
    readonly ordinal: number
    readonly windowPosition: number
    readonly request: unknown
    readonly offeredTools: unknown
  }) => void
  /** Records a model call that ended without a retained response. */
  readonly discardModelCall: (modelCallId: string, outcome: "failed" | "cancelled" | "interrupted") => void
  /** Records a model call's assistant message as an item, in one transaction with the events that end its streams. */
  readonly commitAssistant: (
    message: AIMessage,
    events: ReadonlyArray<SessionEventBody>,
    modelCallId: string,
  ) => { readonly entryId: string; readonly invocationIds: ReadonlyArray<string> }
  /** Runs post-commit context work after the assistant commit becomes durable. */
  readonly afterCommit: () => void
  /** Publishes a completed non-context assistant message to matching agent subscriptions. */
  readonly publishAssistant: (
    entryId: string,
    text: string,
    category: "agent_intermediate" | "agent_final",
  ) => void
  /** Records a tool result as an item, in one transaction with its `TOOL_CALL_RESULT` event. */
  readonly commitResult: (
    result: {
      readonly callId: string
      readonly name: string
      readonly content: ToolContent
      readonly outcome: ToolOutcome
      readonly retentionFallback?: ToolContent
    },
    event: SessionEventBody,
    modelCallId: string,
    invocationId?: string,
    retention?: RetainedResult,
  ) => void
  /** Records the actual start of an owned tool invocation. */
  readonly toolStarted: (invocationId: string) => void
  /** Resolves retained attachment bytes into model-facing representations. */
  readonly projectAttachment: (
    item: Extract<Item, { kind: "user" }>,
    capabilities: ModelCapabilities,
    current: boolean,
    signal: AbortSignal,
    imagePolicy?: ImagePolicy,
  ) => Promise<ProjectedAttachment>
  /** Projects a retained tool-result image into a bounded model-facing representation. */
  readonly projectToolImage: (
    source: {
      readonly path: string
      readonly mimeType: string
      readonly data: string
      readonly representation?: RepresentationRef
      readonly metadata?: Readonly<Record<string, unknown>>
    },
    capabilities: ModelCapabilities,
    signal: AbortSignal,
    imagePolicy?: ImagePolicy,
  ) => Promise<ProjectedPart>
  /** Projects a retained PDF tool-result part for the model's declared capabilities. */
  readonly projectToolPdf: (
    source: {
      readonly filename: string
      readonly data: string
      readonly path?: string
      readonly attachmentId?: string
      readonly pageOffset?: number
      readonly pageLimit?: number
      readonly representation?: RepresentationRef
      readonly metadata?: Readonly<Record<string, unknown>>
    },
    capabilities: ModelCapabilities,
    signal: AbortSignal,
  ) => Promise<ReadonlyArray<ProjectedPart>>
  /** Metadata of a retained attachment referenced by this session. */
  readonly retainedAttachmentInfo: (attachmentId: string) => {
    readonly name: string
    readonly mediaType: string
    readonly format: string
  } | null
  /** The retained original of an attachment referenced by this session. */
  readonly readRetainedAttachment: (attachmentId: string) => {
    readonly name: string
    readonly mediaType: string
    readonly format: string
    readonly prefix: Uint8Array
    readonly load: () => Uint8Array
  } | null
  /**
   * At a complete step boundary, whether another input batch is eligible to
   * start the next turn. It never appends to the admitted turn.
   */
  readonly deliver: () => boolean
  /** Whether a cancel request, rather than a server stop, is ending the turn. */
  readonly isCancelled: () => boolean
  /**
   * Decides a tool call by the global rules, the session agent's rules, and
   * the session's grants. It returns when the call may run, waiting on an
   * ask until a client answers; it throws `PermissionDenied` for a denied
   * call, `PermissionRejected` for a rejected one, and the abort reason
   * when `signal` aborts while it waits.
   */
  readonly authorize: (toolCallId: string, check: PermissionCheck, signal: AbortSignal) => Promise<void>
  /** The trace context holding the turn's span, the parent of its model and tool call spans. */
  readonly trace: TraceContext
  /** Whether the session's rules leave `tool` offered: false for a tool they wholly deny. */
  readonly offered: (tool: Tool) => boolean
  /** The elapsed-time policy shared by every direct and code-mode tool invocation. */
  readonly toolPolicy: ToolExecutionPolicy
  /** The maximum checkpoint window size of the turn's model for the session's agent. */
  readonly maxCheckpointWindowSize: number
  /** Latest committed provider-usage anchor for `checkpointWindowPosition`, if any. */
  readonly checkpointWindowAnchor: (
    checkpointWindowPosition: number,
  ) => {
    readonly modelCallId: string
    readonly modelId: string | null
    readonly providerInputTokens: number
    readonly providerOutputTokens: number
    readonly maxEntryPosition: number
    readonly clearedCount: number
  } | null
  /** The next model-call ordinal of this turn. */
  readonly nextModelCallOrdinal: number
  /** The session's active multi-turn workflow for this turn. */
  readonly activeWorkflow: () => ActiveWorkflow
  /** A model call would leave less than the reserve: start ContextManagement and end this turn. */
  readonly reserveReached: (signal: AbortSignal) => void
  /**
   * A model call reached the checkpoint window limit: tool results are cleared
   * and ContextManagement starts (or retries), or after its third clearing hands
   * off and ends, the next checkpoint window constructed.
   */
  readonly limitReached: (signal: AbortSignal) => Promise<"retry" | "handoff" | "ended">
  /**
   * ContextManagement went idle: it goes on after a trim or a failed
   * validation, or ends with the next checkpoint window constructed. A
   * failure throws `TurnFailure`.
   */
  readonly idle: (signal: AbortSignal) => Promise<"handoff" | "ended">
}

export type TurnOutcome =
  | { readonly status: "finished" }
  | { readonly status: "cancelled" }
  | { readonly status: "failed"; readonly message: string; readonly code?: string }

/** Runs one turn to its end; interrupting it cancels the turn. */
export type TurnRunner = (context: TurnContext) => Effect.Effect<TurnOutcome>

/** A version of a session's user instructions: where it was read and what it says. */
export interface UserInstructions {
  /** The agent's title file, or the global instructions file. */
  readonly source: "title" | "global"
  readonly path: string
  readonly text: string
  readonly sha256: string
  readonly metadata: FileMetadata
}

/** What a session takes from its title, and the sources its developer components give. */
export interface SessionSetup {
  /** The title a new session starts with; it throws a `ProtocolError` for a key that is no title. */
  readonly resolve: (title: string | null) => SessionTitle
  /**
   * The title's user instructions as they stand now, or null when there are
   * none, or "unchanged" when the chosen file is `known`'s with the same
   * metadata; it throws `InstructionsUnreadable` when the chosen source
   * exists but cannot be used.
   */
  readonly userInstructions: (title: SessionTitle, known?: KnownInstructions) => UserInstructions | null | "unchanged"
  /** The catalogs as they stand now, without what `rules` deny. */
  readonly catalogs: (rules: ReadonlyArray<Rule>) => Catalogs
  /** The configured titles and the default one. */
  readonly titles: () => { readonly titles: ReadonlyArray<Title>; readonly defaultTitle: string | null }
  /** Backing title registry for dynamic Harness-Client title registration when available. */
  readonly titleRegistry?: TitleRegistry
}

export interface HubOptions {
  readonly models: ReadonlyArray<ConfiguredModel>
  /** The model port auxiliary calls go to. */
  readonly port: ModelPort
  /** The model of each auxiliary task; a task without one uses the model of the session's latest turn. */
  readonly auxiliaryModels?: AuxiliaryModels
  /** Whether to generate and refresh automatic session titles via auxiliary model calls; true by default. */
  readonly autoTitle?: boolean
  /** The model sessions start with when neither the request nor the agent names one. */
  readonly defaultModel: string
  readonly runner: TurnRunner
  readonly setup: SessionSetup
  /** The sessions' directories, memory generations, and scratch targets. */
  readonly files: SessionFiles
  /** The tools available now, before a session's rules withhold any. */
  readonly tools?: () => ReadonlyArray<Tool>
  /** Configured and active MCP server namespaces, used to reject colliding client tool namespaces. */
  readonly mcpNamespaces?: () => ReadonlySet<string>
  /** The global permission rules. */
  readonly permission?: Permission
  /** The home directory `~` and `$HOME` patterns expand to. */
  readonly home?: string
  /** The user's IANA time zone; UTC when unset. */
  readonly userTimeZone?: string
  /** The server's own time zone; the process's when unset. */
  readonly serverTimeZone?: string
  /** Elapsed-time limits for every tool invocation; a 300000 ms global limit when unset. */
  readonly toolPolicy?: ToolExecutionPolicy
  readonly uploads?: AttachmentStore
  readonly uploadLimits?: UploadLimits
  /** The resolved database file agents inspect with the official SQLite CLI. */
  readonly databasePath?: string
  readonly sqlite3Path?: string
  readonly contentPolicy?: ContentPolicy
  readonly contentReferences?: ContentReferences
  readonly conversion?: ConversionPort | null
  readonly artifactCompiler?: ArtifactCompilerPort | null
  readonly artifactMaxStateBytes?: number
  readonly agentDbs?: AgentDbStore
  readonly agentDbsDir?: string
  readonly agentDbOptions?: Omit<AgentDbStoreOptions, "dir">
  readonly artifactRateLimits?: {
    readonly eventMinIntervalMs?: number
    readonly eventWindowMs?: number
    readonly eventMaxInWindow?: number
    readonly stateMinIntervalMs?: number
    readonly stateWindowMs?: number
    readonly stateMaxInWindow?: number
  }
  readonly notifyRateLimits?: {
    readonly minIntervalMs?: number
    readonly windowMs?: number
    readonly maxInWindow?: number
  }
  readonly contentMediaOptions?: {
    readonly dpi: number
    readonly maxLongEdge: number
    readonly maxPixelsPerPage: number
    readonly pagesPerWindow: number
    readonly previewLines?: number
    readonly previewBytes: number
    readonly imagePolicy?: ImagePolicy
    readonly imageTokens?: number
    readonly pdfTokens?: number
  }
  readonly now?: () => number
}

type Listener = (event: SessionEvent) => void

interface Live {
  fiber: Fiber.Fiber<TurnOutcome>
  readonly turn: TurnRecord
  cancelled: boolean
  readonly span: Span
  readonly startedAt: number
}

type AskOutcome = { readonly kind: "allowed" } | { readonly kind: "rejected"; readonly message: string | undefined }

/** A permission request waiting for an answer, in memory only. */
interface Ask {
  readonly runId: string
  readonly title: string
  readonly rules: ReadonlyArray<Rule>
  readonly check: PermissionCheck
  actionId: string | null
  readonly settle: (outcome: AskOutcome) => void
  readonly fail: (error: Error) => void
}

class PermissionCollectionUnavailable extends Error {}

interface SessionState {
  readonly listeners: Set<Listener>
  live: Live | null
  /** A history operation owns advancement until it settles the prior turn and commits its replacement. */
  controlled: boolean
  /** Resolves once the interrupted turn's settlement callback has finished. */
  settled: (() => void) | null
  /** Permission requests waiting for an answer, by request id, in arrival order. */
  readonly asks: Map<string, Ask>
}

type Append = (body: SessionEventBody) => SessionEvent

/**
 * Keeps every session's live state: its subscribers, its running turn, and
 * its permission requests. Events are persisted before they are sent, so
 * subscribers and later readers see the same numbered history; input
 * waiting for a turn is stored in the session's conversation state.
 */
export class SessionHub {
  private readonly states = new Map<string, SessionState>()
  readonly actions = new ActionBroker((sessionId, body) => this.emit(sessionId, body))
  private readonly now: () => number
  readonly toolPolicy: ToolExecutionPolicy
  readonly attachments: AttachmentStore
  readonly communication: CommunicationStore
  readonly contentReferences: ContentReferences
  readonly attachmentMedia: AttachmentMedia
  readonly agentDbs: AgentDbStore
  readonly clientTools: ClientToolRegistry
  private readonly titleRegistry: TitleRegistry
  private readonly ownTitleRegistry: boolean
  private readonly notifyLimiter: SlidingWindowRateLimiter
  private readonly sessionTools: ReadonlyArray<Tool>
  private readonly artifactTools: ReadonlyArray<Tool>
  private readonly dbTools: ReadonlyArray<Tool>
  private readonly artifactCompiler: ArtifactCompilerPort | null
  private readonly artifactMaxStateBytes: number
  private readonly artifactEventLimiter: ArtifactRateLimiter
  private readonly artifactStateLimiter: ArtifactRateLimiter
  private stopping = false
  private starting = true
  private readonly context: ContextManagement
  private readonly subscriptionTimers = new Map<string, unknown>()
  private readonly queries: SessionQueries
  private readonly titleUpdater: SessionTitleUpdater

  constructor(
    readonly store: SessionStore,
    private readonly options: HubOptions,
  ) {
    this.now = options.now ?? Date.now
    this.attachments = options.uploads ?? new AttachmentStore(store.db, options.uploadLimits)
    this.communication = new CommunicationStore(store.db)
    this.contentReferences = options.contentReferences ?? new ContentReferences(store.db, options.files.sessionsDir)
    this.attachmentMedia = new AttachmentMedia(store.db, options.conversion ?? null, {
      dpi: options.contentMediaOptions?.dpi ?? 144,
      maxLongEdge: options.contentMediaOptions?.maxLongEdge ?? 2_048,
      maxPixelsPerPage: options.contentMediaOptions?.maxPixelsPerPage ?? 4_194_304,
      pagesPerWindow: options.contentMediaOptions?.pagesPerWindow ?? 8,
      previewLines: options.contentMediaOptions?.previewLines ?? 2_000,
      previewBytes: options.contentMediaOptions?.previewBytes ?? 50 * 1024,
      ...(options.contentMediaOptions?.imagePolicy === undefined ? {} : { imagePolicy: options.contentMediaOptions.imagePolicy }),
      now: () => this.now(),
    })
    this.sessionTools = sessionTools(this)
    this.artifactCompiler = options.artifactCompiler ?? null
    this.artifactMaxStateBytes = options.artifactMaxStateBytes ?? 256 * 1024
    this.artifactEventLimiter = new ArtifactRateLimiter({
      minIntervalMs: options.artifactRateLimits?.eventMinIntervalMs ?? 1_500,
      windowMs: options.artifactRateLimits?.eventWindowMs ?? 30_000,
      maxInWindow: options.artifactRateLimits?.eventMaxInWindow ?? 5,
      now: () => this.now(),
    })
    this.artifactStateLimiter = new ArtifactRateLimiter({
      minIntervalMs: options.artifactRateLimits?.stateMinIntervalMs ?? 50,
      windowMs: options.artifactRateLimits?.stateWindowMs ?? 10_000,
      maxInWindow: options.artifactRateLimits?.stateMaxInWindow ?? 40,
      now: () => this.now(),
    })
    this.artifactTools = artifactTools(this)
    this.agentDbs =
      options.agentDbs ??
      new AgentDbStore({
        dir: options.agentDbsDir ?? join(dirname(options.files.sessionsDir), "agent-dbs"),
        ...options.agentDbOptions,
      })
    this.dbTools = dbTools(this.agentDbs)
    this.titleRegistry = options.setup.titleRegistry ?? new TitleRegistry({}, null, "")
    this.ownTitleRegistry = options.setup.titleRegistry === undefined
    this.clientTools = new ClientToolRegistry(options.mcpNamespaces)
    this.notifyLimiter = new SlidingWindowRateLimiter({
      minIntervalMs: options.notifyRateLimits?.minIntervalMs ?? 500,
      windowMs: options.notifyRateLimits?.windowMs ?? 30_000,
      maxInWindow: options.notifyRateLimits?.maxInWindow ?? 10,
      now: () => this.now(),
    })
    this.toolPolicy = options.toolPolicy ?? defaultToolPolicy()
    this.context = new ContextManagement(
      {
        store,
        files: options.files,
        now: () => this.now(),
        commit: (sessionId, write) => this.commit(sessionId, write),
        publish: (sessionId, files) => this.publish(sessionId, files),
        seedSources: (session, window) => this.laterSeedSources(session, window),
        trace: (sessionId) => this.traceOf(sessionId),
      },
      {
        port: options.port,
        models: options.models,
        auxiliaryModels: options.auxiliaryModels ?? {},
        actions: this.actions,
        estimator: {
          ...(options.contentMediaOptions?.imageTokens === undefined ? {} : { imageTokens: options.contentMediaOptions.imageTokens }),
          ...(options.contentMediaOptions?.pdfTokens === undefined ? {} : { pdfTokens: options.contentMediaOptions.pdfTokens }),
        },
        projectedMedia: (item, turnModel) => {
          const selected = options.models.find((model) => model.id === (turnModel ?? item.model))
          return selected === undefined
            ? undefined
            : projectedItemMedia(
                item,
                { image: selected.imageInput, pdf: selected.pdfInput },
                options.contentMediaOptions?.pagesPerWindow ?? 8,
              )
        },
      },
    )
    this.queries = new SessionQueries({
      store,
      conversation: store.conversation,
      contentReferences: this.contentReferences,
      session: (sessionId) => this.session(sessionId),
      titles: () => this.titles(),
      configuredTitle: (key, sessionId) => this.resolveSessionTitle(sessionId, key),
      titleFileDescription: (key) => {
        if (this.ownTitleRegistry) return null
        const file = this.titleRegistry.titleFile(key)
        return file.state === "present" ? file.description : null
      },
      readUserInstructions: (title) => this.readInstructions(title),
      explicitAskPermissions: () => this.clientTools.explicitAskPermissions(),
      basePermission: options.permission,
      home: options.home ?? "/",
    })
    this.titleUpdater = new SessionTitleUpdater({
      store,
      conversation: store.conversation,
      port: options.port,
      models: options.models,
      auxiliaryModels: options.auxiliaryModels,
      enabled: options.autoTitle !== false,
      commit: (sessionId, write) => this.commit(sessionId, write),
    })
  }

  private get conversation() {
    return this.store.conversation
  }

  get databasePath() {
    return this.options.databasePath ?? "(the open harness database)"
  }

  get sqlite3Path() {
    return this.options.sqlite3Path ?? "/usr/bin/sqlite3"
  }

  /** The trace context of the session's running turn, the parent of the spans of its work; else the active one. */
  private traceOf(sessionId: string): TraceContext {
    const live = this.states.get(sessionId)?.live
    return live === null || live === undefined ? otelContext.active() : withSpan(live.span)
  }

  private get fileState() {
    return this.store.files
  }

  private get files() {
    return this.options.files
  }

  /**
   * Ends every turn a stopped server left running: withdraws its
   * unanswered permission requests, gives each of its tool calls without a
   * result an interrupted one, as an item when an assistant item holds the
   * call, which for an `execute` call lists the tool calls its program had
   * finished, then emits its interrupted event, all in one transaction. A
   * turn that ended withdrew its own requests and answered its own calls,
   * so only running turns can hold unanswered ones.
   */
  recover() {
    for (const { sessionId, runId } of this.store.runningTurns()) {
      const turn = this.store.getTurn(sessionId, runId)!
      this.store.db.transaction(() => {
        const window = this.conversation.currentWindow(sessionId)!
        for (const requestId of this.openRequests(sessionId, runId)) {
          this.store.appendEvent(sessionId, { type: "PERMISSION_WITHDRAWN", requestId, reason: "restart" }, this.now())
        }
        const openModelCalls = new Map<string, string>()
        const committedCalls = new Set<string>()
        for (const { event } of this.turnEvents(sessionId, runId)) {
          if (event.type === "MODEL_CALL_STARTED") openModelCalls.set(event.modelCallId, event.runId)
          if (event.type === "MODEL_CALL_COMMITTED") committedCalls.add(event.modelCallId)
          if (event.type === "MODEL_CALL_COMMITTED" || event.type === "MODEL_CALL_DISCARDED") {
            openModelCalls.delete(event.modelCallId)
          }
        }
        for (const modelCallId of openModelCalls.keys()) {
          this.store.appendEvent(
            sessionId,
            { type: "MODEL_CALL_DISCARDED", runId, modelCallId, reason: "interrupted" },
            this.now(),
          )
        }
        for (const { modelCallId, toolCallId, name, invocationId, started, program } of this.unansweredCalls(sessionId, runId)) {
          const unfinished = unfinishedResult("interrupted", started)
          const content = program === null ? unfinished : `${unfinished} ${programCallsNote(program)}`
          if (!committedCalls.has(modelCallId)) continue
          const author = this.turnAgent(sessionId, turn)
          this.conversation.appendToolResult(
            sessionId,
            window.position,
            {
              runId,
              title: author.title,
              model: author.model.id,
              temperature: author.model.temperature,
              reasoningEffort: author.model.reasoningEffort,
            },
            { callId: toolCallId, name, content, outcome: "interrupted" },
            modelCallId,
            invocationId,
          )
          this.store.appendEvent(
            sessionId,
            {
              type: "TOOL_CALL_RESULT",
              modelCallId,
              messageId: crypto.randomUUID(),
              toolCallId,
              role: "tool",
              content,
              outcome: "interrupted",
              ...(invocationId === undefined ? {} : { invocationId }),
            },
            this.now(),
          )
        }
        this.store.endTurn(sessionId, runId, "interrupted", this.now())
        this.store.appendEvent(sessionId, { type: "RUN_INTERRUPTED", threadId: sessionId, runId }, this.now())
      })()
      const waiting = this.conversation.waiting(sessionId)
      const continues =
        waiting.some(isIndependent) || waiting.some(isContinuation) || waiting.some(isContextInput)
      if (!continues) {
        this.store.db.transaction(() => this.publishAbnormal(sessionId, turn, "interrupted", null))()
      }
    }
  }

  /**
   * Settles what a stopped server left, before the hub serves, in order:
   * removes the files of sessions with no row, completes interrupted
   * memory publishes, attempts pending restores, settles the drafts of
   * ContextManagement workflows left running, records interrupted results, checks the
   * memory of every session without a pending restore, then starts turns
   * for waiting input in arrival order.
   */
  start() {
    this.files.sweep((id) => this.store.getSession(id) !== null)
    this.recoverForkIntents()
    for (const { id } of this.store.sessions()) this.reportingFailure(id, "memory_publish_failed", () => this.completePublish(id))
    const failed = new Set(this.fileState.sessionsPendingRestore().filter((id) => !this.restoreIfPending(id)))
    this.context.settleAtStart()
    this.recover()
    for (const { id } of this.store.sessions()) {
      if (!failed.has(id)) this.reportingFailure(id, "memory_check_failed", () => this.checkMemory(id))
    }
    this.starting = false
    this.restoreSubscriptionTimeouts()
    this.resumeWaiting(failed)
  }

  /** Finalizes durable fork intents whose effects never became visible, or abandons removed source invocations. */
  private recoverForkIntents() {
    for (const intent of this.communication.pendingForkIntents()) {
      const source = this.store.getSession(intent.source_session_id)
      const eligible =
        source !== null &&
        this.store.getTurn(source.id, intent.source_run_id) !== null &&
        this.store.db
          .query<{ n: number }, [string, string, string, string]>(
            `SELECT count(*) AS n FROM agent_tools
              WHERE session_id = ? AND entry_id = ? AND model_call_id = ? AND provider_call_id = ?
                AND settled_at IS NULL`,
          )
          .get(
            source.id,
            intent.source_invocation_id,
            intent.source_model_call_id,
            intent.source_provider_call_id,
          )!.n > 0
      if (!eligible) {
        this.files.removeSession(intent.branch_session_id)
        this.communication.abandonFork(intent.intent_id)
        continue
      }
      try {
        const prepared = this.prepareForkFiles(source.id, intent.branch_session_id)
        this.finalizeFork({
          intentId: intent.intent_id,
          source,
          sourceRunId: intent.source_run_id,
          sourceModelCallId: intent.source_model_call_id,
          sourceProviderCallId: intent.source_provider_call_id,
          sourceInvocationId: intent.source_invocation_id,
          branchId: intent.branch_session_id,
          prepared,
        })
      } catch {
        // Keep the intent for the next start; ordinary interruption still records no unperformed effect.
      }
    }
  }

  /** Runs `work` for the session, turning a failure into a session error event of `code`. */
  private reportingFailure(sessionId: string, code: string, work: () => void) {
    try {
      work()
    } catch (error) {
      const message = `${code === "memory_publish_failed" ? "completing the memory publish" : "checking memory"} failed: ${error instanceof Error ? error.message : String(error)}`
      try {
        this.commit(sessionId, (append) => append({ type: "SESSION_ERROR", code, message }))
      } catch {
        // Nothing more can be recorded; the next turn start checks memory again.
      }
    }
  }

  /**
   * Publishes `files` as the session's next memory generation: writes its
   * directory, records it as current, with `also` in the same transaction,
   * renames a new `memory` symlink over the old one, and removes the
   * session's other generation directories.
   */
  private publish(sessionId: string, files: ReadonlyArray<StoredFile>, also: () => void = () => {}) {
    traced("ashe_agent.memory_publish", {}, this.traceOf(sessionId), "memory_publish_failed", () => {
      const next = this.fileState.generations(sessionId).memory + 1
      const recorded = this.files.writeGeneration(sessionId, next, files)
      this.store.db.transaction(() => {
        this.fileState.recordGeneration(sessionId, next, recorded, this.now())
        also()
      })()
      this.completePublish(sessionId)
    })
  }

  /** Completes a publish a stop interrupted: points `memory` at the current generation and removes the others. */
  private completePublish(sessionId: string) {
    const current = this.fileState.generations(sessionId).memory
    if (current === 0) return
    this.files.pointMemory(sessionId, current)
    this.files.removeOtherGenerations(sessionId, current)
  }

  /** Stages a supported non-text host or session-workspace file directly into draft uploads. */
  async stagePath(
    ownerId: string,
    draftId: string,
    sessionId: string | null,
    rawPath: string,
  ): Promise<StagePathResult> {
    let sessionDir: string | null = null
    if (sessionId !== null) {
      const session = this.store.getSession(sessionId)
      if (session === null) throw notFound(`session ${sessionId}`)
      sessionDir = session.sessionDir
    }
    const home = this.options.home ?? "/"
    const read = await readHostNonTextFile(rawPath, {
      sessionDir,
      home,
      maxImageBytes: this.attachments.limits.maxImageBytes,
      maxFileBytes: this.attachments.limits.maxFileBytes,
    })
    if (!read.ok) {
      return read.kind === "rejected"
        ? { kind: "rejected", message: read.message }
        : { kind: "not_attachable", reason: read.reason }
    }
    try {
      const upload = this.attachments.stageBytes(ownerId, draftId, read.name, read.mediaType, read.bytes, this.now())
      if (upload.attachmentId === undefined || upload.contentId === undefined || upload.digest === null) {
        return { kind: "rejected", message: "the staged upload did not produce an attachment identity" }
      }
      return {
        kind: "staged",
        upload,
        attachment: {
          attachmentId: upload.attachmentId,
          contentId: upload.contentId,
          representationId: upload.contentId,
          name: upload.filename,
          mediaType: upload.mediaType,
          digest: upload.digest,
          sourcePath: read.resolvedPath,
        },
      }
    } catch (error) {
      if (error instanceof AttachmentError) {
        return { kind: "rejected", message: error.message }
      }
      throw error
    }
  }

  /** Completes host or session-workspace files and directories for composer `@` autocomplete. */
  async completePaths(
    sessionId: string | null,
    query: string,
    limit?: number,
  ): Promise<PathCompletionResult> {
    let sessionDir: string | null = null
    if (sessionId !== null) {
      const session = this.store.getSession(sessionId)
      if (session === null) throw notFound(`session ${sessionId}`)
      sessionDir = session.sessionDir
    }
    const home = this.options.home ?? "/"
    return completeHostPaths({
      query,
      sessionDir,
      home,
      ...(limit === undefined ? {} : { limit }),
      now: this.now,
    })
  }

  /** Stores a developer notification as waiting input, in a transaction the caller holds. */
  private queue(sessionId: string, component: Component, trigger: "notification" | "continuation" | "fork" = "notification") {
    const entry: NewWaitingEntry = { kind: "notification", inputId: crypto.randomUUID(), component, trigger }
    this.conversation.addWaiting(sessionId, entry, this.now())
  }

  /**
   * Checks the session's memory against its current generation and, on a
   * mismatch, republishes that generation, raises the memory restore
   * generation, and queues a memory restored component naming the paths
   * that differed.
   */
  private checkMemory(sessionId: string) {
    traced("ashe_agent.memory_check", {}, this.traceOf(sessionId), "memory_check_failed", () => {
      const generations = this.fileState.generations(sessionId)
      const recorded = this.fileState.generationFiles(sessionId, generations.memory)
      const check = this.files.checkMemory(sessionId, generations.memory, recorded)
      if (check.ok) return
      const restore = generations.memoryRestore + 1
      this.publish(sessionId, this.fileState.files(recorded), () => {
        this.fileState.setGenerations(sessionId, { memoryRestore: restore })
        this.queue(sessionId, memoryRestored(restore, check.paths))
      })
    })
  }

  /** Recreates a lost scratch target, raising the scratch generation and queuing a scratch lost component. */
  private checkScratch(sessionId: string) {
    if (!this.files.ensureScratch(sessionId)) return
    this.store.db.transaction(() => {
      const scratch = this.fileState.generations(sessionId).scratch + 1
      this.fileState.setGenerations(sessionId, { scratch })
      this.queue(sessionId, scratchLost(scratch, false))
    })()
  }

  /**
   * Queues, in a transaction the caller holds, the reconciled
   * notifications a rewind or fork leaves due: scratch lost and memory
   * restored, without paths, when the session's generation exceeds the one
   * the current checkpoint window knows.
   */
  private queueReconciledNotifications(sessionId: string, trigger: "notification" | "fork" = "notification") {
    const generations = this.fileState.generations(sessionId)
    const known = this.conversation.knownStates(sessionId, this.conversation.currentWindow(sessionId)!.position)
    if (generations.scratch > (known.scratchGeneration ?? 0)) this.queue(sessionId, scratchLost(generations.scratch, true), trigger)
    if (generations.memoryRestore > (known.memoryRestoreGeneration ?? 0)) {
      this.queue(sessionId, memoryRestored(generations.memoryRestore, null), trigger)
    }
  }

  /**
   * Completes the session's pending restore, if it has one: writes back its
   * research files, publishes its memory files as the next generation,
   * which drops the restore, and deletes the stored contents nothing
   * references. Returns whether no restore is pending; a failed one stays
   * pending and emits a session error event.
   */
  private restoreIfPending(sessionId: string): boolean {
    const refs = this.fileState.pendingRestore(sessionId)
    if (refs === null) return true
    try {
      traced("ashe_agent.restore", {}, this.traceOf(sessionId), "restore_failed", () => {
        this.files.writeResearch(sessionId, this.fileState.files(refs.filter((ref) => ref.area === "research")))
        this.publish(sessionId, this.fileState.files(refs.filter((ref) => ref.area === "memory")))
        // Only a complete publish drops the restore; one that failed after its commit is redone.
        this.store.db.transaction(() => {
          this.fileState.deletePendingRestore(sessionId)
          this.fileState.deleteUnreferencedContents()
        })()
      })
      return true
    } catch (error) {
      const message = `the rewind's restore of research and memory files failed and stays pending: ${error instanceof Error ? error.message : String(error)}`
      try {
        this.commit(sessionId, (append) => append({ type: "SESSION_ERROR", code: "restore_failed", message }))
      } catch {
        // The restore stays pending either way; the next request or server start tries again.
      }
      return false
    }
  }

  /** The research files of the session now and the files of its current memory generation, as a snapshot records them. */
  private currentFiles(sessionId: string): { readonly research: ReadonlyArray<StoredFile>; readonly refs: ReadonlyArray<FileRef> } {
    return traced("ashe_agent.snapshot", {}, this.traceOf(sessionId), "snapshot_failed", () => {
      const research = this.files.readResearch(sessionId)
      const memory = this.fileState.generationFiles(sessionId, this.fileState.generations(sessionId).memory)
      return {
        research,
        refs: [
          ...research.map((file) => ({ area: "research" as const, name: file.name, sha256: file.sha256 })),
          ...memory.map((file) => ({ area: "memory" as const, name: file.name, sha256: file.sha256 })),
        ],
      }
    })
  }

  /**
   * Starts turns for the input left waiting at a server stop, in arrival
   * order, once recovery is done; sessions in `skip`, whose restore just
   * failed, wait for a later request.
   */
  resumeWaiting(skip: ReadonlySet<string> = new Set()) {
    for (const sessionId of this.conversation.sessionsWaiting()) if (!skip.has(sessionId)) this.startNext(sessionId)
  }

  /** The events of the turn `runId`, from its input on. */
  private turnEvents(sessionId: string, runId: string) {
    const turn = this.store.getTurn(sessionId, runId)!
    return this.store.eventsAfter(sessionId, turn.firstSeq - 1)
  }

  /** The permission requests of the turn `runId` that are neither resolved nor withdrawn. */
  private openRequests(sessionId: string, runId: string): ReadonlyArray<string> {
    const open = new Set<string>()
    for (const { event } of this.turnEvents(sessionId, runId)) {
      if (event.type === "PERMISSION_REQUESTED" && event.runId === runId) open.add(event.requestId)
      if (event.type === "PERMISSION_RESOLVED" || event.type === "PERMISSION_WITHDRAWN") open.delete(event.requestId)
    }
    return [...open]
  }

  /** The tool calls the turn `runId` started streaming that have no result, with whether each started running. */
  private unansweredCalls(sessionId: string, runId: string) {
    type Call = {
      modelCallId: string
      toolCallId: string
      name: string
      invocationId?: string
      started: boolean
      program: Array<{ tool: string; outcome: string }> | null
    }
    const calls: Array<Call> = []
    const byInvocation = new Map<string, Call>()
    const find = (modelCallId: string, toolCallId: string, invocationId?: string) =>
      (invocationId === undefined ? undefined : byInvocation.get(invocationId)) ??
      calls.find((call) => call.modelCallId === modelCallId && call.toolCallId === toolCallId)
    const remove = (call: Call) => {
      const index = calls.indexOf(call)
      if (index >= 0) calls.splice(index, 1)
      if (call.invocationId !== undefined) byInvocation.delete(call.invocationId)
    }
    for (const { event } of this.turnEvents(sessionId, runId)) {
      if (event.type === "TOOL_CALL_START") {
        const call = {
          modelCallId: event.modelCallId,
          toolCallId: event.toolCallId,
          name: event.toolCallName,
          ...(event.invocationId === undefined ? {} : { invocationId: event.invocationId }),
          started: false,
          program: event.toolCallName === "execute" ? [] : null,
        }
        calls.push(call)
        if (call.invocationId !== undefined) byInvocation.set(call.invocationId, call)
      }
      if (event.type === "PROGRAM_CALL_FINISHED") {
        find(event.modelCallId, event.toolCallId)?.program?.push({ tool: event.tool, outcome: event.outcome })
      }
      if (event.type === "TOOL_EXECUTION_STARTED") {
        const call = find(event.modelCallId, event.toolCallId, event.invocationId)
        if (call !== undefined) call.started = true
      }
      if (event.type === "TOOL_CALL_RESULT") {
        const call = find(event.modelCallId, event.toolCallId, event.invocationId)
        if (call !== undefined) remove(call)
      }
    }
    const used = new Set(calls.flatMap((call) => (call.invocationId === undefined ? [] : [call.invocationId])))
    const rows = this.store.db
      .query<{ entry_id: string; model_call_id: string; provider_call_id: string | null }, [string, string]>(
        `SELECT a.entry_id, a.model_call_id, a.provider_call_id FROM agent_tools a
          JOIN session_entries e ON e.session_id = a.session_id AND e.entry_id = a.entry_id
          WHERE a.session_id = ? AND e.owner_turn_id = ? AND a.settled_at IS NULL
          ORDER BY e.position`,
      )
      .all(sessionId, runId)
    for (const call of calls) {
      if (call.invocationId !== undefined) continue
      const row = rows.find(
        (candidate) =>
          candidate.model_call_id === call.modelCallId &&
          candidate.provider_call_id === call.toolCallId &&
          !used.has(candidate.entry_id),
      )
      if (row === undefined) continue
      call.invocationId = row.entry_id
      used.add(row.entry_id)
    }
    return calls
  }

  private state(sessionId: string): SessionState {
    let state = this.states.get(sessionId)
    if (state === undefined) {
      state = { listeners: new Set(), live: null, controlled: false, settled: null, asks: new Map() }
      this.states.set(sessionId, state)
    }
    return state
  }


  /** The rules deciding a session's calls: global, then its title's, then its grants as allow rules. */
  rules(session: SessionRecord): ReadonlyArray<Rule> {
    return this.rulesForTurn(session, session.titleKey)
  }

  /** The rules one AgentTurn keeps for its whole run, with grants from its applied title. */
  private rulesForTurn(session: SessionRecord, title: string): ReadonlyArray<Rule> {
    return this.rulesOf(session.permission, this.store.grants(session.id, title))
  }

  private rulesOf(titlePermission: Permission | null, grants: ReturnType<SessionStore["grants"]>): ReadonlyArray<Rule> {
    const home = this.options.home ?? "/"
    return [
      ...compileRules(this.options.permission ?? {}, home),
      ...(titlePermission === null ? [] : compileRules(titlePermission, home)),
      ...grants.map((grant) => ({ ...grant, action: "allow" as const })),
    ]
  }

  private authorize(
    sessionId: string,
    runId: string,
    title: string,
    rules: ReadonlyArray<Rule>,
    toolCallId: string,
    check: PermissionCheck,
    signal: AbortSignal,
  ) {
    const decision = decide(rules, check)
    if (decision.action === "allow") return Promise.resolve()
    if (decision.action === "deny") {
      if (check.permission === "artifact_network") {
        const span = startSpan("ashe_agent.artifact.operation", {
          "ashe_agent.artifact.operation": "network_permission",
          "ashe_agent.artifact.kind": "app",
          "ashe_agent.artifact.source": "custom",
        })
        endSpan(span, {}, "artifact_network_denied")
      }
      return Promise.reject(new PermissionDenied(decision.denied))
    }
    signal.throwIfAborted()
    const asks = this.state(sessionId).asks
    const requestId = crypto.randomUUID()
    return new Promise<void>((resolve, reject) => {
      const ask: Ask = {
        runId,
        title,
        rules,
        check,
        actionId: null,
        settle: (outcome) => {
          signal.removeEventListener("abort", onAbort)
          asks.delete(requestId)
          if (outcome.kind === "allowed") resolve()
          else {
            if (check.permission === "artifact_network") {
              const span = startSpan("ashe_agent.artifact.operation", {
                "ashe_agent.artifact.operation": "network_permission",
                "ashe_agent.artifact.kind": "app",
                "ashe_agent.artifact.source": "custom",
              })
              endSpan(span, {}, "artifact_network_denied")
            }
            reject(new PermissionRejected(outcome.message))
          }
        },
        fail: (error) => {
          signal.removeEventListener("abort", onAbort)
          asks.delete(requestId)
          reject(error)
        },
      }
      const onAbort = () => {
        asks.delete(requestId)
        try {
          this.emit(sessionId, {
            type: "PERMISSION_WITHDRAWN",
            requestId,
            reason: this.stopping ? "restart" : "canceled",
          })
        } catch (error) {
          reject(error instanceof IntegrityFailure ? error : new IntegrityFailure(`the permission withdrawal could not be recorded: ${errorText(error)}`))
          return
        }
        reject(signal.reason)
      }
      asks.set(requestId, ask)
      signal.addEventListener("abort", onAbort, { once: true })
      try {
        this.emit(sessionId, {
          type: "PERMISSION_REQUESTED",
          requestId,
          runId,
          toolCallId,
          permission: check.permission,
          subjects: [...decision.asked],
          patterns: [...check.patterns],
        })
      } catch (error) {
        ask.fail(error instanceof IntegrityFailure ? error : new IntegrityFailure(`the permission request could not be recorded: ${errorText(error)}`))
        return
      }
      try {
        const action = this.actions.run<PermissionActionResult>(
          PERMISSION_ACTION,
          { requestId, permission: check.permission, subjects: [...decision.asked], patterns: [...check.patterns] },
          { sessionId, runId, clock: this.toolPolicy.clock, signal, onAssigned: (id) => (ask.actionId = id) },
        )
        void action.then(
          (outcome) => {
            try {
              this.answer(sessionId, requestId, outcome.result.answer, outcome.result.message, outcome.principal)
            } catch (error) {
              if (asks.get(requestId) !== ask) return
              try {
                this.emit(sessionId, {
                  type: "PERMISSION_WITHDRAWN",
                  requestId,
                  reason: this.stopping ? "restart" : "canceled",
                })
              } catch (emitError) {
                ask.fail(emitError instanceof Error ? emitError : new IntegrityFailure(errorText(emitError)))
                return
              }
              ask.fail(
                error instanceof IntegrityFailure
                  ? error
                  : new IntegrityFailure(`the permission decision could not be recorded: ${errorText(error)}`),
              )
            }
          },
          (error: unknown) => {
            if (asks.get(requestId) !== ask) return
            asks.delete(requestId)
            try {
              this.emit(sessionId, {
                type: "PERMISSION_WITHDRAWN",
                requestId,
                reason: this.stopping ? "restart" : "canceled",
              })
            } catch (emitError) {
              ask.fail(emitError instanceof IntegrityFailure ? emitError : new IntegrityFailure(`the permission withdrawal could not be recorded: ${errorText(emitError)}`))
              return
            }
            ask.fail(error instanceof IntegrityFailure ? error : new PermissionCollectionUnavailable(errorText(error)))
          },
        )
      } catch (error) {
        asks.delete(requestId)
        try {
          this.emit(sessionId, {
            type: "PERMISSION_WITHDRAWN",
            requestId,
            reason: this.stopping ? "restart" : "canceled",
          })
        } catch (emitError) {
          ask.fail(emitError instanceof IntegrityFailure ? emitError : new IntegrityFailure(`the permission withdrawal could not be recorded: ${errorText(emitError)}`))
          return
        }
        ask.fail(error instanceof IntegrityFailure ? error : new PermissionCollectionUnavailable(errorText(error)))
      }
    })
  }

  /**
   * Answers a pending permission request. `always` grants the request's
   * patterns for the rest of the session and approves the session's other
   * requests the grant now allows; `reject` rejects every other pending
   * request of the session with the same message.
   */
  answer(sessionId: string, requestId: string, answer: "once" | "always" | "reject", message: string | undefined, sender: Sender) {
    this.session(sessionId)
    const asks = this.state(sessionId).asks
    const ask = asks.get(requestId)
    if (ask === undefined) {
      const known = this.store
        .eventsAfter(sessionId, 0)
        .some(({ event }) => event.type === "PERMISSION_REQUESTED" && event.requestId === requestId)
      throw known
        ? new ProtocolError({ code: ErrorCode.alreadyResolved, message: `request ${requestId} is already resolved` })
        : notFound(`permission request ${requestId}`)
    }
    const resolved = (id: string, by: "once" | "always" | "reject", from?: Sender) =>
      this.emit(sessionId, {
        type: "PERMISSION_RESOLVED",
        requestId: id,
        answer: by,
        ...(by === "reject" && message !== undefined ? { message } : {}),
        ...(from === undefined ? {} : { sender: from }),
      })
    if (answer === "reject") {
      const others = [...asks.entries()].filter(([id]) => id !== requestId)
      resolved(requestId, "reject", sender)
      ask.settle({ kind: "rejected", message })
      for (const [id, other] of others) {
        if (other.actionId !== null) this.actions.cancel(other.actionId, "rejected with another pending permission request")
        resolved(id, "reject")
        other.settle({ kind: "rejected", message })
      }
      return
    }
    if (answer === "always") {
      this.store.addGrants(sessionId, ask.title, ask.check.permission, ask.check.patterns)
    }
    resolved(requestId, answer, sender)
    ask.settle({ kind: "allowed" })
    if (answer !== "always") return
    const granted = [
      ...ask.rules,
      ...ask.check.patterns.map((pattern) => ({
        permission: ask.check.permission,
        pattern,
        action: "allow" as const,
      })),
    ]
    for (const [id, other] of [...asks.entries()]) {
      if (decide(granted, other.check).action !== "allow") continue
      if (other.actionId !== null) this.actions.cancel(other.actionId, "allowed by another permission grant")
      resolved(id, "always")
      other.settle({ kind: "allowed" })
    }
  }

  private session(sessionId: string): SessionRecord {
    const session = this.store.getSession(sessionId)
    if (session === null) throw notFound(`session ${sessionId}`)
    return session
  }

  private emit(sessionId: string, body: SessionEventBody): SessionEvent {
    return this.commit(sessionId, (append) => append(body))
  }

  /**
   * Runs `write` in one transaction and sends the events it appended to
   * the session's subscribers once it commits; a failure sends none.
   */
  private commit<A>(sessionId: string, write: (append: (body: SessionEventBody) => SessionEvent) => A): A {
    const appended: Array<SessionEvent> = []
    let result: A
    try {
      result = this.store.db.transaction(() => {
        const before = this.observationRevision(sessionId)
        const value = write((body) => {
          const event = this.store.appendEvent(sessionId, body, this.now())
          appended.push(event)
          return event
        })
        const after = this.observationRevision(sessionId)
        const signaled = appended.some((event) =>
          [
            "INPUT_WAITING",
            "INPUT_WAITING_UPDATED",
            "INPUT_WAITING_REMOVED",
            "INPUT_WAITING_REORDERED",
            "INPUT_RECEIVED",
            "SESSION_REWOUND",
            "SELECTION_CHANGED",
            "RUN_STARTED",
            "RUN_FINISHED",
            "RUN_ERROR",
            "RUN_INTERRUPTED",
            "SESSION_ERROR",
            "DEVELOPER_MESSAGE",
            "WORKFLOW_STARTED",
            "CHECKPOINT_WINDOW_SEEDED",
            "OBSERVATION_CHANGED",
          ].includes(event.event.type),
        )
        if (after !== before && !signaled) {
          const event = this.store.appendEvent(sessionId, { type: "OBSERVATION_CHANGED", revision: after }, this.now())
          appended.push(event)
        }
        return value
      })()
    } catch (error) {
      if (error instanceof ProtocolError || error instanceof IntegrityFailure || error instanceof AttachmentError) throw error
      throw new IntegrityFailure(`the session state transaction failed: ${errorText(error)}`)
    }
    const listeners = this.state(sessionId).listeners
    for (const event of appended) for (const listener of listeners) listener(event)
    return result
  }

  isRunning(sessionId: string) {
    return this.states.get(sessionId)?.live != null
  }

  /** The configured models as clients list them, and the default one. */
  models(): { readonly models: ReadonlyArray<Model>; readonly defaultModel: string } {
    return {
      models: this.options.models.map((model) => ({
        id: model.id,
        name: model.name,
        contextLimit: model.contextLimit,
        maxCheckpointWindowSize: maxCheckpointWindowSize(model, null),
        imageInput: model.imageInput,
        pdfInput: model.pdfInput,
        temperatureCapable: model.temperatureCapable,
        temperature: model.temperatureCapable ? (model.settings.temperature ?? null) : null,
        reasoningEfforts: [...model.efforts],
        reasoningEffort: defaultReasoningEffort(model),
      })),
      defaultModel: this.options.defaultModel,
    }
  }

  private findModel(id: string): ConfiguredModel | undefined {
    return this.options.models.find((candidate) => candidate.id === id)
  }

  private model(id: string): ConfiguredModel {
    const model = this.findModel(id)
    if (model === undefined) throw invalid(`no configured model ${id}`)
    return model
  }

  /** `effort` when `model` lists it; refused otherwise. */
  private effort(model: ConfiguredModel, effort: string | undefined): string | null {
    if (effort === undefined) return null
    if (!model.efforts.includes(effort)) throw invalid(`the model ${model.id} lists no reasoning effort ${effort}`)
    return effort
  }

  private turnAgent(sessionId: string, turn: TurnRecord): Agent {
    const configured = turn.model === null ? undefined : this.findModel(turn.model)
    return {
      sessionId,
      title: turn.title,
      model: {
        id: turn.model,
        temperature: configured === undefined ? turn.temperature : effectiveTemperature(configured, turn.temperature),
        reasoningEffort: configured === undefined ? turn.reasoningEffort : effectiveReasoningEffort(configured, turn.reasoningEffort),
      },
    }
  }

  list(): ReadonlyArray<SessionSummary> {
    return this.store.listSessions(
      (id) => this.activeTurn(id),
      (id) => this.findModel(id),
    )
  }

  summary(sessionId: string): SessionSummary {
    return this.store.summary(this.session(sessionId), this.activeTurn(sessionId), (id) => this.findModel(id))
  }

  /** Canonical semantic history and successful request boundaries for an owner client. */
  semantics(sessionId: string): SemanticHistory {
    return this.queries.semantics(sessionId)
  }

  /** One bounded, revision-bound page of a semantic collection. */
  semanticPage(
    sessionId: string,
    object: "turns" | "entries",
    requestedRevision: string | undefined,
    cursor: string | undefined,
    limit = 50,
    direction: "forward" | "backward" = "forward",
  ): SemanticPage {
    return this.queries.semanticPage(sessionId, object, requestedRevision, cursor, limit, direction)
  }

  /** One full typed entry whose body a page omitted. */
  semanticBody(sessionId: string, entryId: string, contentId: string) {
    return this.queries.semanticBody(sessionId, entryId, contentId)
  }

  /** Lists all checkpoint windows of a session with snapshot counts and latest snapshot ids. */
  checkpointWindowsList(sessionId: string) {
    return this.queries.checkpointWindowsList(sessionId)
  }

  /** One bounded page of checkpoint window snapshot summaries, optionally filtered to one checkpoint window. */
  checkpointWindowSnapshots(
    sessionId: string,
    options: {
      readonly checkpointWindowPosition?: number | undefined
      readonly cursor?: string | undefined
      readonly direction?: "forward" | "backward" | undefined
      readonly limit?: number | undefined
    },
  ) {
    return this.queries.checkpointWindowSnapshots(sessionId, options)
  }

  /** One full successful checkpoint window snapshot by snapshot identity or generating model call identity. */
  checkpointWindowSnapshot(sessionId: string, selector: { readonly snapshotId: string } | { readonly modelCallId: string }) {
    return this.queries.checkpointWindowSnapshot(sessionId, selector)
  }

  /** Exact secondary timelines and untrimmed primary timeline currently visible to the agent. */
  timelines(sessionId: string) {
    this.session(sessionId)
    return this.context.timelines(sessionId)
  }

  /** Configured instructions, effective permission rules, and grants for one title on a session. */
  titleView(sessionId: string, requestedTitle?: string): SessionTitleView {
    return this.queries.titleView(sessionId, requestedTitle)
  }

  /** Stored provider counts for the requested calls, never reconstructed estimates. */
  modelCallUsage(sessionId: string, modelCallIds: ReadonlyArray<string>) {
    return this.queries.modelCallUsage(sessionId, modelCallIds)
  }

  /** A bounded chunk of an entry-owned retained capture. */
  retainedCapture(sessionId: string, entryId: string, contentId: string, offset: number, length: number) {
    return this.queries.retainedCapture(sessionId, entryId, contentId, offset, length)
  }

  /** The canonical facts a history confirmation covers, and its harness-issued token. */
  private mutationScope(sessionId: string, runId: string | undefined): { scope: MutationScope; target: HistoryTarget | null } {
    const turns = this.store.turns(sessionId)
    const selected =
      runId === undefined
        ? [...turns].reverse().find((turn) => turn.userMessageIds.length > 0 && turn.status !== "running")
        : turns.find((turn) => turn.runId === runId)
    const pendingInputIds = this.conversation.waiting(sessionId).map((entry) => entry.inputId)
    const activeTurnId = this.state(sessionId).live?.turn.runId ?? null
    const contextActive = this.context.activeWorkflow(sessionId) !== null
    const restorePending = this.fileState.pendingRestore(sessionId) !== null
    const readRevision = this.conversation.historyRevision(sessionId)
    const target: HistoryTarget | null =
      selected === undefined
        ? null
        : {
            runId: selected.runId,
            position: selected.position,
            userMessageIds: [...selected.userMessageIds],
            affectedTurnIds: turns.filter((turn) => turn.position >= selected.position).map((turn) => turn.runId),
            pendingInputIds,
            rewindEligible: selected.userMessageIds.length > 0,
            forkEligible: selected.userMessageIds.length > 0 && selected.status !== "running",
          }
    const facts = {
      sessionId,
      readRevision,
      activeTurnId,
      pendingInputIds,
      contextActive,
      restorePending,
      targetRunId: target?.runId ?? null,
      targetPosition: target?.position ?? null,
      targetStatus: selected?.status ?? null,
      targetUserMessageIds: target?.userMessageIds ?? [],
      affectedTurnIds: target?.affectedTurnIds ?? [],
    }
    const token = new Bun.CryptoHasher("sha256").update(JSON.stringify(facts)).digest("hex")
    return {
      scope: {
        token,
        sessionId,
        targetRunId: target?.runId ?? null,
        readRevision,
        activeTurnId,
        pendingInputIds,
        contextActive,
        restorePending,
      },
      target,
    }
  }

  /** Inspects one boundary and issues the scope a confirmed rewind or fork presents. */
  historyInspect(sessionId: string, runId: string | undefined) {
    this.session(sessionId)
    return this.mutationScope(sessionId, runId)
  }

  /** Refuses a confirmation whose displayed boundary, pending input or eligibility changed. */
  private verifyMutationScope(sessionId: string, runId: string | undefined, token: string) {
    const current = this.mutationScope(sessionId, runId)
    if (current.scope.token !== token) {
      throw conflict("the history confirmation is stale; inspect the boundary again")
    }
    return current
  }

  /** The durable result of one accepted history operation. */
  historyResult(sessionId: string, operationId: string) {
    return this.queries.historyResult(sessionId, operationId)
  }

  /** A revision of the facts owner observation reports, without entry bodies or stream chunks. */
  private observationRevision(sessionId: string): string {
    const session = this.session(sessionId)
    const pending = this.conversation.waiting(sessionId).map((entry) =>
      entry.kind === "user"
        ? [
            "user",
            entry.inputId,
            entry.submissionId ?? null,
            entry.text,
            entry.mode,
            entry.attachments?.map((attachment) => attachment.attachmentId) ?? [],
            entry.selection ?? null,
          ]
        : ["developer", entry.inputId, entry.trigger, entry.component.type, entry.component.name, entry.component.heading],
    )
    const turns = this.store.turns(sessionId).map((turn) => [turn.runId, turn.position, turn.status, turn.userMessageIds])
    return new Bun.CryptoHasher("sha256")
      .update(
        JSON.stringify({
          pending,
          turns,
          selection: session.selectionRevision,
          restore: this.fileState.pendingRestore(sessionId) !== null,
          context: this.store.contextWorkflow(sessionId)?.id ?? null,
          attention: this.actions.attentionForSession(sessionId),
          pendingActions: this.actions
            .pendingForSession(sessionId)
            .map((action) => [action.actionId, action.name, action.runId, action.needsHumanInput]),
        }),
      )
      .digest("hex")
  }

  private currentCheckpointWindowSize(sessionId: string, model: ConfiguredModel | undefined): number {
    const checkpointWindow = this.conversation.currentWindow(sessionId)
    if (checkpointWindow === null) return 0
    const items = this.conversation.items(sessionId, checkpointWindow.position)
    const currentClearedCount = items.filter((item) => item.kind === "result" && item.cleared === true).length
    const anchor = this.conversation.latestCommittedCallAnchor(sessionId, checkpointWindow.position)
    const estimator = {
      ...(this.options.contentMediaOptions?.imageTokens === undefined
        ? {}
        : { imageTokens: this.options.contentMediaOptions.imageTokens }),
      ...(this.options.contentMediaOptions?.pdfTokens === undefined
        ? {}
        : { pdfTokens: this.options.contentMediaOptions.pdfTokens }),
    }
    const mediaFor =
      model === undefined
        ? undefined
        : (candidate: Item) =>
            projectedItemMedia(
              candidate,
              { image: model.imageInput, pdf: model.pdfInput },
              this.options.contentMediaOptions?.pagesPerWindow ?? 8,
            )
    if (anchor !== null && (model === undefined || anchor.modelId === model.id) && anchor.clearedCount === currentClearedCount) {
      const delta = items
        .filter((item) => item.position > anchor.maxEntryPosition)
        .reduce((sum, item) => sum + itemTokens(item, estimator, mediaFor), 0)
      return anchor.providerInputTokens + anchor.providerOutputTokens + delta
    }
    const seedComponents = items.flatMap((item) =>
      item.kind === "component" && item.component.type === "seed" ? [item.component] : [],
    )
    const nonSeedTokens = items
      .filter((item) => !(item.kind === "component" && item.component.type === "seed"))
      .reduce((sum, item) => sum + itemTokens(item, estimator, mediaFor), 0)
    return seedTokens(checkpointWindow.harnessInstructions, seedComponents) + nonSeedTokens
  }

  /** A coherent owner snapshot of ordered pending input and coordinated eligibility. */
  observe(sessionId: string) {
    const session = this.session(sessionId)
    const summary = this.summary(sessionId)
    const waiting = this.conversation.waiting(sessionId)
    const turns = this.store.turns(sessionId)
    const active = this.state(sessionId).live
    const contextWorkflow = this.store.contextWorkflow(sessionId)
    const restorePending = this.fileState.pendingRestore(sessionId) !== null
    const rawRetryReason = this.retryReasonOf(sessionId)
    const canRetry =
      active === null &&
      !this.state(sessionId).controlled &&
      contextWorkflow === null &&
      !restorePending &&
      rawRetryReason !== null
    const effectiveSel = summary.activeSelection ?? summary.selection
    const activeModelId = effectiveSel.model.id
    const activeModel =
      activeModelId === null ? undefined : this.findModel(activeModelId)
    const currentCheckpointWindow = this.conversation.currentWindow(sessionId)
    return {
      sessionId,
      revision: this.observationRevision(sessionId),
      cursor: this.store.lastEventSeq(sessionId),
      selection: summary.selection,
      activeSelection: summary.activeSelection,
      titleSettings: summary.titleSettings,
      pending: waiting.map((entry) =>
        entry.kind === "user"
          ? {
              kind: "user" as const,
              inputId: entry.inputId,
              submissionId: entry.submissionId ?? null,
              text: entry.text,
              mode: entry.mode,
              sender: entry.sender,
              attachments: entry.attachments ?? [],
              selection: entry.selection ?? null,
            }
          : {
              kind: "developer" as const,
              inputId: entry.inputId,
              trigger: entry.trigger,
              componentType: entry.component.type,
              componentName: entry.component.name,
              heading: entry.component.heading,
            },
      ),
      execution: {
        activeTurnId: active?.turn.runId ?? null,
        activity: active === null ? ("idle" as const) : ("working" as const),
        canRetry,
        retryReason: canRetry ? rawRetryReason : null,
        canRewind: !restorePending && turns.some((turn) => turn.userMessageIds.length > 0),
        canFork: !restorePending && turns.some((turn) => turn.userMessageIds.length > 0 && turn.status !== "running"),
        activeWorkflow: contextWorkflow !== null ? ("context_management" as const) : ("none" as const),
        restorePending,
      },
      userTurnIds: turns.filter((turn) => turn.userMessageIds.length > 0).map((turn) => turn.runId),
      checkpointWindow: {
        position: currentCheckpointWindow?.position ?? 1,
        checkpointWindowSize: this.currentCheckpointWindowSize(sessionId, activeModel),
        maxCheckpointWindowSize:
          activeModel === undefined
            ? null
            : maxCheckpointWindowSize(activeModel, effectiveSel.maxCheckpointWindowSize),
        reserve: RESERVE,
        latestSnapshotId: this.conversation.latestSnapshotId(sessionId),
      },
      providerUsage: this.conversation.sessionProviderUsage(sessionId),
      attention: this.actions.attentionForSession(sessionId),
      pendingActions: this.actions.pendingForSession(sessionId),
    }
  }

  private activeTurn(sessionId: string): TurnRecord | null {
    return this.states.get(sessionId)?.live?.turn ?? null
  }


  /**
   * The tools `rules` leave offered: every available tool, direct-only client
   * tools matching the active title's toolsets, and `context` tools they do not
   * wholly deny, plus `context_append` and `context_get_open_items` under any rules.
   */
  private offeredTools(rules: ReadonlyArray<Rule>, sessionId?: string, titleKey?: string): ReadonlyArray<Tool> {
    const resolvedTitleKey = titleKey ?? (sessionId === undefined ? UNTITLED_TITLE : (this.store.getSession(sessionId)?.titleKey ?? UNTITLED_TITLE))
    const resolvedTitle = this.resolveSessionTitle(sessionId, resolvedTitleKey)
    const activeToolsets = new Set(resolvedTitle?.toolsets ?? [])
    return [
      ...(this.options.tools?.() ?? []),
      ...this.sessionTools,
      ...this.artifactTools,
      ...this.dbTools,
      ...this.clientTools.toolsForToolsets(activeToolsets),
      ...this.context.tools,
    ].filter((tool) => {
      if (!UNCHECKED_CONTEXT_TOOLS.includes(tool.spec.name) && whollyDenied(rules, withholdingName(tool))) return false
      return tool.actions === undefined || (sessionId !== undefined && tool.actions.every((name) => this.actions.available(sessionId, name)))
    })
  }

  private readInstructions(title: SessionTitle, known?: KnownInstructions): UserInstructions | null | "unchanged" {
    const fromSetup = this.options.setup.userInstructions(title, known)
    if (!this.ownTitleRegistry || fromSetup !== null) return fromSetup
    if (title.key !== null && title.instructions !== undefined && title.instructions !== null) {
      return {
        source: "title",
        path: clientTitleInstructionsPath(title.key),
        text: title.instructions,
        sha256: sha256(title.instructions),
        metadata: clientTitleMetadata(title.instructions),
      }
    }
    return null
  }

  private resolveLiveTitle(key: string): SessionTitle | null {
    if (key === UNTITLED_TITLE) return untitledTitle
    try {
      return this.options.setup.resolve(key)
    } catch {
      return this.ownTitleRegistry ? this.titleRegistry.resolve(key) : null
    }
  }

  private resolveSessionTitle(sessionId: string | undefined, key: string): SessionTitle | null {
    if (key === UNTITLED_TITLE) return untitledTitle
    const live = this.resolveLiveTitle(key)
    if (live !== null && live.providerId !== undefined && live.providerId !== null) return live
    if (sessionId !== undefined) {
      const snapshot = this.store.clientPrimitives.titleSnapshot(sessionId, key)
      if (snapshot !== null) {
        const instructions = this.conversation.content(snapshot.contentSha256) ?? ""
        const server = this.titleRegistry.serverEntry(key)
        return {
          key,
          displayTitle: snapshot.displayTitle,
          description: snapshot.description,
          providerId: snapshot.providerId,
          instructions,
          toolsets: snapshot.toolsets,
          preferredSettings: live?.preferredSettings ?? server?.preferredSettings ?? null,
          permission: live?.permission ?? server?.permission ?? null,
        }
      }
    }
    return live
  }

  private persistTitleSnapshot(sessionId: string, title: SessionTitle | null, at: number) {
    if (title === null || title.key === null || title.providerId === undefined || title.providerId === null) return
    const text = title.instructions ?? ""
    const digest = sha256(text)
    this.conversation.putContent(digest, text)
    this.store.clientPrimitives.upsertTitleSnapshot({
      sessionId,
      titleKey: title.key,
      displayTitle: title.displayTitle ?? displayTitle(title.key),
      description: title.description ?? null,
      providerId: title.providerId,
      toolsets: title.toolsets ?? [],
      contentSha256: digest,
      updatedAt: at,
    })
  }

  /** The user instructions the checkpoint window `window` knows, with their stored text, or null when it knows none. */
  private knownInstructions(sessionId: string, window: number): UserInstructions | null {
    const known = this.conversation.knownStates(sessionId, window).userInstructions
    if (known === undefined || known.kind === "none") return null
    const text = this.conversation.content(known.sha256)
    return text === null ? null : { source: known.kind, path: known.path, text, sha256: known.sha256, metadata: known.metadata }
  }

  /**
   * The seed sources of a construction after a ContextManagement workflow in the
   * checkpoint window `window`, read now; user instructions that cannot be
   * read keep those `window` knows, with an error saying so.
   */
  private laterSeedSources(session: SessionRecord, window: number) {
    const errors: Array<{ readonly code: string; readonly message: string }> = []
    const resolved = this.resolveSessionTitle(session.id, session.titleKey)
    const title: SessionTitle = resolved ?? {
      key: session.titleKey === UNTITLED_TITLE ? null : session.titleKey,
      preferredSettings: null,
      permission: session.permission,
    }
    let instructions: UserInstructions | null
    try {
      const read = this.readInstructions(title)
      instructions = read === "unchanged" ? this.knownInstructions(session.id, window) : read
    } catch (error) {
      if (!(error instanceof InstructionsUnreadable)) throw error
      errors.push({ code: "user_instructions_unreadable", message: `${error.message}; the known user instructions stay` })
      instructions = this.knownInstructions(session.id, window)
    }
    const generations = this.fileState.generations(session.id)
    return {
      sources: {
        harness: harnessInstructions(this.store.sessionsDir),
        instructions,
        title: session.titleKey === UNTITLED_TITLE ? null : (title.displayTitle ?? displayTitle(session.titleKey)),
        catalogs: this.options.setup.catalogs(this.rules(session)),
        sessionId: session.id,
        dates: this.dates(),
        scratchGeneration: generations.scratch,
        memoryRestoreGeneration: generations.memoryRestore,
      },
      errors,
    }
  }

  private dates() {
    return currentDates(this.now(), this.options.userTimeZone ?? "UTC", this.options.serverTimeZone)
  }

  private configuredTitle(title: string, sessionId?: string): SessionTitle | null {
    return this.resolveSessionTitle(sessionId, title)
  }

  private selectionFailure(sessionId: string, turn: TurnRecord): { readonly message: string; readonly code: string } | undefined {
    if (turn.title !== UNTITLED_TITLE && this.resolveSessionTitle(sessionId, turn.title) === null) {
      return { message: `the title ${turn.title} is not configured`, code: "title_unavailable" }
    }
    if (turn.model === null) return { message: "the session has no model selected", code: "model_unavailable" }
    const model = this.findModel(turn.model)
    if (model === undefined) return { message: `the model ${turn.model} is not configured`, code: "model_unavailable" }
    if (turn.temperature !== null && !model.temperatureCapable) {
      return {
        message: `the model ${model.id} does not support a temperature`,
        code: "temperature_unavailable",
      }
    }
    if (turn.reasoningEffort !== null && !model.efforts.includes(turn.reasoningEffort)) {
      return {
        message: `the model ${model.id} does not support the reasoning effort ${turn.reasoningEffort}`,
        code: "reasoning_effort_unavailable",
      }
    }
    if (turn.maxCheckpointWindowSize !== null) {
      if (turn.maxCheckpointWindowSize > model.contextLimit) {
        return {
          message: `the maxCheckpointWindowSize ${turn.maxCheckpointWindowSize} exceeds ${model.id}'s context limit ${model.contextLimit}`,
          code: "checkpoint_window_unavailable",
        }
      }
      const margin = workingMargin(turn.maxCheckpointWindowSize)
      if (margin < WORKING_MARGIN) {
        return {
          message: `the maxCheckpointWindowSize ${turn.maxCheckpointWindowSize} leaves a working margin of ${margin} tokens, below ${WORKING_MARGIN}`,
          code: "checkpoint_window_unavailable",
        }
      }
    }
    return undefined
  }

  private nextAdmissionSelection(
    current: SessionSelection,
    patch: SelectionPatch,
    remembered: Readonly<Record<string, TitleSettings>>,
  ): SessionSelection {
    let title = current.title
    let modelId = current.model.id
    let temperature = current.model.temperature
    let reasoningEffort = current.model.reasoningEffort
    let maxWindow = current.maxCheckpointWindowSize

    if (patch.title !== undefined && patch.title !== current.title) {
      title = patch.title
      const saved = remembered[title]
      if (saved !== undefined) {
        modelId = saved.model.id
        temperature = saved.model.temperature
        reasoningEffort = saved.model.reasoningEffort
        maxWindow = saved.maxCheckpointWindowSize
      } else {
        const listing = this.titles().titles.find((candidate) => candidate.key === title)
        const preferred = listing?.preferredSettings ?? null
        if (preferred !== null) {
          if (preferred.model !== undefined) {
            modelId = preferred.model.id
            temperature = preferred.model.temperature ?? null
            reasoningEffort = preferred.model.reasoningEffort ?? null
            maxWindow = preferred.maxCheckpointWindowSize ?? null
          } else if (preferred.maxCheckpointWindowSize !== undefined) {
            maxWindow = preferred.maxCheckpointWindowSize
          }
        }
      }
    }

    if (patch.model?.id !== undefined && patch.model.id !== modelId) {
      modelId = patch.model.id
      temperature = null
      reasoningEffort = null
      maxWindow = null
    }
    if (patch.model?.temperature !== undefined) temperature = patch.model.temperature
    if (patch.model?.reasoningEffort !== undefined) reasoningEffort = patch.model.reasoningEffort
    if (patch.maxCheckpointWindowSize !== undefined) maxWindow = patch.maxCheckpointWindowSize

    return {
      title,
      model: { id: modelId, temperature, reasoningEffort },
      maxCheckpointWindowSize: maxWindow,
    }
  }

  private admissionSelection(session: SessionRecord, taken: ReadonlyArray<WaitingEntry>) {
    let selection: SessionSelection = effectiveSelection(
      session.titleKey,
      session.model,
      session.temperature,
      session.reasoningEffort,
      session.maxCheckpointWindowSize,
    )
    const remembered: Record<string, TitleSettings> = { ...this.store.titleSettings(session.id) }
    const steps: Array<{ readonly inputId: string; readonly selection: SessionSelection; readonly before: SessionSelection }> = []
    for (const entry of taken) {
      if (entry.kind !== "user" || entry.selection === undefined) continue
      const before = selection
      selection = this.nextAdmissionSelection(selection, entry.selection, remembered)
      remembered[selection.title] = {
        model: selection.model,
        maxCheckpointWindowSize: selection.maxCheckpointWindowSize,
      }
      steps.push({ inputId: entry.inputId, selection, before })
    }
    const configured = this.configuredTitle(selection.title, session.id)
    const effective: SessionRecord = {
      ...session,
      titleKey: selection.title,
      model: selection.model.id,
      temperature: selection.model.temperature,
      reasoningEffort: selection.model.reasoningEffort,
      maxCheckpointWindowSize: selection.maxCheckpointWindowSize,
      permission: configured?.permission ?? null,
    }
    return { selection, steps, effective }
  }

  /** A new session id that no session and no directory has. */
  private newSessionId() {
    for (;;) {
      const id = randomSessionId()
      if (this.store.getSession(id) === null) return id
    }
  }

  /**
   * Creates a session in its own new directory, starting with `title`, else
   * `defaultTitle`, else `untitled`. Unspecified model, temperature, reasoning
   * effort, and maxCheckpointWindowSize fields default from the title's
   * `preferredSettings` (when no explicit model id overrides it), else
   * `defaultModel` and the model's defaults. Its first checkpoint window is
   * constructed with it; a seed component or the tool definitions over their
   * allowance, or user instructions that cannot be read, fail the creation.
   */
  create(params: {
    title?: string
    model?: string | null
    temperature?: number | null
    reasoningEffort?: string | null
    maxCheckpointWindowSize?: number | null
  }): SessionSummary {
    const resolvedTitle =
      params.title === UNTITLED_TITLE
        ? untitledTitle
        : params.title === undefined
          ? this.options.setup.resolve(null)
          : (() => {
              const live = this.resolveLiveTitle(params.title)
              if (live === null) throw invalid(`no title ${params.title}`)
              return live
            })()
    const titleKey = resolvedTitle.key ?? UNTITLED_TITLE
    const preferred = resolvedTitle.preferredSettings
    const modelExplicit = params.model !== undefined
    const selectedModelId: string | null = modelExplicit ? (params.model ?? null) : (preferred?.model?.id ?? this.options.defaultModel)
    const model = selectedModelId === null ? null : this.model(selectedModelId)

    const temperature =
      params.temperature !== undefined
        ? params.temperature
        : !modelExplicit
          ? (preferred?.model?.temperature ?? null)
          : null
    const rawEffort =
      params.reasoningEffort !== undefined
        ? params.reasoningEffort
        : !modelExplicit
          ? (preferred?.model?.reasoningEffort ?? null)
          : null
    const maxWindow =
      params.maxCheckpointWindowSize !== undefined
        ? params.maxCheckpointWindowSize
        : !modelExplicit
          ? (preferred?.maxCheckpointWindowSize ?? null)
          : null

    if (model === null) {
      if (temperature !== null) throw invalid("a session without a model cannot select a temperature")
      if (rawEffort !== null) throw invalid("a session without a model cannot select a reasoning effort")
      if (maxWindow !== null) throw invalid("a session without a model cannot select a maxCheckpointWindowSize")
    } else {
      if (temperature !== null && !model.temperatureCapable) {
        throw invalid(`the model ${model.id} does not accept a temperature`)
      }
      if (maxWindow !== null) {
        if (maxWindow > model.contextLimit) {
          throw invalid(`maxCheckpointWindowSize ${maxWindow} exceeds ${model.id}'s context limit ${model.contextLimit}`)
        }
        const margin = workingMargin(maxWindow)
        if (margin < WORKING_MARGIN) {
          throw invalid(`maxCheckpointWindowSize ${maxWindow} leaves a working margin of ${margin} tokens, below ${WORKING_MARGIN}`)
        }
      }
    }
    const reasoningEffort = model === null || rawEffort === null ? null : this.effort(model, rawEffort)
    const id = this.newSessionId()
    const rules = this.rulesOf(resolvedTitle.permission, [])
    const harness = harnessInstructions(this.store.sessionsDir)
    const cause = { "ashe_agent.checkpoint_window.cause": "creation" } as const
    let unreadable: unknown = null
    const failure = (error: unknown) => (error === unreadable ? "user_instructions_unreadable" : "checkpoint_window_failed")
    const { instructions, seed } = traced("ashe_agent.checkpoint_window_construction", cause, otelContext.active(), failure, () => {
      let instructions: UserInstructions | null
      try {
        const read = this.readInstructions(resolvedTitle)
        instructions = read === "unchanged" ? null : read
      } catch (error) {
        unreadable = invalid(error instanceof Error ? error.message : String(error))
        throw unreadable
      }
      const seed = renderSeed({
        harness,
        instructions,
        title: resolvedTitle.key === null ? null : (resolvedTitle.displayTitle ?? displayTitle(resolvedTitle.key)),
        catalogs: this.options.setup.catalogs(rules),
        sessionId: id,
        dates: this.dates(),
        scratchGeneration: 0,
        memoryRestoreGeneration: 0,
        tools: this.offeredTools(rules, id, titleKey).map((tool) => tool.spec),
      })
      if (!seed.ok) throw invalid(`the session's first checkpoint window cannot be built: ${allowanceMessage(seed.issue)}`)
      return { instructions, seed }
    })
    const createdAt = this.now()
    this.withSessionFiles(id, () => {
      const memory = this.options.files.writeGeneration(id, 1, [])
      this.options.files.pointMemory(id, 1)
      this.store.db.transaction(() => {
        this.store.createSession(
          {
            id,
            titleKey,
            model: model?.id ?? null,
            temperature,
            reasoningEffort,
            maxCheckpointWindowSize: maxWindow,
            permission: resolvedTitle.permission,
            createdAt,
          },
          null,
        )
        this.fileState.recordGeneration(id, 1, memory, createdAt)
        this.persistTitleSnapshot(id, resolvedTitle, createdAt)
        if (instructions !== null) this.conversation.putContent(instructions.sha256, instructions.text)
        const window = this.conversation.insertWindow(id, null, harness, createdAt)
        for (const component of seed.components) this.conversation.appendItem(id, window.position, null, { kind: "component", component })
        this.store.appendEvent(
          id,
          { type: "CHECKPOINT_WINDOW_SEEDED", runId: null, checkpointWindow: window.position, components: seed.components.map(wire) },
          createdAt,
        )
      })()
    })
    recordDuration("ashe_agent.checkpoint_window.size", seedTokens(harness, seed.components), cause)
    return this.summary(id)
  }

  /**
   * Creates the files of a new session, its directory with `research/`,
   * its memory directory, and its scratch target, readable by the server's
   * user only, then runs `make`, which writes its first memory generation
   * and records the session; when `make` fails, exactly the files this
   * attempt created are removed.
   */
  private withSessionFiles<A>(id: string, make: () => A): A {
    const remove = this.options.files.createLayout(id)
    try {
      return make()
    } catch (error) {
      remove()
      throw error
    }
  }

  /**
   * Sends the session's persisted events after `afterSeq`, then every live
   * event, to `listener`. Both happen in one synchronous step, so no event
   * is missed or repeated. Returns the unsubscribe function.
   */
  subscribe(sessionId: string, afterSeq: number, listener: Listener): () => void {
    this.session(sessionId)
    for (const event of this.store.eventsAfter(sessionId, afterSeq)) listener(event)
    const listeners = this.state(sessionId).listeners
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  /**
   * Atomically snapshots compacted persisted replay events and attaches a live
   * listener for every subsequent event, with no gap or duplicate.
   *
   * In `"tail"` mode when `afterSeq` is omitted, replays only from the active
   * turn (or the latest abnormal turn when idle) so huge idle sessions open in
   * O(1) while an actively streaming turn still delivers its full live state.
   */
  subscribeInline(
    sessionId: string,
    options: { readonly afterSeq: number | undefined; readonly replay: "compact" | "tail" },
    listener: Listener,
  ): { readonly session: SessionSummary; readonly events: ReadonlyArray<SessionEvent>; readonly unsubscribe: () => void } {
    this.session(sessionId)
    let fromSeq = options.afterSeq ?? 0
    if (options.replay === "tail" && options.afterSeq === undefined) {
      const live = this.state(sessionId).live?.turn ?? null
      if (live !== null) {
        fromSeq = Math.max(0, live.firstSeq - 1)
      } else {
        const latest = this.store.latestTurn(sessionId)
        if (latest !== null && latest.status !== "finished") {
          fromSeq = Math.max(0, latest.firstSeq - 1)
        } else {
          fromSeq = this.store.lastEventSeq(sessionId)
        }
      }
    }
    const persisted = this.store.eventsAfter(sessionId, fromSeq)
    const prefix: Array<SessionEvent> = []
    if (options.replay === "tail" && options.afterSeq === undefined && fromSeq > 0) {
      const waitingUserIds = new Set(
        this.conversation
          .waiting(sessionId)
          .filter((entry): entry is Extract<typeof entry, { kind: "user" }> => entry.kind === "user")
          .map((entry) => entry.inputId),
      )
      if (waitingUserIds.size > 0) {
        prefix.push(...this.store.waitingEventsUpTo(sessionId, fromSeq, waitingUserIds))
      }
    }
    const events = compactReplayEvents(prefix.length > 0 ? [...prefix, ...persisted] : persisted)
    const session = this.summary(sessionId)
    const listeners = this.state(sessionId).listeners
    listeners.add(listener)
    return { session, events, unsubscribe: () => listeners.delete(listener) }
  }

  /** The configured and live client-registered titles, each with metadata and preferredSettings, and the default title. */
  titles() {
    const configured = this.options.setup.titles()
    const merged = new Map<string, Title>()
    for (const item of configured.titles) merged.set(item.key, item)
    if (this.ownTitleRegistry) {
      for (const item of this.titleRegistry.list()) merged.set(item.key, item)
    }
    return {
      titles: [
        {
          key: UNTITLED_TITLE,
          title: displayTitle(UNTITLED_TITLE),
          description: null,
          preferredSettings: null,
          titleFile: { state: "absent" as const },
          builtin: true,
          providerId: null,
          toolsets: [],
        },
        ...merged.values(),
      ],
      defaultTitle: configured.defaultTitle,
    }
  }

  /**
   * Takes a user message: it is stored as waiting input, then starts a turn
   * on an idle session. Waiting, a steered message is admitted as a new turn
   * at the running turn's next complete step, and a queued one starts a turn
   * after it ends; messages of each lane enter in arrival order.
   */
  input(
    sessionId: string,
    text: string,
    mode: InputMode | undefined,
    sender: MessageSender,
    options: {
      /** The caller's stable identity for this submission; a retry reuses it and its payload. */
      readonly submissionId?: string
      readonly selection?: SelectionPatch
      readonly attachments?: ReadonlyArray<RetainedAttachmentRef>
      /** The sending session for a peer submission, whose retained attachments it owns. */
      readonly fromSessionId?: string
      /** The session whose turn owns an optional atomic subscription operation. */
      readonly actorSessionId?: string
      /** The sender's turn that owns an optional atomic subscription operation. */
      readonly actorRunId?: string
      readonly subscribeTo?: { readonly intermediateMessages: boolean; readonly notificationTimeoutMs?: number }
      /** Leaves activity notification and turn start to the caller after an enclosing transaction commits. */
      readonly deferStart?: boolean
    } = {},
  ): { readonly inputId: string; readonly submissionId: string } {
    this.session(sessionId)
    const submissionId = options.submissionId ?? crypto.randomUUID()
    const fingerprint = submissionFingerprint({
      text,
      mode,
      selection: options.selection,
      attachments: options.attachments,
    })
    const accepted = this.store.inputReceipt(sessionId, submissionId)
    if (accepted !== null) {
      if (accepted.fingerprint !== fingerprint) {
        throw conflict(`submission ${submissionId} already accepted a different payload`)
      }
      return { inputId: accepted.inputId, submissionId }
    }
    if (this.stopping) throw conflict("the server is stopping")
    if (this.state(sessionId).controlled) throw conflict("the session's history is being changed")
    const inputId = crypto.randomUUID()
    const entry = {
      kind: "user" as const,
      inputId,
      submissionId,
      text,
      mode: mode ?? "steer",
      sender,
      ...(options.selection === undefined ? {} : { selection: options.selection }),
      ...(options.attachments === undefined || options.attachments.length === 0 ? {} : { attachments: options.attachments }),
    }
    let acceptedInputId: string = inputId
    let scheduledTimeoutAt: number | null = null
    this.commit(sessionId, (append) => {
      if (options.subscribeTo !== undefined) {
        if (
          options.fromSessionId === undefined ||
          options.actorSessionId === undefined ||
          options.actorRunId === undefined
        ) {
          throw invalid("a peer subscription needs its source session and turn")
        }
        const now = this.now()
        const timeoutMs =
          options.subscribeTo.notificationTimeoutMs === undefined
            ? null
            : this.validateNotificationTimeoutMs(options.subscribeTo.notificationTimeoutMs)
        scheduledTimeoutAt = timeoutMs === null ? null : now + timeoutMs
        this.communication.subscribe(
          options.actorSessionId,
          sessionId,
          options.subscribeTo.intermediateMessages,
          options.actorSessionId,
          options.actorRunId,
          now,
          this.conversation.lastItemPosition(sessionId),
          scheduledTimeoutAt,
        )
      }
      const existingSteer =
        entry.mode === "steer" && sender.kind !== "session" && !this.isPendingFrozen(sessionId)
          ? this.conversation
              .waiting(sessionId)
              .find(
                (candidate): candidate is Extract<WaitingEntry, { kind: "user" }> =>
                  candidate.kind === "user" && candidate.mode === "steer" && candidate.sender.kind !== "session",
              )
          : undefined
      if (existingSteer !== undefined && sender.kind !== "session") {
        const mergedText =
          existingSteer.text.trim() === ""
            ? text
            : text.trim() === ""
              ? existingSteer.text
              : `${existingSteer.text}\n\n${text}`
        if (options.attachments !== undefined && options.attachments.length > 0) {
          this.attachments.claim(senderOwner(sender), sessionId, existingSteer.inputId, options.attachments, this.now())
        }
        const seen = new Set((existingSteer.attachments ?? []).map((attachment) => attachment.attachmentId))
        const mergedAttachments = [
          ...(existingSteer.attachments ?? []),
          ...(options.attachments ?? []).filter((attachment) => !seen.has(attachment.attachmentId)),
        ]
        const mergedSelection = coalesceSelectionPatch(existingSteer.selection, options.selection)
        if (mergedAttachments.length > 0) {
          this.attachments.syncWaitingReferences(
            senderOwner(sender),
            sessionId,
            existingSteer.inputId,
            mergedAttachments,
            this.now(),
          )
        }
        this.store.acceptInput(sessionId, submissionId, existingSteer.inputId, fingerprint, this.now())
        const { attachments: _prevAttachments, selection: _prevSelection, ...steerBase } = existingSteer
        this.conversation.updateWaiting(sessionId, {
          ...steerBase,
          text: mergedText,
          ...(mergedAttachments.length === 0 ? {} : { attachments: mergedAttachments }),
          ...(mergedSelection === undefined ? {} : { selection: mergedSelection }),
        })
        append({
          type: "INPUT_WAITING_UPDATED",
          inputId: existingSteer.inputId,
          submissionId,
          text: mergedText,
          mode: "steer",
          ...(mergedAttachments.length === 0 ? {} : { attachments: mergedAttachments }),
        })
        acceptedInputId = existingSteer.inputId
        return
      }
      this.store.acceptInput(sessionId, submissionId, inputId, fingerprint, this.now())
      if (options.attachments !== undefined && options.attachments.length > 0) {
        if (sender.kind === "session") {
          this.attachments.claimFromSession(sender.sessionId, sessionId, inputId, options.attachments, this.now())
        } else {
          this.attachments.claim(senderOwner(sender), sessionId, inputId, options.attachments, this.now())
        }
      }
      this.conversation.addWaiting(sessionId, entry, this.now())
      append({
        type: "INPUT_WAITING",
        inputId,
        submissionId,
        text,
        mode: entry.mode,
        sender,
        ...(entry.attachments === undefined ? {} : { attachments: entry.attachments }),
      })
    })
    if (options.subscribeTo !== undefined && options.actorSessionId !== undefined) {
      if (scheduledTimeoutAt !== null) {
        this.scheduleSubscriptionTimeout(options.actorSessionId, sessionId, scheduledTimeoutAt)
      } else {
        this.clearSubscriptionTimer(options.actorSessionId, sessionId)
      }
    }
    if (options.deferStart !== true) {
      if (
        sender.kind !== "session" &&
        this.state(sessionId).live === null &&
        this.isPendingFrozen(sessionId) &&
        this.context.activeWorkflow(sessionId) === null
      ) {
        this.startSpecificWaiting(sessionId, acceptedInputId)
      } else {
        this.startNext(sessionId)
      }
    }
    return { inputId: acceptedInputId, submissionId }
  }

  /** Updates a still-waiting human user input in place, preserving its mode and queue position. */
  updateWaitingInput(
    sessionId: string,
    inputId: string,
    owner: Sender,
    update: {
      readonly text: string
      readonly attachments?: ReadonlyArray<RetainedAttachmentRef>
      readonly selection?: SelectionPatch
    },
  ): { readonly inputId: string } {
    this.session(sessionId)
    if (this.stopping) throw conflict("the server is stopping")
    if (this.state(sessionId).controlled) throw conflict("the session's history is being changed")
    const nextAttachments = update.attachments ?? []
    if (update.text.trim() === "" && nextAttachments.length === 0) {
      throw invalid("a waiting input must have text or attachments")
    }
    this.commit(sessionId, (append) => {
      const existing = this.conversation
        .waiting(sessionId)
        .find(
          (candidate): candidate is Extract<WaitingEntry, { kind: "user" }> =>
            candidate.kind === "user" && candidate.inputId === inputId && candidate.sender.kind !== "session",
        )
      if (existing === undefined) throw notFound(`waiting input ${inputId} is no longer pending`)
      this.attachments.syncWaitingReferences(senderOwner(owner), sessionId, inputId, nextAttachments, this.now())
      const nextSelection = update.selection === undefined ? existing.selection : update.selection
      const { attachments: _prevAttachments, selection: _prevSelection, ...existingBase } = existing
      this.conversation.updateWaiting(sessionId, {
        ...existingBase,
        text: update.text,
        ...(nextAttachments.length === 0 ? {} : { attachments: nextAttachments }),
        ...(nextSelection === undefined ? {} : { selection: nextSelection }),
      })
      append({
        type: "INPUT_WAITING_UPDATED",
        inputId,
        text: update.text,
        mode: existing.mode,
        ...(nextAttachments.length === 0 ? {} : { attachments: nextAttachments }),
      })
    })
    return { inputId }
  }

  /** Deletes a still-waiting human user input before admission. */
  deleteWaitingInput(sessionId: string, inputId: string): { readonly deleted: true } {
    this.session(sessionId)
    if (this.stopping) throw conflict("the server is stopping")
    if (this.state(sessionId).controlled) throw conflict("the session's history is being changed")
    this.commit(sessionId, (append) => {
      const existing = this.conversation
        .waiting(sessionId)
        .find(
          (candidate): candidate is Extract<WaitingEntry, { kind: "user" }> =>
            candidate.kind === "user" && candidate.inputId === inputId && candidate.sender.kind !== "session",
        )
      if (existing === undefined) throw notFound(`waiting input ${inputId} is no longer pending`)
      this.conversation.removeWaitingByInputId(sessionId, inputId)
      append({ type: "INPUT_WAITING_REMOVED", inputId })
    })
    return { deleted: true }
  }

  /**
   * Starts a waiting human input immediately when idle/frozen, or promotes a
   * queued input to steer when a turn is running.
   */
  sendNowWaitingInput(sessionId: string, inputId: string): { readonly inputId: string; readonly disposition: "started" | "promoted" } {
    this.session(sessionId)
    if (this.stopping) throw conflict("the server is stopping")
    const state = this.state(sessionId)
    if (state.controlled) throw conflict("the session's history is being changed")
    if (this.context.activeWorkflow(sessionId) !== null) throw conflict("the session's context workflow is active")
    if (this.fileState.pendingRestore(sessionId) !== null) throw conflict("a session restore is pending")
    const existing = this.conversation
      .waiting(sessionId)
      .find(
        (candidate): candidate is Extract<WaitingEntry, { kind: "user" }> =>
          candidate.kind === "user" && candidate.inputId === inputId && candidate.sender.kind !== "session",
      )
    if (existing === undefined) throw notFound(`waiting input ${inputId} is no longer pending`)
    if (state.live !== null) {
      if (existing.mode === "steer") throw conflict("the waiting input is already scheduled to steer")
      const survivingInputId = this.commit(sessionId, (append) => {
        const waiting = this.conversation.waiting(sessionId)
        const current = waiting.find(
          (candidate): candidate is Extract<WaitingEntry, { kind: "user" }> =>
            candidate.kind === "user" && candidate.inputId === inputId && candidate.sender.kind !== "session",
        )
        if (current === undefined) throw notFound(`waiting input ${inputId} is no longer pending`)
        const existingSteer = waiting.find(
          (candidate): candidate is Extract<WaitingEntry, { kind: "user" }> =>
            candidate.kind === "user" &&
            candidate.inputId !== inputId &&
            candidate.mode === "steer" &&
            candidate.sender.kind !== "session",
        )
        if (existingSteer !== undefined) {
          const mergedText =
            existingSteer.text.trim() === ""
              ? current.text
              : current.text.trim() === ""
                ? existingSteer.text
                : `${existingSteer.text}\n\n${current.text}`
          const seen = new Set((existingSteer.attachments ?? []).map((attachment) => attachment.attachmentId))
          const mergedAttachments = [
            ...(existingSteer.attachments ?? []),
            ...(current.attachments ?? []).filter((attachment) => !seen.has(attachment.attachmentId)),
          ]
          const mergedSelection = coalesceSelectionPatch(existingSteer.selection, current.selection)
          if (mergedAttachments.length > 0) {
            this.attachments.mergeWaitingReferences(
              sessionId,
              current.inputId,
              existingSteer.inputId,
              mergedAttachments,
              this.now(),
            )
          }
          const { attachments: _prevAttachments, selection: _prevSelection, ...steerBase } = existingSteer
          this.conversation.updateWaiting(sessionId, {
            ...steerBase,
            text: mergedText,
            ...(mergedAttachments.length === 0 ? {} : { attachments: mergedAttachments }),
            ...(mergedSelection === undefined ? {} : { selection: mergedSelection }),
          })
          this.store.repointInputReceipts(sessionId, current.inputId, existingSteer.inputId)
          this.conversation.removeWaitingByInputId(sessionId, current.inputId)
          append({
            type: "INPUT_WAITING_UPDATED",
            inputId: existingSteer.inputId,
            text: mergedText,
            mode: "steer",
            ...(mergedAttachments.length === 0 ? {} : { attachments: mergedAttachments }),
          })
          append({ type: "INPUT_WAITING_REMOVED", inputId: current.inputId })
          return existingSteer.inputId
        }
        this.conversation.updateWaiting(sessionId, { ...current, mode: "steer" })
        append({
          type: "INPUT_WAITING_UPDATED",
          inputId,
          text: current.text,
          mode: "steer",
          ...(current.attachments === undefined || current.attachments.length === 0 ? {} : { attachments: current.attachments }),
        })
        return inputId
      })
      return { inputId: survivingInputId, disposition: "promoted" }
    }
    this.startSpecificWaiting(sessionId, inputId)
    return { inputId, disposition: "started" }
  }

  /** Reorders still-waiting human inputs into the requested order. */
  reorderWaitingInputs(
    sessionId: string,
    inputIds: ReadonlyArray<string>,
  ): { readonly inputIds: ReadonlyArray<string> } {
    this.session(sessionId)
    if (this.stopping) throw conflict("the server is stopping")
    if (this.state(sessionId).controlled) throw conflict("the session's history is being changed")
    const unique = new Set(inputIds)
    if (unique.size !== inputIds.length) throw invalid("waiting input reorder contains duplicate input ids")
    const ordered = this.commit(sessionId, (append) => {
      const existing = this.conversation
        .waiting(sessionId)
        .filter(
          (candidate): candidate is Extract<WaitingEntry, { kind: "user" }> =>
            candidate.kind === "user" && candidate.sender.kind !== "session",
        )
      const byId = new Map(existing.map((entry) => [entry.inputId, entry]))
      for (const id of inputIds) {
        if (!byId.has(id)) throw notFound(`waiting input ${id} is no longer pending`)
      }
      if (inputIds.length < 2) return existing.map((entry) => entry.inputId)
      const nextOrder = this.conversation.reorderWaiting(sessionId, inputIds)
      append({ type: "INPUT_WAITING_REORDERED", inputIds: [...nextOrder] })
      return nextOrder
    })
    return { inputIds: [...ordered] }
  }

  /** The accepted receipt of one submission, or null when no input accepted it. */
  inputReceipt(sessionId: string, submissionId: string) {
    this.session(sessionId)
    const receipt = this.store.inputReceipt(sessionId, submissionId)
    return receipt === null
      ? null
      : {
          submissionId: receipt.submissionId,
          inputId: receipt.inputId,
          disposition: receipt.disposition,
          acceptedAt: receipt.acceptedAt,
        }
  }

  private subscriptionTimerKey(receiverSessionId: string, sourceSessionId: string) {
    return `${receiverSessionId}\0${sourceSessionId}`
  }

  private validateNotificationTimeoutMs(timeoutMs: number): number {
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw invalid("notificationTimeoutMs must be a positive integer")
    }
    if (timeoutMs > 3_600_000) {
      throw invalid(`notificationTimeoutMs ${timeoutMs} ms exceeds the maximum 3600000 ms`)
    }
    return timeoutMs
  }

  private clearSubscriptionTimer(receiverSessionId: string, sourceSessionId: string) {
    const key = this.subscriptionTimerKey(receiverSessionId, sourceSessionId)
    const timer = this.subscriptionTimers.get(key)
    if (timer === undefined) return
    this.toolPolicy.clock.clearTimeout(timer)
    this.subscriptionTimers.delete(key)
  }

  private clearAllSubscriptionTimers() {
    for (const timer of this.subscriptionTimers.values()) this.toolPolicy.clock.clearTimeout(timer)
    this.subscriptionTimers.clear()
  }

  private clearReceiverSubscriptionTimers(receiverSessionId: string) {
    const prefix = `${receiverSessionId}\0`
    for (const [key, timer] of this.subscriptionTimers) {
      if (!key.startsWith(prefix)) continue
      this.toolPolicy.clock.clearTimeout(timer)
      this.subscriptionTimers.delete(key)
    }
  }

  private scheduleSubscriptionTimeout(receiverSessionId: string, sourceSessionId: string, deadlineAt: number) {
    this.clearSubscriptionTimer(receiverSessionId, sourceSessionId)
    if (this.stopping) return
    const key = this.subscriptionTimerKey(receiverSessionId, sourceSessionId)
    const delayMs = Math.max(0, deadlineAt - this.now())
    const timer = this.toolPolicy.clock.setTimeout(() => {
      this.subscriptionTimers.delete(key)
      this.fireSubscriptionTimeout(receiverSessionId, sourceSessionId)
    }, delayMs)
    this.subscriptionTimers.set(key, timer)
  }

  private restoreSubscriptionTimeouts() {
    for (const entry of this.communication.activeNotificationTimeouts()) {
      this.scheduleSubscriptionTimeout(entry.receiverSessionId, entry.sourceSessionId, entry.notificationTimeoutAt)
    }
  }

  private fireSubscriptionTimeout(receiverSessionId: string, sourceSessionId: string) {
    if (this.stopping) return
    if (this.store.getSession(receiverSessionId) === null) return
    let fired = false
    this.commit(receiverSessionId, () => {
      if (!this.communication.clearNotificationTimeout(receiverSessionId, sourceSessionId)) return
      fired = true
      this.conversation.addWaiting(
        receiverSessionId,
        {
          kind: "notification",
          inputId: crypto.randomUUID(),
          component: subscriptionTimeout(sourceSessionId),
          trigger: "notification",
        },
        this.now(),
      )
    })
    if (fired && !this.stopping) this.startNext(receiverSessionId)
  }

  private unbundledIncomingMessages(sourceSessionId: string, afterPosition: number, receiverSessionId: string) {
    const items = this.conversation.itemsFrom(sourceSessionId, afterPosition + 1)
    const entries: Array<{
      readonly sender: MessageSender
      readonly text: string
      readonly attachments: ReadonlyArray<RetainedAttachmentRef>
      readonly position: number
    }> = []
    let maxPosition = afterPosition
    for (const item of items) {
      maxPosition = Math.max(maxPosition, item.position)
      if (item.kind !== "user") continue
      if (item.sender.kind === "session" && item.sender.sessionId === receiverSessionId) continue
      entries.push({
        sender: item.sender,
        text: item.text,
        attachments: item.attachments ?? [],
        position: item.position,
      })
    }
    return { entries, maxPosition }
  }

  /**
   * Records one publication and queues each selected recipient delivery as
   * a developer notification. The caller's surrounding transaction makes
   * the publication, delivery, and waiting input atomic.
   */
  private publishToSubscribers(
    publication: Omit<Publication, "publicationId">,
  ): ReadonlyArray<string> {
    const deliveries = this.communication.publish({ ...publication, publicationId: crypto.randomUUID() })
    for (const delivery of deliveries) {
      this.clearSubscriptionTimer(delivery.receiverSessionId, delivery.publication.sourceSessionId)
      this.communication.clearNotificationTimeout(delivery.receiverSessionId, delivery.publication.sourceSessionId)
      const afterPosition = this.communication.bundledPosition(
        delivery.receiverSessionId,
        delivery.publication.sourceSessionId,
      )
      const { entries: bundled, maxPosition } = this.unbundledIncomingMessages(
        delivery.publication.sourceSessionId,
        afterPosition,
        delivery.receiverSessionId,
      )
      if (maxPosition > afterPosition) {
        this.communication.advanceBundledPosition(
          delivery.receiverSessionId,
          delivery.publication.sourceSessionId,
          maxPosition,
        )
      }
      const allAttachments = [
        ...bundled.flatMap((entry) => entry.attachments),
        ...delivery.publication.attachments,
      ]
      if (allAttachments.length > 0) {
        this.attachments.claimFromSession(
          delivery.publication.author.sessionId,
          delivery.receiverSessionId,
          delivery.inputId,
          allAttachments,
          this.now(),
        )
      }
      const component =
        delivery.publication.category === "abnormal"
          ? abnormalIdle(
              delivery.publication.text.split("\n", 1)[0] as "failed" | "cancelled" | "interrupted",
              delivery.publication.text.split("\n").slice(1).join("\n") || null,
              bundled,
            )
          : sessionMessage(
              delivery.publication.author,
              delivery.publication.category,
              delivery.publication.sourceMessageId ?? delivery.publication.publicationId,
              delivery.publication.text,
              delivery.publication.attachments,
              bundled,
            )
      const reaction: Reaction | undefined =
        delivery.rootId === null
          ? undefined
          : {
              publicationId: delivery.publication.publicationId,
              rootId: delivery.rootId,
              visited: delivery.visited,
              automatic: true,
            }
      this.conversation.addWaiting(
        delivery.receiverSessionId,
        {
          kind: "notification",
          inputId: delivery.inputId,
          component,
          trigger: "notification",
          ...(reaction === undefined ? {} : { reaction }),
        },
        this.now(),
      )
    }
    return deliveries.map((delivery) => delivery.receiverSessionId)
  }

  private wakePublished(receivers: ReadonlyArray<string>) {
    for (const receiver of new Set(receivers)) {
      if (!this.stopping) this.startNext(receiver)
    }
  }

  private publishAssistant(sessionId: string, turn: TurnRecord, entryId: string, text: string, category: "agent_intermediate" | "agent_final") {
    return this.publishToSubscribers({
      sourceSessionId: sessionId,
      sourceMessageId: entryId,
      category,
      author: this.turnAgent(sessionId, turn),
      text,
      attachments: [],
      rootId: null,
      rootVisited: [],
      createdAt: this.now(),
    })
  }

  private publishAbnormal(sessionId: string, turn: TurnRecord, outcome: "failed" | "cancelled" | "interrupted", reason: string | null) {
    const roots = this.communication.reactions(sessionId, turn.runId)
    const effective =
      roots.length === 0
        ? [{ rootId: crypto.randomUUID(), visited: [] as ReadonlyArray<string>, automatic: true }]
        : roots
    const receivers: Array<string> = []
    for (const root of effective) {
      receivers.push(
        ...this.publishToSubscribers({
          sourceSessionId: sessionId,
          sourceMessageId: null,
          category: "abnormal",
          author: this.turnAgent(sessionId, turn),
          text: reason === null ? outcome : `${outcome}\n${reason}`,
          attachments: [],
          rootId: root.rootId,
          rootVisited: root.visited,
          createdAt: this.now(),
        }),
      )
    }
    return receivers
  }

  private senderFromRun(run: ToolRun): AgentSender {
    const modelId = run.modelId ?? null
    const configured = modelId === null ? undefined : this.findModel(modelId)
    const temperature =
      configured === undefined ? (run.temperature ?? null) : effectiveTemperature(configured, run.temperature ?? null)
    const reasoningEffort =
      configured === undefined
        ? (run.reasoningEffort ?? null)
        : effectiveReasoningEffort(configured, run.reasoningEffort ?? null)
    return {
      kind: "session",
      sessionId: run.sessionId,
      title: run.title ?? UNTITLED_TITLE,
      model: { id: modelId, temperature, reasoningEffort },
    }
  }

  message(run: ToolRun, args: {
    sessionId?: string
    text: string
    attachments?: ReadonlyArray<RetainedAttachmentRef>
    selection?: SelectionPatch
    subscribe?: { intermediateMessages?: boolean; notificationTimeoutMs?: number }
  }): Promise<ToolResult> {
    if (args.sessionId === run.sessionId) throw invalid("a session cannot message itself")
    if (this.stopping) throw conflict("the server is stopping")
    let recipient = args.sessionId
    let created = false
    const sender = this.senderFromRun(run)
    if (recipient === undefined) {
      const current: SessionSelection = effectiveSelection(
        run.title ?? UNTITLED_TITLE,
        run.modelId ?? null,
        run.temperature ?? null,
        run.reasoningEffort ?? null,
        run.maxCheckpointWindowSize ?? null,
      )
      const selection = args.selection === undefined ? current : this.nextAdmissionSelection(current, args.selection, {})
      let inputId = ""
      let fresh: string | undefined
      try {
        this.store.db.transaction(() => {
          fresh = this.create({
            title: selection.title,
            model: selection.model.id,
            temperature: selection.model.temperature,
            reasoningEffort: selection.model.reasoningEffort,
            maxCheckpointWindowSize: selection.maxCheckpointWindowSize,
          }).id
          recipient = fresh
          inputId = this.input(fresh, args.text, "steer", sender, {
            ...(args.selection === undefined ? {} : { selection: args.selection }),
            ...(args.attachments === undefined ? {} : { attachments: args.attachments }),
            fromSessionId: run.sessionId,
            actorSessionId: run.sessionId,
            actorRunId: run.runId,
            deferStart: true,
            ...(args.subscribe === undefined
              ? {}
              : {
                  subscribeTo: {
                    intermediateMessages: args.subscribe.intermediateMessages === true,
                    ...(args.subscribe.notificationTimeoutMs === undefined
                      ? {}
                      : { notificationTimeoutMs: args.subscribe.notificationTimeoutMs }),
                  },
                }),
          }).inputId
        })()
      } catch (error) {
        if (fresh !== undefined) {
          this.states.delete(fresh)
          try {
            this.options.files.removeSession(fresh)
          } catch {
            // Startup removes an unrecorded session directory left by a failed cleanup.
          }
        }
        throw error
      }
      const recipientId = fresh
      if (recipientId === undefined) throw new IntegrityFailure("the fresh session was not created")
      this.startNext(recipientId)
      created = true
      return Promise.resolve({
        outcome: "success",
        content: JSON.stringify({ sessionId: recipientId, inputId, created }),
      })
    } else {
      this.session(recipient)
      if (this.communication.filter(recipient, run.sessionId) !== null) {
        throw invalid(
          `session ${recipient} is already subscribed to this session; reply normally in this turn instead of calling session_message`,
        )
      }
    }
    const inputId = this.input(recipient, args.text, "steer", sender, {
      ...(args.selection === undefined ? {} : { selection: args.selection }),
      ...(args.attachments === undefined ? {} : { attachments: args.attachments }),
      fromSessionId: run.sessionId,
      actorSessionId: run.sessionId,
      actorRunId: run.runId,
      ...(args.subscribe === undefined
        ? {}
        : {
            subscribeTo: {
              intermediateMessages: args.subscribe.intermediateMessages === true,
              ...(args.subscribe.notificationTimeoutMs === undefined
                ? {}
                : { notificationTimeoutMs: args.subscribe.notificationTimeoutMs }),
            },
          }),
    }).inputId
    return Promise.resolve({
      outcome: "success",
      content: JSON.stringify({ sessionId: recipient, inputId, created }),
    })
  }

  subscription(run: ToolRun, args: {
    sourceSessionId?: string
    action: "subscribe" | "unsubscribe" | "list"
    intermediateMessages?: boolean
    notificationTimeoutMs?: number
  }): Promise<ToolResult> {
    if (args.action === "list") {
      return Promise.resolve({
        outcome: "success",
        content: JSON.stringify({
          subscribedTo: this.communication.subscriptions(run.sessionId),
          subscribers: this.communication.subscribers(run.sessionId).map((subscriber) => ({
            receiverSessionId: subscriber.sessionId,
            intermediateMessages: subscriber.intermediateMessages,
            notificationTimeoutAt: subscriber.notificationTimeoutAt,
          })),
        }),
      })
    }
    if (args.sourceSessionId === undefined) {
      throw invalid(`sourceSessionId is required for ${args.action}`)
    }
    if (args.sourceSessionId === run.sessionId) throw invalid("a session cannot subscribe to itself")
    this.session(args.sourceSessionId)
    const intermediateMessages = args.action === "subscribe" ? args.intermediateMessages === true : false
    const timeoutMs =
      args.action === "subscribe" && args.notificationTimeoutMs !== undefined
        ? this.validateNotificationTimeoutMs(args.notificationTimeoutMs)
        : null
    let notificationTimeoutAt: number | null = null
    this.commit(run.sessionId, () => {
      const now = this.now()
      if (args.action === "subscribe") {
        notificationTimeoutAt = timeoutMs === null ? null : now + timeoutMs
        this.communication.subscribe(
          run.sessionId,
          args.sourceSessionId!,
          intermediateMessages,
          run.sessionId,
          run.runId,
          now,
          this.conversation.lastItemPosition(args.sourceSessionId!),
          notificationTimeoutAt,
        )
      } else {
        this.communication.unsubscribe(run.sessionId, args.sourceSessionId!, run.sessionId, run.runId, now)
      }
    })
    if (args.action === "subscribe" && notificationTimeoutAt !== null) {
      this.scheduleSubscriptionTimeout(run.sessionId, args.sourceSessionId, notificationTimeoutAt)
    } else {
      this.clearSubscriptionTimer(run.sessionId, args.sourceSessionId)
    }
    const note =
      args.action === "subscribe"
        ? notificationTimeoutAt !== null
          ? "Notifications from this session will be injected asynchronously as they arrive, or a timeout notice will be injected if none arrive before the deadline."
          : "Notifications from this session will be injected asynchronously as they arrive."
        : "Unsubscribed; no further notifications will be injected from this session."
    return Promise.resolve({
      outcome: "success",
      content: JSON.stringify({
        sourceSessionId: args.sourceSessionId,
        subscribed: args.action === "subscribe",
        intermediateMessages,
        notificationTimeoutAt,
        note,
      }),
    })
  }

  listSessions(_run: ToolRun): ToolResult {
    return {
      outcome: "success",
      content: JSON.stringify({
        sessions: this.list(),
        database: databaseGuide(this.sqlite3Path, this.databasePath),
      }),
    }
  }

  /** Sets or clears a session's display title, recording its owner (`user` or `agent`). */
  setTitle(sessionId: string, rawTitle: string | null, source: Exclude<SessionTitleSource, "auto">): SessionSummary {
    const session = this.session(sessionId)
    const normalized = normalizeManualTitle(rawTitle)
    this.titleUpdater.bumpEpoch(sessionId)
    if (normalized === null) {
      if (source === "agent") throw invalid("title must not be empty")
      const fallback = this.titleUpdater.firstUserTitle(sessionId)
      this.commit(sessionId, (append) => {
        this.store.setSessionTitle(sessionId, fallback, "auto", 0)
        append({ type: "SESSION_TITLE_UPDATED", title: fallback, source: "auto" })
      })
      return this.summary(sessionId)
    }
    if (session.title === normalized && session.titleSource === source) {
      return this.summary(sessionId)
    }
    this.commit(sessionId, (append) => {
      this.store.setSessionTitle(sessionId, normalized, source)
      append({ type: "SESSION_TITLE_UPDATED", title: normalized, source })
    })
    return this.summary(sessionId)
  }

  setTitleTool(run: ToolRun, args: { readonly sessionId?: string; readonly title: string }): ToolResult {
    const targetId = args.sessionId ?? run.sessionId
    const updated = this.setTitle(targetId, args.title, "agent")
    return {
      outcome: "success",
      content: JSON.stringify({
        sessionId: targetId,
        title: updated.title ?? args.title,
      }),
    }
  }

  private scheduleTitleUpdate(sessionId: string): void {
    if (this.stopping) return
    this.titleUpdater.schedule(sessionId)
  }

  async forkSession(run: ToolRun): Promise<ToolResult> {
    if (run.modelCallId === undefined || run.invocationId === undefined) {
      throw invalid("the fork call has no durable model-call or invocation identity")
    }
    const source = this.session(run.sessionId)
    const turn = this.store.getTurn(run.sessionId, run.runId)
    if (turn === null) throw notFound(`turn ${run.runId}`)
    if (this.state(run.sessionId).live?.cancelled === true) throw conflict("the source turn is canceled")
    const branchId = this.newSessionId()
    const intent = this.communication.forkIntent({
      sourceSessionId: run.sessionId,
      sourceRunId: run.runId,
      sourceInvocationId: run.invocationId,
      sourceModelCallId: run.modelCallId,
      sourceProviderCallId: run.toolCallId,
      branchSessionId: branchId,
      createdAt: this.now(),
    })
    if (intent.status === "ready") {
      return {
        outcome: "success",
        content: JSON.stringify({
          sourceSessionId: run.sessionId,
          sessionId: intent.branchSessionId,
          continued: true,
        }),
      }
    }
    const prepared = this.prepareForkFiles(run.sessionId, intent.branchSessionId)
    try {
      const branch = this.finalizeFork({
        intentId: intent.id,
        source,
        sourceRunId: run.runId,
        sourceModelCallId: run.modelCallId,
        sourceProviderCallId: run.toolCallId,
        sourceInvocationId: run.invocationId,
        branchId: intent.branchSessionId,
        prepared,
      })
      this.startForkContinuation(branch, turn.runId)
      return {
        outcome: "success",
        content: JSON.stringify({ sourceSessionId: run.sessionId, sessionId: branch.id, continued: true }),
      }
    } catch (error) {
      if (this.communication.forkStatus(intent.id) !== "ready") throw error
      const branch = this.session(intent.branchSessionId)
      this.startForkContinuation(branch, turn.runId)
      return {
        outcome: "success",
        content: JSON.stringify({ sourceSessionId: run.sessionId, sessionId: branch.id, continued: true }),
      }
    }
  }

  private startForkContinuation(branch: SessionRecord, sourceRunId: string) {
    try {
      const copied = this.store.getTurn(branch.id, sourceRunId)
      if (copied === null) throw new IntegrityFailure("the forked turn was not copied")
      this.launchTurn(branch.id, branch, copied)
    } catch (error) {
      try {
        this.commit(branch.id, (append) =>
          append({
            type: "SESSION_ERROR",
            code: "fork_continuation_failed",
            message: `the forked turn could not start: ${error instanceof Error ? error.message : String(error)}`,
          }),
        )
      } catch {
        // Restart recovery interrupts the copied running turn.
      }
    }
  }

  private prepareForkFiles(sourceSessionId: string, branchId: string) {
    const size = this.files.scratchSize(sourceSessionId)
    if (size > SCRATCH_FORK_MAX_BYTES) {
      throw invalid(`the session's scratch holds ${size} bytes, over the fork limit of ${SCRATCH_FORK_MAX_BYTES} bytes`)
    }
    const files = this.currentFiles(sourceSessionId)
    const research = files.research
    const memory = this.fileState.files(files.refs.filter((ref) => ref.area === "memory"))
    const generations = this.fileState.generations(sourceSessionId)
    this.files.removeSession(branchId)
    return this.withSessionFiles(branchId, () => {
      this.files.writeResearch(branchId, research)
      const recorded = this.files.writeGeneration(branchId, 1, memory)
      this.files.pointMemory(branchId, 1)
      const { skipped } = this.files.copyScratch(sourceSessionId, branchId)
      this.contentReferences.copyFiles(sourceSessionId, branchId)
      return { recorded, generations, skipped }
    })
  }

  private finalizeFork(input: {
    readonly intentId: string
    readonly source: SessionRecord
    readonly sourceRunId: string
    readonly sourceModelCallId: string
    readonly sourceProviderCallId: string
    readonly sourceInvocationId: string
    readonly branchId: string
    readonly prepared: ReturnType<SessionHub["prepareForkFiles"]>
  }): SessionRecord {
    let branch: SessionRecord | null = null
    const emittedEvents: Array<readonly [string, SessionEvent]> = []
    const append = (sessionId: string, body: SessionEventBody, at: number) => {
      const event = this.store.appendEvent(sessionId, body, at)
      emittedEvents.push([sessionId, event] as const)
      return event
    }
    this.store.db.transaction(() => {
      const eligible = this.store.db
        .query<{ name: string }, [string, string, string, string]>(
          `SELECT name FROM agent_tools
            WHERE session_id = ? AND entry_id = ? AND model_call_id = ? AND provider_call_id = ?
              AND settled_at IS NULL`,
        )
        .get(input.source.id, input.sourceInvocationId, input.sourceModelCallId, input.sourceProviderCallId)
      if (eligible === null || this.store.getTurn(input.source.id, input.sourceRunId) === null) {
        throw conflict("the source fork invocation is no longer retained and eligible")
      }
      if (this.state(input.source.id).live?.cancelled === true) {
        throw conflict("the source turn is canceled")
      }
      const createdAt = this.now()
      branch = this.store.fork(input.source, { id: input.branchId, createdAt }, input.sourceRunId)
      this.contentReferences.cleanup(input.branchId)
      this.fileState.recordGeneration(input.branchId, 1, input.prepared.recorded, createdAt)
      this.fileState.setGenerations(input.branchId, {
        scratch: input.prepared.generations.scratch,
        memoryRestore: input.prepared.generations.memoryRestore,
        forkSkipped: input.prepared.skipped,
      })
      const window = this.conversation.currentWindow(input.branchId)!
      const owner = {
        runId: input.sourceRunId,
        model: branch.model,
        temperature: branch.temperature,
        reasoningEffort: branch.reasoningEffort,
        title: input.source.titleKey,
      }
      const component = forkComponent(input.source.id, input.branchId, input.prepared.skipped)
      this.conversation.appendItem(input.branchId, window.position, owner, { kind: "component", component })
      append(
        input.branchId,
        { type: "DEVELOPER_MESSAGE", runId: input.sourceRunId, components: [wire(component)] },
        createdAt,
      )
      const content = JSON.stringify({
        sourceSessionId: input.source.id,
        sessionId: input.branchId,
        continued: true,
      })
      this.conversation.appendToolResult(
        input.branchId,
        window.position,
        owner,
        { callId: input.sourceProviderCallId, name: "session_fork", content, outcome: "success" },
        input.sourceModelCallId,
        input.sourceInvocationId,
      )
      append(
        input.branchId,
        {
          type: "TOOL_CALL_RESULT",
          modelCallId: input.sourceModelCallId,
          messageId: crypto.randomUUID(),
          toolCallId: input.sourceProviderCallId,
          role: "tool",
          content,
          outcome: "success",
          invocationId: input.sourceInvocationId,
        },
        createdAt,
      )
      const sourceWindow = this.conversation.currentWindow(input.source.id)!
      this.conversation.appendToolResult(
        input.source.id,
        sourceWindow.position,
        {
          runId: input.sourceRunId,
          model: input.source.model,
          temperature: input.source.temperature,
          reasoningEffort: input.source.reasoningEffort,
          title: input.source.titleKey,
        },
        { callId: input.sourceProviderCallId, name: "session_fork", content, outcome: "success" },
        input.sourceModelCallId,
        input.sourceInvocationId,
      )
      append(
        input.source.id,
        {
          type: "TOOL_CALL_RESULT",
          modelCallId: input.sourceModelCallId,
          messageId: crypto.randomUUID(),
          toolCallId: input.sourceProviderCallId,
          role: "tool",
          content,
          outcome: "success",
          invocationId: input.sourceInvocationId,
        },
        createdAt,
      )
      this.communication.forkReady(input.intentId)
    })()
    for (const [sessionId, event] of emittedEvents) {
      for (const listener of this.state(sessionId).listeners) listener(event)
    }
    return branch!
  }

  /** Stops the observed turn, or reports that another turn is current. */
  cancel(sessionId: string, expectedTurnId?: string) {
    this.session(sessionId)
    const live = this.state(sessionId).live
    if (live === null) return { outcome: "no_longer_current" as const, currentTurnId: null }
    if (expectedTurnId !== undefined && live.turn.runId !== expectedTurnId) {
      return { outcome: "no_longer_current" as const, currentTurnId: live.turn.runId }
    }
    live.cancelled = true
    Effect.runFork(Fiber.interrupt(live.fiber))
    return { outcome: "cancelled" as const, currentTurnId: live.turn.runId }
  }

  /** Why an idle session's latest turn is eligible for retry, or null when healthy/empty. */
  private retryReasonOf(sessionId: string): "failed" | "cancelled" | "interrupted" | null {
    const lastTurn = this.store.turns(sessionId).at(-1)
    if (lastTurn === undefined) return null
    return lastTurn.status === "failed" || lastTurn.status === "cancelled" || lastTurn.status === "interrupted"
      ? lastTurn.status
      : null
  }

  /** Whether automatic waiting-input draining is paused after an abnormal turn stop. */
  private isPendingFrozen(sessionId: string): boolean {
    return this.retryReasonOf(sessionId) !== null
  }

  /** Retries an idle session whose last turn ended abnormally, applying an optional selection patch without injecting continuation content. */
  retry(sessionId: string, selection?: SelectionPatch) {
    this.session(sessionId)
    if (this.stopping) throw conflict("the server is stopping")
    if (this.state(sessionId).controlled) throw conflict("the session's history is being changed")
    if (this.state(sessionId).live !== null) throw conflict("the session is already running")
    if (this.context.activeWorkflow(sessionId) !== null) throw conflict("the session's context workflow is active")
    if (this.fileState.pendingRestore(sessionId) !== null) throw conflict("a session restore is pending")
    if (this.retryReasonOf(sessionId) === null) throw conflict("the session has no failed, cancelled, or interrupted turn to retry")
    this.startRetryTurn(sessionId, selection)
  }

  /** Starts one specific waiting human input immediately, leaving other frozen waiting inputs untouched. */
  private startSpecificWaiting(sessionId: string, inputId: string) {
    const state = this.state(sessionId)
    if (this.starting || this.stopping || state.controlled || state.live !== null) return
    if (!this.restoreIfPending(sessionId)) return
    try {
      this.checkScratch(sessionId)
      this.checkMemory(sessionId)
      const waiting = this.conversation.waiting(sessionId)
      const target = waiting.find((entry) => entry.kind === "user" && entry.inputId === inputId)
      if (target === undefined) return
      const taken = waiting.filter((entry) => entry === target || isForkAttach(entry))
      this.startTurn(sessionId, taken, this.currentFiles(sessionId))
    } catch (error) {
      const message = `the turn could not start, and its input stays waiting: ${error instanceof Error ? error.message : String(error)}`
      try {
        this.commit(sessionId, (append) => append({ type: "SESSION_ERROR", code: "turn_start_failed", message }))
      } catch {
        // The input stays waiting either way; the next input or server start tries again.
      }
    }
  }

  /** Starts a retry turn directly from the current window tail without consuming waiting inputs or injecting continuation content. */
  private startRetryTurn(sessionId: string, selection?: SelectionPatch) {
    const admission = startSpan("ashe_agent.turn_admission", { "ashe_agent.turn.cause": "retry" })
    let started = false
    try {
      otelContext.with(withSpan(admission), () => {
        this.checkScratch(sessionId)
        this.checkMemory(sessionId)
        const snapshot = this.currentFiles(sessionId)
        const runId = crypto.randomUUID()
        const current = this.session(sessionId)
        const before = effectiveSelection(
          current.titleKey,
          current.model,
          current.temperature,
          current.reasoningEffort,
          current.maxCheckpointWindowSize,
        )
        const nextSelection =
          selection === undefined ? before : this.nextAdmissionSelection(before, selection, this.store.titleSettings(sessionId))
        const configured = this.configuredTitle(nextSelection.title, sessionId)
        const effective: SessionRecord = {
          ...current,
          titleKey: nextSelection.title,
          model: nextSelection.model.id,
          temperature: nextSelection.model.temperature,
          reasoningEffort: nextSelection.model.reasoningEffort,
          maxCheckpointWindowSize: nextSelection.maxCheckpointWindowSize,
          permission: configured?.permission ?? null,
        }
        const { delivered, membership, errors } = this.assembleDelivery(sessionId, [], effective)
        const published: Array<string> = []
        const { session, turn } = this.commit(sessionId, (append) => {
          if (!sameSelection(before, nextSelection)) {
            this.store.setSettings(sessionId, nextSelection, effective.permission)
          }
          const admitted = this.session(sessionId)
          this.persistTitleSnapshot(sessionId, this.resolveLiveTitle(admitted.titleKey), this.now())
          const turn = this.store.insertTurn(
            sessionId,
            {
              runId,
              cause: "retry",
              membership,
              userMessageIds: [],
              selectionRevision: admitted.selectionRevision,
              firstSeq: admitted.nextSeq,
              contextWorkflowId: null,
              contextStartItem: null,
            },
            this.now(),
          )
          this.fileState.putFiles(snapshot.research)
          this.fileState.recordSnapshot(sessionId, turn.runId, snapshot.refs)
          this.deliverInto(sessionId, turn, delivered, errors, [], append, published)
          append({
            type: "RUN_STARTED",
            threadId: sessionId,
            runId: turn.runId,
            selection: effectiveSelection(
              turn.title,
              turn.model,
              turn.temperature,
              turn.reasoningEffort,
              turn.maxCheckpointWindowSize,
            ),
            selectionRevision: turn.selectionRevision,
            cause: "retry",
            userMessageIds: [],
            membership,
          })
          this.context.turnStarted(turn)
          return {
            session: { ...effective, selectionRevision: admitted.selectionRevision, nextSeq: admitted.nextSeq },
            turn,
          }
        })
        this.wakePublished(published)
        const readiness = this.selectionFailure(sessionId, turn)
        if (readiness !== undefined) {
          this.failBeforeRun(sessionId, turn.runId, readiness.message, readiness.code)
          return
        }
        try {
          this.context.afterItems(sessionId, turn)
        } catch (error) {
          const message = `the turn could not start its context work: ${error instanceof Error ? error.message : String(error)}`
          this.failBeforeRun(sessionId, turn.runId, message, "turn_start_failed")
          return
        }
        this.launchTurn(sessionId, session, turn)
      })
      started = true
    } finally {
      endSpan(admission, {}, started ? undefined : "turn_failed")
    }
  }


  /**
   * Starts a turn on an idle session with one finite batch from the eligible
   * lane: steering and independently triggering notifications, in arrival
   * order, otherwise queued input. A continuation joins that batch, or is
   * admitted alone. Fork reconciliation is attach-only. Automatic draining
   * pauses while the last turn ended abnormally unless overridden by rewind.
   * A pending restore is completed first, and a session whose restore fails
   * starts no turn. The turn start checks scratch and memory, which may queue
   * notifications, and snapshots the research and memory files. When the turn
   * cannot start, its input stays waiting for the next start, and a session
   * error event says why.
   */
  private startNext(sessionId: string, options: { readonly ignoreFrozen?: boolean } = {}) {
    const state = this.state(sessionId)
    if (this.starting || this.stopping || state.controlled || state.live !== null) return
    if (this.conversation.waiting(sessionId).length === 0) return
    if (!this.restoreIfPending(sessionId)) return
    const workflow = this.context.activeWorkflow(sessionId)
    if (workflow === null && options.ignoreFrozen !== true && this.isPendingFrozen(sessionId)) return
    try {
      this.checkScratch(sessionId)
      this.checkMemory(sessionId)
      const waiting = this.conversation.waiting(sessionId)
      if (workflow !== null) {
        const own = waiting.filter(
          (entry) => entry.kind === "notification" && entry.trigger === "context" && entry.workflowId === workflow.id,
        )
        if (own.length === 0) return
        const memory = waiting.filter(
          (entry) => entry.kind === "notification" && entry.component.name === "memory_restored",
        )
        const selected = new Set([...own, ...memory])
        this.startTurn(sessionId, waiting.filter((entry) => selected.has(entry)), this.currentFiles(sessionId))
        return
      }
      const continuation = waiting.find(isContinuation)
      const steering = waiting.filter(isIndependent)
      const queued = waiting.filter((entry) => entry.kind === "user" && entry.mode === "queue")
      const selected = steering.length > 0 ? steering : queued.slice(0, 1)
      const context = waiting.filter(isContextInput)
      const base = selected.length > 0 ? selected : context
      if (base.length === 0 && continuation === undefined) return
      const trigger = base.length > 0 ? new Set(base) : new Set([continuation!])
      const taken = [
        ...(continuation === undefined ? [] : [continuation]),
        ...waiting.filter((entry) => trigger.has(entry) || isForkAttach(entry)),
      ]
      this.startTurn(sessionId, taken, this.currentFiles(sessionId))
    } catch (error) {
      const message = `the turn could not start, and its input stays waiting: ${error instanceof Error ? error.message : String(error)}`
      try {
        this.commit(sessionId, (append) => append({ type: "SESSION_ERROR", code: "turn_start_failed", message }))
      } catch {
        // The input stays waiting either way; the next input or server start tries again.
      }
    }
  }

  /** Whether the ordinary next-turn selector has input it can admit now, without starting it. */
  private hasEligiblePending(sessionId: string): boolean {
    const waiting = this.conversation.waiting(sessionId)
    if (waiting.length === 0) return false
    const workflow = this.context.activeWorkflow(sessionId)
    if (workflow !== null) {
      return waiting.some(
        (entry) =>
          (entry.kind === "notification" && entry.trigger === "context" && entry.workflowId === workflow.id) ||
          (entry.kind === "notification" && entry.component.name === "memory_restored"),
      )
    }
    if (this.isPendingFrozen(sessionId)) return false
    return waiting.some(
      (entry) =>
        isContinuation(entry) ||
        isIndependent(entry) ||
        (entry.kind === "user" && entry.mode === "queue") ||
        isContextInput(entry),
    )
  }

  /**
   * The state components a delivery carries, one per source whose current
   * state differs from what the session's current checkpoint window knows,
   * and the errors of sources that cannot be read or are over allowance.
   */
  private reconcile(session: SessionRecord, known: SourceStates) {
    return traced("ashe_agent.reconciliation", {}, this.traceOf(session.id), "internal", (notes) => {
      const reconciled = this.reconcileSources(session, known)
      if (reconciled.errors.some((error) => error.code === "user_instructions_unreadable")) notes.fail("user_instructions_unreadable")
      return reconciled
    })
  }

  private reconcileSources(session: SessionRecord, known: SourceStates) {
    const components: Array<Component> = []
    const errors: Array<{ readonly code: string; readonly message: string }> = []
    const resolved = this.resolveSessionTitle(session.id, session.titleKey)
    const titleLabel =
      session.titleKey === UNTITLED_TITLE ? null : (resolved?.displayTitle ?? displayTitle(session.titleKey))
    const titleRecord: SessionTitle = resolved ?? {
      key: session.titleKey === UNTITLED_TITLE ? null : session.titleKey,
      preferredSettings: null,
      permission: session.permission,
    }
    const knownInstructions = known.userInstructions ?? { kind: "none" as const }
    try {
      const read = this.readInstructions(
        titleRecord,
        knownInstructions.kind === "none" ? undefined : { path: knownInstructions.path, metadata: knownInstructions.metadata },
      )
      if (read !== "unchanged") {
        const knownText = knownInstructions.kind === "none" ? null : this.conversation.content(knownInstructions.sha256)
        const change = instructionsChange(knownInstructions, knownText, read, titleLabel)
        if (change !== null) {
          if (read !== null) this.conversation.putContent(read.sha256, read.text)
          components.push(change)
        }
      }
    } catch (error) {
      if (!(error instanceof InstructionsUnreadable)) throw error
      errors.push({ code: "user_instructions_unreadable", message: `${error.message}; the known user instructions stay` })
    }
    const catalogs = catalogChanges(
      { skills: known.skillCatalog?.text ?? null, codeMode: known.codeModeCatalog?.text ?? null },
      this.options.setup.catalogs(this.rules(session)),
    )
    components.push(...catalogs.components)
    for (const issue of catalogs.issues) {
      errors.push({ code: "catalog_over_allowance", message: `${allowanceMessage(issue)}; the known catalog stays` })
    }
    const dates = this.dates()
    if (known.dates === undefined || !sameDates(known.dates, dates)) components.push(datesChanged(dates))
    const subscribers = this.communication.subscribers(session.id)
    if (!sameSubscribers(known.subscribers ?? [], subscribers)) components.push(subscribersChanged(subscribers))
    if (known.identity?.sessionId !== session.id) {
      components.push(forkComponent(known.identity?.sessionId ?? session.id, session.id, this.fileState.generations(session.id).forkSkipped))
    }
    return { components, errors }
  }

  /**
   * Assembles the admitted batch before the admission transaction: the
   * waiting entries in arrival order, with the state components
   * reconciliation yields before the first user message. A fork component
   * stays immediately before the fork-caused notifications it explains.
   */
  private assembleDelivery(sessionId: string, taken: ReadonlyArray<WaitingEntry>, session = this.session(sessionId)) {
    const window = this.conversation.currentWindow(sessionId)!
    const { components: state, errors } = this.reconcile(session, this.conversation.knownStates(sessionId, window.position))
    type Delivered =
      | { readonly kind: "component"; readonly inputId: string; readonly component: Component }
      | { readonly kind: "user"; readonly inputId: string; readonly entry: Extract<WaitingEntry, { kind: "user" }> }
    const delivered: Array<Delivered> = taken.map((entry) =>
      entry.kind === "user"
        ? { kind: "user", inputId: entry.inputId, entry }
        : { kind: "component", inputId: entry.inputId, component: entry.component },
    )
    const firstFork = taken.find(isForkAttach)
    const fork = firstFork === undefined ? [] : state.filter((component) => component.name === "fork")
    const rest = state.filter((component) => !fork.includes(component))
    const firstUser = delivered.findIndex((entry) => entry.kind === "user")
    delivered.splice(
      firstUser === -1 ? delivered.length : firstUser,
      0,
      ...rest.map((component) => ({ kind: "component" as const, inputId: crypto.randomUUID(), component })),
    )
    if (fork.length > 0) {
      const at = delivered.findIndex((entry) => entry.inputId === firstFork!.inputId)
      delivered.splice(at < 0 ? delivered.length : at, 0, {
        kind: "component",
        inputId: crypto.randomUUID(),
        component: fork[0]!,
      })
    }
    const membership: Array<TurnInput> = [
      { kind: "system", inputId: `system:${window.position}` },
      ...delivered.map((entry) => ({ kind: entry.kind === "component" ? ("developer" as const) : ("user" as const), inputId: entry.inputId })),
    ]
    return { delivered, membership, errors }
  }

  /**
   * Records an assembled batch in the turn's current checkpoint window.
   * Adjoining components form one developer message with its event; each
   * user message gets its `INPUT_RECEIVED`. The taken entries stop waiting.
   */
  private deliverInto(
    sessionId: string,
    turn: TurnRecord,
    delivered: ReturnType<SessionHub["assembleDelivery"]>["delivered"],
    errors: ReturnType<SessionHub["assembleDelivery"]>["errors"],
    taken: ReadonlyArray<WaitingEntry>,
    append: Append,
    published: Array<string>,
  ) {
    const window = this.conversation.currentWindow(sessionId)!
    for (const error of errors) append({ type: "SESSION_ERROR", code: error.code, message: error.message, runId: turn.runId })
    const author = this.turnAgent(sessionId, turn)
    const owner = {
      runId: turn.runId,
      title: author.title,
      model: author.model.id,
      temperature: author.model.temperature,
      reasoningEffort: author.model.reasoningEffort,
    }
    let message: Array<Component> = []
    const closeMessage = () => {
      if (message.length > 0) append({ type: "DEVELOPER_MESSAGE", runId: turn.runId, components: message.map(wire) })
      message = []
    }
    for (const entry of delivered) {
      if (entry.kind === "component") {
        this.conversation.appendItem(sessionId, window.position, owner, entry)
        message.push(entry.component)
        continue
      }
      closeMessage()
      const item = this.conversation.appendItem(sessionId, window.position, owner, {
        kind: "user",
        inputId: entry.entry.inputId,
        ...(entry.entry.submissionId === undefined ? {} : { submissionId: entry.entry.submissionId }),
        text: entry.entry.text,
        sender: entry.entry.sender,
        ...(entry.entry.attachments === undefined ? {} : { attachments: entry.entry.attachments }),
      })
      this.context.userMessage(sessionId, item.position, turn.runId)
      append({
        type: "INPUT_RECEIVED",
        inputId: entry.entry.inputId,
        ...(entry.entry.submissionId === undefined ? {} : { submissionId: entry.entry.submissionId }),
        text: entry.entry.text,
        mode: entry.entry.mode,
        sender: entry.entry.sender,
      })
      const currentSession = this.store.getSession(sessionId)
      if (currentSession !== null && currentSession.title === null && currentSession.titleSource === "auto") {
        const baseTitle = deriveBaseSessionTitle(entry.entry.text)
        if (baseTitle !== null) {
          this.store.setSessionTitle(sessionId, baseTitle, "auto", 0)
          append({ type: "SESSION_TITLE_UPDATED", title: baseTitle, source: "auto" })
        }
      }
    }
    closeMessage()
    for (const entry of taken) {
      if (entry.kind === "notification") {
        if (entry.reaction !== undefined) this.communication.recordReaction(sessionId, turn.runId, entry.reaction)
        this.communication.admitted(sessionId, entry.inputId, this.now())
      }
      this.conversation.removeWaiting(sessionId, entry.position)
    }
  }

  /**
   * Starts a turn with the `taken` waiting entries as its input, delivered
   * in the transaction that records the turn and its start event.
   */
  private startTurn(
    sessionId: string,
    taken: ReadonlyArray<WaitingEntry>,
    snapshot: { readonly research: ReadonlyArray<StoredFile>; readonly refs: ReadonlyArray<FileRef> },
  ) {
    const cause = takeCause(taken)
    const admission = startSpan("ashe_agent.turn_admission", { "ashe_agent.turn.cause": cause })
    let started = false
    try {
      const result = otelContext.with(withSpan(admission), () => this.startTurnBody(sessionId, taken, snapshot))
      started = true
      return result
    } finally {
      endSpan(admission, {}, started ? undefined : "turn_failed")
    }
  }

  private startTurnBody(
    sessionId: string,
    taken: ReadonlyArray<WaitingEntry>,
    snapshot: { readonly research: ReadonlyArray<StoredFile>; readonly refs: ReadonlyArray<FileRef> },
  ) {
    const state = this.state(sessionId)
    const runId = crypto.randomUUID()
    const current = this.session(sessionId)
    const admission = this.admissionSelection(current, taken)
    const { delivered, membership, errors } = this.assembleDelivery(sessionId, taken, admission.effective)
    const contextInput = taken.find(isContextInput)
    const association = contextInput?.kind === "notification" ? this.context.association(contextInput.workflowId) : null
    const published: Array<string> = []
    const { session, turn } = this.commit(sessionId, (append) => {
      const revisions = new Map<string, string>()
      for (const step of admission.steps) {
        if (sameSelection(step.before, step.selection)) continue
        const stepTitle = this.configuredTitle(step.selection.title, sessionId)
        revisions.set(step.inputId, this.store.setSettings(sessionId, step.selection, stepTitle?.permission ?? null))
      }
      const admitted = this.session(sessionId)
      this.persistTitleSnapshot(sessionId, this.resolveLiveTitle(admitted.titleKey), this.now())
      const userMessageIds = taken.flatMap((entry) => (entry.kind === "user" ? [entry.inputId] : []))
      const cause = takeCause(taken)
      const turn = this.store.insertTurn(
        sessionId,
        {
          runId,
          cause,
          membership,
          userMessageIds,
          selectionRevision: admitted.selectionRevision,
          firstSeq: admitted.nextSeq,
          contextWorkflowId: association?.workflowId ?? null,
          contextStartItem: association?.startItem ?? null,
        },
        this.now(),
      )
      this.fileState.putFiles(snapshot.research)
      this.fileState.recordSnapshot(sessionId, turn.runId, snapshot.refs)
      this.deliverInto(sessionId, turn, delivered, errors, taken, append, published)
      for (const [inputId, revision] of revisions) this.store.setInputSettingsRevision(sessionId, turn.runId, inputId, revision)
      append({
        type: "RUN_STARTED",
        threadId: sessionId,
        runId: turn.runId,
        selection: effectiveSelection(
          turn.title,
          turn.model,
          turn.temperature,
          turn.reasoningEffort,
          turn.maxCheckpointWindowSize,
        ),
        selectionRevision: turn.selectionRevision,
        cause,
        userMessageIds,
        membership,
      })
      this.context.turnStarted(turn)
      return {
        session: { ...admission.effective, selectionRevision: admitted.selectionRevision, nextSeq: admitted.nextSeq },
        turn,
      }
    })
    this.wakePublished(published)
    const readiness = this.selectionFailure(sessionId, turn)
    if (readiness !== undefined) {
      this.failBeforeRun(sessionId, turn.runId, readiness.message, readiness.code)
      return
    }
    try {
      this.context.afterItems(sessionId, turn)
    } catch (error) {
      const message = `the turn could not start its context work: ${error instanceof Error ? error.message : String(error)}`
      this.failBeforeRun(sessionId, turn.runId, message, "turn_start_failed")
      return
    }
    this.launchTurn(sessionId, session, turn)
  }

  /** Starts the live runner for an admitted or copied AgentTurn. */
  private launchTurn(sessionId: string, session: SessionRecord, turn: TurnRecord) {
    const state = this.state(sessionId)
    const model = this.options.models.find((candidate) => candidate.id === turn.model)
    const span = startLinkedRootSpan("ashe_agent.turn", {
      ...(turn.model === null ? {} : { "ashe_agent.model": turn.model }),
      "ashe_agent.turn.cause": turn.cause,
    })
    const turnTrace = withSpan(span, ROOT_CONTEXT)
    const live: Live = { fiber: null as unknown as Fiber.Fiber<TurnOutcome>, turn, cancelled: false, span, startedAt: performance.now() }
    const author = this.turnAgent(sessionId, turn)
    const owner = {
      runId: turn.runId,
      title: author.title,
      model: author.model.id,
      temperature: author.model.temperature,
      reasoningEffort: author.model.reasoningEffort,
    }
    const rules = () => this.rulesForTurn(session, turn.title)
    const context: TurnContext = {
      session,
      turn,
      emit: (body) => this.emit(sessionId, body),
      window: () => {
        const window = this.conversation.currentWindow(sessionId)!
        return {
          position: window.position,
          harness: window.harnessInstructions,
          systemEntryId: window.systemEntryId,
          thoughtEntryIds: this.conversation.windowThoughtEntries(sessionId, window.position),
          items: this.conversation.items(sessionId, window.position),
        }
      },
      tools: () => {
        const tools = this.offeredTools(rules(), sessionId, turn.title)
        return this.context.isContextManagement(turn.runId)
          ? tools.filter((tool) => CONTEXT_MANAGEMENT_TOOLS.includes(tool.spec.name))
          : tools
      },
      beginModelCall: (call) => {
        this.commit(sessionId, () => this.conversation.beginModelCall(sessionId, turn.runId, call, this.now()))
      },
      storeContent: (sha256, data, format) => this.conversation.putContent(sha256, data, format),
      discardModelCall: (modelCallId, outcome) => {
        this.commit(sessionId, () => this.conversation.endModelCall(sessionId, modelCallId, outcome, this.now()))
      },
      commitAssistant: (message, events, modelCallId) => {
        const published: Array<string> = []
        const text = typeof message.content === "string"
          ? message.content
          : message.content.flatMap((part) => (typeof part === "object" && part.type === "text" ? [part.text] : [])).join("")
        const activeRules = rules()
        const embeddedSnapshots = text.includes("![")
          ? snapshotMarkdownImagesSync(text, {
              sessionDir: session.sessionDir,
              home: this.options.home ?? "/",
              maxImageBytes: this.attachments.limits.maxImageBytes,
              isDenied: (resolvedPath) =>
                decide(activeRules, { permission: "read", subjects: [resolvedPath] }).action === "deny",
            })
          : []
        const embeddedImages: Array<EmbeddedAgentImage> = embeddedSnapshots.map((snapshot) => ({
          source: snapshot.source,
          name: snapshot.name,
          content: snapshot.content,
        }))
        if (text.includes("![") && embeddedImages.length < 20) {
          const seenContentSources = new Set<string>(embeddedImages.map((img) => img.source))
          for (const ref of parseMarkdownContentImages(text)) {
            if (embeddedImages.length >= 20) break
            if (seenContentSources.has(ref.source)) continue
            seenContentSources.add(ref.source)
            const stored = this.store.clientPrimitives.storedContent(sessionId, ref.storedContentId)
            if (stored === null) continue
            embeddedImages.push({
              source: ref.source,
              name: stored.name,
              referenceId: stored.storedContentId,
              ...(stored.metadata === null ? {} : { metadata: stored.metadata }),
              content: {
                representationId: `stored-content:${stored.storedContentId}`,
                contentId: stored.contentSha256,
                mediaType: stored.mediaType,
                digest: stored.contentSha256,
                transformation: "stored-content",
              },
            })
          }
        }
        const result = this.commit(sessionId, (append) => {
          const window = this.conversation.currentWindow(sessionId)!
          this.conversation.commitModelCall(sessionId, modelCallId, message, this.now())
          for (const snapshot of embeddedSnapshots) {
            this.conversation.putContent(snapshot.content.contentId, snapshot.bytes, snapshot.content.mediaType)
          }
          const assistant = this.conversation.appendAssistant(
            sessionId,
            window.position,
            owner,
            message,
            modelCallId,
            embeddedImages,
          )
          const occurrences = new Map<string, Array<string>>()
          for (const [index, call] of (message.tool_calls ?? []).entries()) {
            const ids = occurrences.get(call.id!) ?? []
            if (assistant.toolInvocationIds[index] !== undefined) ids.push(assistant.toolInvocationIds[index]!)
            occurrences.set(call.id!, ids)
          }
          for (const body of events) {
            if (body.type === "TOOL_CALL_START" || body.type === "TOOL_CALL_END") {
              const invocationId = occurrences.get(body.toolCallId)?.shift()
              append(invocationId === undefined ? body : { ...body, invocationId })
            } else {
              append(body)
            }
          }
          if ((message.tool_calls?.length ?? 0) > 0 && text !== "" && !this.context.isContextManagement(turn.runId)) {
            published.push(...this.publishAssistant(sessionId, turn, assistant.item.entryId, text, "agent_intermediate"))
          }
          return { entryId: assistant.item.entryId, invocationIds: assistant.toolInvocationIds }
        })
        this.wakePublished(published)
        return result
      },
      toolStarted: (invocationId) => {
        this.commit(sessionId, () => this.conversation.markToolStarted(sessionId, invocationId, this.now()))
      },
      projectAttachment: (item, capabilities, current, projectionSignal, imagePolicy) =>
        otelContext.with(turnTrace, () => this.attachmentMedia.project(item, capabilities, current, projectionSignal, imagePolicy)),
      projectToolImage: (source, capabilities, projectionSignal, imagePolicy) =>
        otelContext.with(turnTrace, () => this.attachmentMedia.projectImage(source, capabilities, projectionSignal, imagePolicy)),
      projectToolPdf: (source, capabilities, projectionSignal) =>
        otelContext.with(turnTrace, () => this.attachmentMedia.projectPdf(source, capabilities, projectionSignal)),
      retainedAttachmentInfo: (attachmentId) => {
        const row = this.store.db.query<{ name: string; mediaType: string; format: string }, [string, string]>(
          `SELECT u.name, a.mime_type AS mediaType, a.format AS format
            FROM attachment_references r
            JOIN attachments a ON a.id = r.attachment_id
            JOIN uploads u ON u.attachment_id = a.id
            WHERE r.session_id = ? AND a.id = ?
            ORDER BY u.created_at LIMIT 1`,
        ).get(sessionId, attachmentId)
        return row === null ? null : { name: row.name, mediaType: row.mediaType, format: row.format }
      },
      readRetainedAttachment: (attachmentId) => {
        const info = this.store.db.query<{ name: string; mediaType: string; format: string }, [string, string]>(
          `SELECT u.name, a.mime_type AS mediaType, a.format AS format
            FROM attachment_references r
            JOIN attachments a ON a.id = r.attachment_id
            JOIN uploads u ON u.attachment_id = a.id
            WHERE r.session_id = ? AND a.id = ?
            ORDER BY u.created_at LIMIT 1`,
        ).get(sessionId, attachmentId)
        if (info === null) return null
        const prefix = this.store.db.query<{ prefix: Uint8Array }, [string]>(
          `SELECT substr(c.data, 1, 1024) AS prefix
            FROM attachments a JOIN contents c ON c.sha256 = a.content_sha256 WHERE a.id = ?`,
        ).get(attachmentId)?.prefix ?? new Uint8Array()
        return {
          name: info.name,
          mediaType: info.mediaType,
          format: info.format,
          prefix: new Uint8Array(prefix),
          load: () => this.attachmentMedia.original(attachmentId).bytes,
        }
      },
      afterCommit: () => this.context.afterItems(sessionId, turn),
      publishAssistant: (entryId, text, category) => {
        let published: ReadonlyArray<string> = []
        this.commit(sessionId, () => {
          published = this.publishAssistant(sessionId, turn, entryId, text, category)
        })
        this.wakePublished(published)
      },
      commitResult: (result, event, modelCallId, invocationId, retention) => {
        try {
          this.commit(sessionId, (append) => {
            const window = this.conversation.currentWindow(sessionId)!
            const item = this.conversation.appendToolResult(sessionId, window.position, owner, result, modelCallId, invocationId)
            let observed = event
            if (retention !== undefined) {
              try {
                const contentId = new Bun.CryptoHasher("sha256").update(retention.text).digest("hex")
                this.conversation.putContent(contentId, retention.text)
                this.contentReferences.attach(sessionId, item.entryId, retention, contentId, this.now())
              } catch {
                const fallback = result.retentionFallback ?? `${toolContentText(result.content)}
[Full captured output was not retained because the content store failed; the tool outcome remains ${result.outcome}.]`
                const bounded = { ...result, content: fallback }
                this.conversation.replaceToolResultContent(sessionId, item.entryId, bounded)
                if (observed.type === "TOOL_CALL_RESULT") {
                  observed = {
                    ...observed,
                    content: toolContentText(fallback),
                  }
                }
              }
            }
            append(observed)
          })
        } catch (error) {
          this.contentReferences.cleanup(sessionId)
          throw error
        }
        this.context.afterItems(sessionId, turn)
      },
      deliver: () => {
        this.checkScratch(sessionId)
        this.checkMemory(sessionId)
        const waiting = this.conversation.waiting(sessionId)
        return this.context.isContextManagement(turn.runId)
          ? waiting.some((entry) => entry.kind === "notification" && entry.component.name === "memory_restored")
          : waiting.some(isIndependent) || waiting.some(isContinuation) || waiting.some(isContextInput)
      },
      isCancelled: () => live.cancelled,
      authorize: (toolCallId, check, signal) =>
        this.authorize(sessionId, turn.runId, turn.title, rules(), toolCallId, check, signal),
      trace: turnTrace,
      offered: (tool) => !whollyDenied(rules(), withholdingName(tool)),
      toolPolicy: this.toolPolicy,
      maxCheckpointWindowSize:
        model === undefined ? Number.POSITIVE_INFINITY : maxCheckpointWindowSize(model, turn.maxCheckpointWindowSize),
      checkpointWindowAnchor: (checkpointWindowPosition) =>
        this.conversation.latestCommittedCallAnchor(sessionId, checkpointWindowPosition),
      nextModelCallOrdinal: this.conversation.nextTurnModelCallOrdinal(sessionId, turn.runId),
      activeWorkflow: () => (this.context.isContextManagement(turn.runId) ? "context_management" : "none"),
      reserveReached: (signal) => this.context.start(this.session(sessionId), turn, "threshold", signal),
      limitReached: (signal) => this.context.limitReached(this.session(sessionId), turn, signal),
      idle: (signal) => this.context.idle(this.session(sessionId), turn, signal),
    }
    const fiber = otelContext.with(turnTrace, () => Effect.runFork(this.options.runner(context)))
    live.fiber = fiber
    state.live = live
    fiber.addObserver((exit) => otelContext.with(ROOT_CONTEXT, () => this.endTurn(sessionId, live, exit)))
  }

  /** Finalizes a turn that failed before its runner started, then drains eligible input it left waiting. */
  private failBeforeRun(sessionId: string, runId: string, message: string, code: string) {
    this.commit(sessionId, (append) => {
      this.store.endTurn(sessionId, runId, "failed", this.now())
      append({ type: "RUN_ERROR", runId, message, code })
    })
    try {
      this.context.turnEnded(sessionId, runId, "failed")
    } catch (error) {
      const settlement = `settling the context workflow failed: ${error instanceof Error ? error.message : String(error)}`
      try {
        this.commit(sessionId, (append) => append({ type: "SESSION_ERROR", code: "context_workflow_failed", message: settlement }))
      } catch {
        // The persisted workflow remains active; the next turn or restart settles it.
      }
    }
    const turn = this.store.getTurn(sessionId, runId)
    if (turn !== null && !this.stopping && !this.state(sessionId).controlled && !this.hasEligiblePending(sessionId)) {
      try {
        let receivers: ReadonlyArray<string> = []
        this.commit(sessionId, () => {
          receivers = this.publishAbnormal(sessionId, turn, "failed", message)
        })
        this.wakePublished(receivers)
      } catch (error) {
        try {
          this.commit(sessionId, (append) =>
            append({
              type: "SESSION_ERROR",
              code: "abnormal_publication_failed",
              message: `publishing the abnormal notice failed: ${error instanceof Error ? error.message : String(error)}`,
            }),
          )
        } catch {
          // The failed turn remains durable; the next start retries remaining work.
        }
      }
    }
    const state = this.state(sessionId)
    if (!this.stopping && !state.controlled) this.startNext(sessionId)
  }

  private endTurn(sessionId: string, live: Live, exit: Exit.Exit<TurnOutcome>) {
    const state = this.state(sessionId)
    state.live = null
    const runId = live.turn.runId
    let finalizationFailure: unknown = null
    const rememberFailure = (error: unknown) => {
      finalizationFailure ??= error
    }
    const failureText = (error: unknown) => (error instanceof Error ? error.message : String(error))
    const finalizationMessage = () => `the turn could not be finalized: ${failureText(finalizationFailure)}`
    const recordFailure = () => {
      try {
        this.commit(sessionId, (append) => {
          this.store.endTurn(sessionId, runId, "failed", this.now())
          append({ type: "RUN_ERROR", runId, message: finalizationMessage(), code: "state_integrity_failed" })
        })
        return
      } catch (error) {
        rememberFailure(error)
      }
      // A terminal event write can fail independently of the row transition.
      try {
        this.commit(sessionId, () => this.store.endTurn(sessionId, runId, "failed", this.now()))
      } catch (error) {
        rememberFailure(error)
      }
    }
    try {
      for (const [requestId, ask] of [...state.asks.entries()]) {
        if (ask.runId !== runId) continue
        try {
          if (ask.actionId !== null) this.actions.cancel(ask.actionId, "the turn ended")
        } catch (error) {
          rememberFailure(error)
        }
        state.asks.delete(requestId)
        if (!this.stopping) continue
        try {
          this.emit(sessionId, {
            type: "PERMISSION_WITHDRAWN",
            requestId,
            reason: "restart",
          })
        } catch (error) {
          rememberFailure(error)
        }
      }
      this.endTurnSpan(live, exit)
      if (this.stopping) return
      const baseStatus: "finished" | "cancelled" | "failed" =
        live.cancelled
          ? "cancelled"
          : Exit.isSuccess(exit) && exit.value.status !== "failed"
            ? exit.value.status
            : Exit.isFailure(exit) && live.cancelled
              ? "cancelled"
              : "failed"
      let status = finalizationFailure === null ? baseStatus : "failed"
      let abnormalReason: string | null = null
      try {
        this.commit(sessionId, (append) => {
          // No answer can apply to an ended turn, so its open requests are withdrawn with it.
          for (const requestId of this.openRequests(sessionId, runId)) {
            append({ type: "PERMISSION_WITHDRAWN", requestId, reason: "canceled" })
          }
          if (status === "finished") {
            this.store.endTurn(sessionId, runId, "finished", this.now())
            append({ type: "RUN_FINISHED", threadId: sessionId, runId, outcome: { type: "success" } })
          } else if (status === "cancelled") {
            this.store.endTurn(sessionId, runId, "cancelled", this.now())
            append({ type: "RUN_FINISHED", threadId: sessionId, runId, outcome: { type: "cancelled" } })
          } else {
            const failure =
              finalizationFailure !== null
                ? { message: finalizationMessage(), code: "state_integrity_failed" }
                : Exit.isSuccess(exit) && exit.value.status === "failed"
                  ? exit.value
                  : { message: "the turn failed", code: "internal" }
            this.store.endTurn(sessionId, runId, "failed", this.now())
            abnormalReason = failure.message
            append({ type: "RUN_ERROR", runId, message: failure.message, ...(failure.code === undefined ? {} : { code: failure.code }) })
          }
        })
      } catch (error) {
        rememberFailure(error)
        status = "failed"
        recordFailure()
      }
      try {
        this.context.turnEnded(sessionId, runId, status)
      } catch (error) {
        const message = `settling the context workflow failed: ${failureText(error)}`
        try {
          this.commit(sessionId, (append) => append({ type: "SESSION_ERROR", code: "context_workflow_failed", message }))
        } catch {
          // The persisted workflow remains active; the next turn or restart settles it.
        }
      }
      if (status === "finished") {
        this.scheduleTitleUpdate(sessionId)
      }
      if (status !== "finished" && !this.hasEligiblePending(sessionId)) {
        try {
          let receivers: ReadonlyArray<string> = []
          this.commit(sessionId, () => {
            receivers = this.publishAbnormal(
              sessionId,
              live.turn,
              status === "cancelled" ? "cancelled" : "failed",
              abnormalReason,
            )
          })
          this.wakePublished(receivers)
        } catch (error) {
          rememberFailure(error)
        }
      }
      if (finalizationFailure === null && !state.controlled) this.startNext(sessionId)
    } finally {
      const settled = state.settled
      state.settled = null
      settled?.()
    }
  }

  /** Ends the turn's span and records its duration, with how it ended. */
  private endTurnSpan(live: Live, exit: Exit.Exit<TurnOutcome>) {
    const [status, errorClass]: readonly ["finished" | "failed" | "canceled" | "interrupted", ErrorClass | undefined] =
      Exit.isSuccess(exit)
        ? exit.value.status === "finished"
          ? ["finished", undefined]
          : exit.value.status === "cancelled"
            ? ["canceled", undefined]
            : ["failed", exit.value.code !== undefined && isErrorClass(exit.value.code) ? exit.value.code : "turn_failed"]
        : live.cancelled
          ? ["canceled", undefined]
          : this.stopping
            ? ["interrupted", "interrupted"]
            : ["failed", "internal"]
    endSpan(live.span, { "ashe_agent.turn.status": status }, errorClass)
    recordDuration("ashe_agent.turn.duration", (performance.now() - live.startedAt) / 1000, {
      ...(live.turn.model === null ? {} : { "ashe_agent.model": live.turn.model }),
      "ashe_agent.turn.status": status,
    })
  }


  /** The turn `runId` when it is a rewind and fork point: a turn whose starting input holds a user message. */
  private point(sessionId: string, runId: string, settled = false): TurnRecord {
    const turn = this.store.getTurn(sessionId, runId)
    if (turn === null) throw notFound(`turn ${runId}`)
    if (turn.userMessageIds.length === 0) throw invalid(`turn ${runId} starts with no user message, so it is no rewind or fork point`)
    if (settled && turn.status === "running") throw invalid(`turn ${runId} has not settled, so it is no fork point`)
    return turn
  }

  /**
   * Copies the session through the turn `runId`, a fork point, or entirely,
   * into a new session with its own new directory. The new session gets
   * the research files and, as its first memory generation, the memory
   * files the source's next turn after the fork point started with, or the
   * source's current files without one, and a copy of the source's
   * scratch. Its first delivery reconciles the new session identity with a
   * fork component, and scratch lost and memory restored components the
   * copied history does not know start a turn.
   */
  fork(
    sessionId: string,
    runId: string | undefined,
    options?: { readonly historyScope: string; readonly operationId: string },
  ): SessionSummary {
    this.session(sessionId)
    const fingerprint = options === undefined ? null : historyFingerprint("fork", runId, options.historyScope, {})
    const existing = options === undefined ? null : this.store.historyOperation(sessionId, options.operationId)
    if (existing !== null) {
      if (existing.action !== "fork" || existing.fingerprint !== fingerprint) {
        throw conflict(`operation ${options?.operationId} already accepted a different history action`)
      }
      if (existing.status === "started") throw conflict(`operation ${options?.operationId} is unresolved`)
      const result = existing.result as { readonly sessionId?: string } | null
      if (result?.sessionId === undefined) throw new IntegrityFailure(`operation ${options?.operationId} has no branch`)
      return this.summary(result.sessionId)
    }
    if (options !== undefined) {
      const inspected = this.verifyMutationScope(sessionId, runId, options.historyScope)
      if (inspected.target === null) throw invalid("the session has no settled turn starting with a user message to fork")
      if (!inspected.target.forkEligible) throw invalid(`turn ${inspected.target.runId} has not settled, so it is no fork point`)
    }
    const source = this.session(sessionId)
    const turns = this.store.turns(sessionId)
    const point =
      runId === undefined
        ? [...turns].reverse().find((turn) => turn.userMessageIds.length > 0 && turn.status !== "running")
        : this.point(sessionId, runId, true)
    if (point === undefined) throw invalid("the session has no settled turn starting with a user message to fork")
    if (!this.restoreIfPending(sessionId)) throw conflict("the session's files are being restored after a rewind; try again")
    const size = this.files.scratchSize(sessionId)
    if (size > SCRATCH_FORK_MAX_BYTES) {
      throw invalid(`the session's scratch holds ${size} bytes, over the fork limit of ${SCRATCH_FORK_MAX_BYTES} bytes`)
    }
    const next = turns.find((turn) => turn.position > point.position)
    const files =
      next === undefined
        ? this.currentFiles(sessionId)
        : { research: [], refs: this.fileState.snapshot(sessionId, next.runId) }
    const research = next === undefined ? files.research : this.fileState.files(files.refs.filter((ref) => ref.area === "research"))
    const memory = this.fileState.files(files.refs.filter((ref) => ref.area === "memory"))
    const generations = this.fileState.generations(sessionId)
    const id = this.newSessionId()
    if (options !== undefined && fingerprint !== null) {
      this.store.beginHistoryOperation(sessionId, options.operationId, "fork", fingerprint, this.now())
    }
    this.withSessionFiles(id, () => {
      this.files.writeResearch(id, research)
      const recorded = this.files.writeGeneration(id, 1, memory)
      this.files.pointMemory(id, 1)
      const { skipped } = this.files.copyScratch(sessionId, id)
      this.contentReferences.copyFiles(sessionId, id)
      this.store.db.transaction(() => {
        const createdAt = this.now()
        this.store.fork(source, { id, createdAt }, point.runId)
        this.contentReferences.cleanup(id)
        this.fileState.recordGeneration(id, 1, recorded, createdAt)
        this.fileState.setGenerations(id, { scratch: generations.scratch, memoryRestore: generations.memoryRestore, forkSkipped: skipped })
        this.queueReconciledNotifications(id, "fork")
      })()
    })
    if (options !== undefined) {
      this.store.completeHistoryOperation(sessionId, options.operationId, { sessionId: id }, this.now())
    }
    return this.summary(id)
  }

  /**
   * Removes the turn `runId`, a rewind point, and every later turn with
   * every row they own, records the restore of the research and memory
   * files the turn started with, and stores the rewind component, the
   * reconciled notifications the kept history does not know, and the user
   * messages of the turn's starting input, or `text` instead, as waiting
   * input with new ids, all in one transaction; a continuation turn's
   * continuation component waits first again. The restore then completes,
   * and its rerun turn starts after it.
   */
  async rewind(
    sessionId: string,
    runId: string,
    text: string | undefined,
    sender: Sender,
    options: { readonly historyScope?: string; readonly operationId?: string; readonly selection?: SelectionPatch } = {},
  ) {
    this.session(sessionId)
    const fencing = options.historyScope !== undefined && options.operationId !== undefined
    const fingerprint = fencing
      ? historyFingerprint("rewind", runId, options.historyScope!, {
          ...(text === undefined ? {} : { text }),
          ...(options.selection === undefined ? {} : { selection: options.selection }),
        })
      : null
    const existing = fencing ? this.store.historyOperation(sessionId, options.operationId!) : null
    if (existing !== null) {
      if (existing.action !== "rewind" || existing.fingerprint !== fingerprint) {
        throw conflict(`operation ${options.operationId} already accepted a different history action`)
      }
      if (existing.status === "started") throw conflict(`operation ${options.operationId} is unresolved`)
      return
    }
    const state = this.state(sessionId)
    if (state.controlled) throw conflict("another history operation is changing the session")
    const turn = this.point(sessionId, runId)
    if (fencing) {
      const inspected = this.verifyMutationScope(sessionId, runId, options.historyScope!)
      if (inspected.target === null || !inspected.target.rewindEligible) {
        throw invalid(`turn ${runId} is no rewind point`)
      }
    }
    const users = new Map(
      this.conversation
        .turnItems(sessionId, runId)
        .flatMap((item) =>
          item.kind === "user"
            ? [[item.inputId, { text: item.text, attachments: item.attachments ?? [] }] as const]
            : [],
        ),
    )
    const messages =
      text === undefined
        ? turn.userMessageIds.map((id) => users.get(id) ?? { text: "", attachments: [] })
        : [
            {
              text,
              attachments: turn.userMessageIds.flatMap((id) => users.get(id)?.attachments ?? []),
            },
          ]
    const reconstructed = messages.map((message, index) => ({
      inputId: crypto.randomUUID(),
      ...message,
      ...(index === 0 && options.selection !== undefined ? { selection: options.selection } : {}),
    }))
    // A rerun continuation turn starts with its continuation component again, so its checkpoint window still opens with it.
    const continuation = this.conversation
      .turnItems(sessionId, runId)
      .find((item) => item.kind === "component" && item.component.name === "continuation")
    if (!this.restoreIfPending(sessionId)) throw conflict("the session's files are being restored after a rewind; try again")
    const restore = this.fileState.snapshot(sessionId, runId)
    if (fencing) this.store.beginHistoryOperation(sessionId, options.operationId!, "rewind", fingerprint!, this.now())
    state.controlled = true
    let failed = false
    try {
      const live = state.live
      if (live !== null) {
        const settled = new Promise<void>((resolve) => (state.settled = resolve))
        live.cancelled = true
        await Effect.runPromise(Fiber.interrupt(live.fiber))
        await settled
      }
      this.commit(sessionId, (append) => {
        this.fileState.recordPendingRestore(sessionId, restore, this.now())
        for (const message of reconstructed) {
          if (message.attachments.length > 0) {
            this.attachments.claimFromSession(sessionId, sessionId, message.inputId, message.attachments, this.now())
          }
        }
        this.store.removeFrom(sessionId, turn)
        this.communication.clampBundledPositions(sessionId, this.conversation.lastItemPosition(sessionId))
        const cleared = this.conversation.clearWaiting(sessionId)
        this.communication.removeCleared(sessionId, [...cleared])
        append({ type: "SESSION_REWOUND", runId: turn.runId, firstRemovedSeq: turn.firstSeq, clearedInputIds: [...cleared] })
        const clearedWindow = this.store.artifacts.clearDanglingDocumentTarget(
          sessionId,
          (contentId, referenceId) => this.conversation.retainedContent(sessionId, contentId, referenceId)?.available === true,
          this.now(),
        )
        if (clearedWindow !== null) {
          append({
            type: "SESSION_WINDOW_UPDATED",
            isOpen: clearedWindow.isOpen,
            activeTarget: clearedWindow.activeTarget,
            revision: clearedWindow.revision,
            updatedAt: clearedWindow.updatedAt,
          })
        }
        const rewoundSession = this.store.getSession(sessionId)
        if (
          rewoundSession !== null &&
          rewoundSession.titleSource === "auto" &&
          rewoundSession.title !== null &&
          this.store.turns(sessionId).length === 0
        ) {
          this.store.setSessionTitle(sessionId, null, "auto", 0)
          append({ type: "SESSION_TITLE_UPDATED", title: null, source: "auto" })
        }
        this.titleUpdater.bumpEpoch(sessionId)
        if (continuation?.kind === "component") this.queue(sessionId, continuation.component, "continuation")
        this.queue(sessionId, rewindComponent())
        this.queueReconciledNotifications(sessionId)
        this.communication.reconcile(sessionId)
        this.clearReceiverSubscriptionTimers(sessionId)
        for (const message of reconstructed) {
          const selection = message.selection
          this.conversation.addWaiting(
            sessionId,
            {
              kind: "user",
              inputId: message.inputId,
              text: message.text,
              mode: "steer",
              sender,
              ...(selection === undefined ? {} : { selection }),
              ...(message.attachments.length === 0 ? {} : { attachments: message.attachments }),
            },
            this.now(),
          )
          append({
            type: "INPUT_WAITING",
            inputId: message.inputId,
            text: message.text,
            mode: "steer",
            sender,
            ...(message.attachments.length === 0 ? {} : { attachments: message.attachments }),
          })
        }
      })
      this.contentReferences.cleanup(sessionId)
      this.context.historyChanged(sessionId)
    } catch (error) {
      failed = true
      throw error
    } finally {
      state.controlled = false
      if (failed) this.startNext(sessionId)
    }
    if (fencing) this.store.completeHistoryOperation(sessionId, options.operationId!, { runId: turn.runId }, this.now())
    if (this.restoreIfPending(sessionId)) this.startNext(sessionId, { ignoreFrozen: true })
  }

  listGrants(sessionId: string) {
    this.session(sessionId)
    return [...this.store.grantsForSession(sessionId)]
  }

  revokeGrant(sessionId: string, title: string, position: number): boolean {
    this.session(sessionId)
    return this.store.revokeGrant(sessionId, title, position)
  }

  clearGrants(sessionId: string, title: string): number {
    this.session(sessionId)
    return this.store.clearGrants(sessionId, title)
  }

  private async compileCustomArtifactSource(sourceCode: string, signal: AbortSignal) {
    if (this.artifactCompiler === null) {
      throw new ArtifactCompileError("unsupported", "artifact compiler worker is not configured")
    }
    return await this.artifactCompiler.compile({ sourceCode, signal })
  }

  async createCustomArtifact(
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
  ): Promise<{ readonly artifact: ArtifactSummary; readonly window: SessionWindowState | null }> {
    const span = startSpan("ashe_agent.artifact.operation", {
      "ashe_agent.artifact.operation": "create",
      "ashe_agent.artifact.kind": "app",
      "ashe_agent.artifact.source": "custom",
    })
    try {
      this.session(sessionId)
      const compiled = await this.compileCustomArtifactSource(input.sourceCode, signal)
      const now = this.now()
      const artifact = this.store.artifacts.createCustom({
        title: input.title,
        description: input.description,
        sourceCode: input.sourceCode,
        bundleBytes: compiled.bytes,
        initialState: input.initialState,
        commands: input.commands,
        networkAllowlist: input.networkAllowlist,
        linkSessionId: sessionId,
        maxStateBytes: this.artifactMaxStateBytes,
        now,
      })
      this.emit(sessionId, { type: "ARTIFACT_LINKED", artifact })
      let window: SessionWindowState | null = null
      if (input.open) {
        window = this.store.artifacts.setWindowState(sessionId, true, { kind: "app", artifactId: artifact.id }, this.now())
        this.emit(sessionId, {
          type: "SESSION_WINDOW_UPDATED",
          isOpen: window.isOpen,
          activeTarget: window.activeTarget,
          revision: window.revision,
          updatedAt: window.updatedAt,
        })
      }
      endSpan(span, {})
      return { artifact, window }
    } catch (error) {
      const errorClass: ErrorClass =
        error instanceof ArtifactCompileError
          ? error.kind === "timeout"
            ? "artifact_bundle_timeout"
            : error.kind === "limit" || error.kind === "output"
              ? "artifact_bundle_limit"
              : error.kind === "canceled"
                ? "canceled"
                : "artifact_bundle_failed"
          : error instanceof ArtifactStoreError
            ? error.code === "not_found"
              ? "not_found"
              : error.code === "conflict"
                ? "conflict"
                : "invalid_input"
            : error instanceof ProtocolError
              ? this.protocolErrorClass(error)
              : "internal"
      endSpan(span, {}, errorClass)
      throw error
    }
  }

  async updateArtifactDefinition(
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
  }> {
    const span = startSpan("ashe_agent.artifact.operation", {
      "ashe_agent.artifact.operation": "update",
      "ashe_agent.artifact.kind": "app",
      "ashe_agent.artifact.source": "custom",
    })
    try {
      // Verify the artifact exists before spending worker time compiling.
      this.store.artifacts.get(input.artifactId)
      const compiled =
        input.sourceCode === undefined ? undefined : await this.compileCustomArtifactSource(input.sourceCode, signal)
      const updated = this.store.artifacts.updateDefinition({
        artifactId: input.artifactId,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.sourceCode === undefined ? {} : { sourceCode: input.sourceCode }),
        ...(compiled === undefined ? {} : { bundleBytes: compiled.bytes }),
        ...(input.commands === undefined ? {} : { commands: input.commands }),
        ...(input.networkAllowlist === undefined ? {} : { networkAllowlist: input.networkAllowlist }),
        now: this.now(),
      })
      for (const linkedSessionId of this.store.artifacts.linkedSessions(input.artifactId)) {
        this.emit(linkedSessionId, {
          type: "ARTIFACT_UPDATED",
          artifact: updated.artifact,
          revisionChanged: updated.revisionChanged,
          networkAllowlistChanged: updated.networkAllowlistChanged,
        })
      }
      endSpan(span, {})
      return updated
    } catch (error) {
      const errorClass: ErrorClass =
        error instanceof ArtifactCompileError
          ? error.kind === "timeout"
            ? "artifact_bundle_timeout"
            : error.kind === "limit" || error.kind === "output"
              ? "artifact_bundle_limit"
              : error.kind === "canceled"
                ? "canceled"
                : "artifact_bundle_failed"
          : error instanceof ArtifactStoreError
            ? error.code === "not_found"
              ? "not_found"
              : "invalid_input"
            : error instanceof ProtocolError
              ? this.protocolErrorClass(error)
              : "internal"
      endSpan(span, {}, errorClass)
      throw error
    }
  }

  getArtifact(artifactId: string, includeSource = false): ArtifactDetail {
    return this.store.artifacts.get(artifactId, { includeSource })
  }

  listArtifacts(options: { readonly sessionId?: string; readonly scope?: "session" | "all" } = {}): ReadonlyArray<ArtifactSummary> {
    if (options.sessionId !== undefined) this.session(options.sessionId)
    return this.store.artifacts.list(options)
  }

  linkArtifact(sessionId: string, artifactId: string): { readonly artifact: ArtifactSummary; readonly newlyLinked: boolean } {
    this.session(sessionId)
    const result = this.store.artifacts.link(sessionId, artifactId, this.now())
    if (result.newlyLinked) {
      this.emit(sessionId, { type: "ARTIFACT_LINKED", artifact: result.artifact })
    }
    return result
  }

  unlinkArtifact(sessionId: string, artifactId: string): { readonly artifactId: string; readonly unlinked: boolean } {
    this.session(sessionId)
    const result = this.store.artifacts.unlink(sessionId, artifactId, this.now())
    if (result.unlinked) {
      this.emit(sessionId, { type: "ARTIFACT_UNLINKED", artifactId, reason: "unlinked" })
    }
    if (result.updatedWindow !== null) {
      this.emit(sessionId, {
        type: "SESSION_WINDOW_UPDATED",
        isOpen: result.updatedWindow.isOpen,
        activeTarget: result.updatedWindow.activeTarget,
        revision: result.updatedWindow.revision,
        updatedAt: result.updatedWindow.updatedAt,
      })
    }
    return { artifactId, unlinked: result.unlinked }
  }

  getSessionWindow(sessionId: string): SessionWindowState {
    this.session(sessionId)
    return this.store.artifacts.windowState(sessionId)
  }

  setSessionWindow(
    sessionId: string,
    isOpen: boolean,
    activeTarget: SessionWindowTarget | null,
    options: { readonly autoLinkApp?: boolean } = {},
  ): SessionWindowState {
    const span = startSpan("ashe_agent.artifact.operation", {
      "ashe_agent.artifact.operation": "window",
      "ashe_agent.artifact.kind": "app",
    })
    try {
      this.session(sessionId)
      if (activeTarget !== null) {
        if (activeTarget.kind === "app") {
          const artifact = this.store.artifacts.get(activeTarget.artifactId)
          if (!this.store.artifacts.isLinked(sessionId, artifact.id)) {
            if (options.autoLinkApp === true) {
              const linked = this.store.artifacts.link(sessionId, artifact.id, this.now())
              if (linked.newlyLinked) {
                this.emit(sessionId, { type: "ARTIFACT_LINKED", artifact: linked.artifact })
              }
            } else {
              throw new ProtocolError({
                code: ErrorCode.invalidInput,
                message: `artifact ${artifact.id} is not linked to session ${sessionId}`,
              })
            }
          }
        } else {
          const content = this.conversation.retainedContent(sessionId, activeTarget.contentId, activeTarget.referenceId)
          if (content === null || !content.available) {
            throw new ArtifactStoreError(
              "not_found",
              `no available retained document ${activeTarget.contentId} (${activeTarget.referenceId}) in session ${sessionId}`,
            )
          }
        }
      }
      const window = this.store.artifacts.setWindowState(sessionId, isOpen, activeTarget, this.now())
      this.emit(sessionId, {
        type: "SESSION_WINDOW_UPDATED",
        isOpen: window.isOpen,
        activeTarget: window.activeTarget,
        revision: window.revision,
        updatedAt: window.updatedAt,
      })
      endSpan(span, {})
      return window
    } catch (error) {
      const errorClass: ErrorClass =
        error instanceof ArtifactStoreError
          ? error.code === "not_found"
            ? "not_found"
            : "invalid_input"
          : error instanceof ProtocolError
            ? this.protocolErrorClass(error)
            : "internal"
      endSpan(span, {}, errorClass)
      throw error
    }
  }

  clearArtifactRateLimitsForConnection(connectionId: string) {
    const prefix = `${connectionId}:`
    this.artifactStateLimiter.deleteMatching((key) => key.startsWith(prefix))
  }

  private protocolErrorClass(error: ProtocolError): ErrorClass {
    switch (error.error.code) {
      case ErrorCode.notFound:
        return "not_found"
      case ErrorCode.conflict:
        return "conflict"
      case ErrorCode.invalidInput:
        return "invalid_input"
      case ErrorCode.alreadyResolved:
        return "already_resolved"
      case ErrorCode.unauthenticated:
        return "unauthenticated"
      case ErrorCode.unsupportedVersion:
        return "unsupported_version"
      default:
        return "internal"
    }
  }

  updateArtifactState(
    input: {
      readonly artifactId: string
      readonly mode: "replace" | "patch"
      readonly state: unknown
      readonly expectedStateVersion?: number
    },
    options: { readonly rateLimitKey?: string } = {},
  ): { readonly artifactId: string; readonly state: unknown; readonly stateVersion: number; readonly updatedAt: number } {
    const span = startSpan("ashe_agent.artifact.operation", {
      "ashe_agent.artifact.operation": "state",
      "ashe_agent.artifact.kind": "app",
    })
    let spanEnded = false
    try {
      if (options.rateLimitKey !== undefined) {
        const rate = this.artifactStateLimiter.check(options.rateLimitKey)
        if (!rate.allowed) {
          endSpan(span, {}, "artifact_rate_limited")
          spanEnded = true
          throw new ProtocolError({
            code: ErrorCode.conflict,
            message: `artifact state update rate limit exceeded; retry after ${rate.retryAfterMs} ms`,
          })
        }
      }
      const updated = this.store.artifacts.updateState({
        artifactId: input.artifactId,
        mode: input.mode,
        state: input.state,
        ...(input.expectedStateVersion === undefined ? {} : { expectedStateVersion: input.expectedStateVersion }),
        maxStateBytes: this.artifactMaxStateBytes,
        now: this.now(),
      })
      for (const linkedSessionId of this.store.artifacts.linkedSessions(input.artifactId)) {
        this.emit(linkedSessionId, {
          type: "ARTIFACT_STATE_UPDATED",
          artifactId: updated.artifactId,
          state: updated.state,
          stateVersion: updated.stateVersion,
          updatedAt: updated.updatedAt,
        })
      }
      endSpan(span, {})
      spanEnded = true
      return updated
    } catch (error) {
      if (!spanEnded) {
        const errorClass: ErrorClass =
          error instanceof ProtocolError
            ? this.protocolErrorClass(error)
            : error instanceof ArtifactStoreError
              ? error.code === "conflict"
                ? "artifact_state_conflict"
                : error.code === "not_found"
                  ? "not_found"
                  : "invalid_input"
              : "internal"
        endSpan(span, {}, errorClass)
      }
      throw error
    }
  }

  async interactArtifactClient(
    sessionId: string,
    input: { readonly artifactId: string; readonly command: string; readonly args: unknown },
    run: ToolRun,
  ): Promise<ArtifactInteractActionResult> {
    const span = startSpan("ashe_agent.artifact.operation", {
      "ashe_agent.artifact.operation": "interact",
      "ashe_agent.artifact.kind": "app",
    })
    try {
      this.session(sessionId)
      this.store.artifacts.get(input.artifactId)
      const outcome = await this.actions.run<ArtifactInteractActionResult>(
        ARTIFACT_INTERACT_ACTION,
        { artifactId: input.artifactId, command: input.command, args: input.args },
        {
          sessionId,
          runId: run.runId,
          clock: run.clock,
          signal: run.signal,
          deadline: run.deadline,
        },
      )
      endSpan(span, {})
      return outcome.result
    } catch (error) {
      const errorClass: ErrorClass =
        error instanceof ArtifactStoreError && error.code === "not_found"
          ? "not_found"
          : error instanceof ActionCanceled
            ? "canceled"
            : error instanceof ActionDisconnected
              ? "interrupted"
              : error instanceof ActionUnavailable || error instanceof ActionTimedOut
                ? "conflict"
                : error instanceof ProtocolError
                  ? this.protocolErrorClass(error)
                  : "internal"
      endSpan(span, {}, errorClass)
      throw error
    }
  }

  emitArtifactEvent(
    input: {
      readonly sessionId: string
      readonly artifactId: string
      readonly submissionId: string
      readonly eventType: string
      readonly summary: string
      readonly payload: unknown
      readonly delivery?: InputMode
    },
    sender: Sender,
  ): InputReceipt {
    const span = startSpan("ashe_agent.artifact.operation", {
      "ashe_agent.artifact.operation": "event",
      "ashe_agent.artifact.kind": "app",
    })
    let spanEnded = false
    try {
      this.session(input.sessionId)
      const artifact = this.store.artifacts.get(input.artifactId)
      if (!this.store.artifacts.isLinked(input.sessionId, input.artifactId)) {
        throw new ProtocolError({
          code: ErrorCode.invalidInput,
          message: `artifact ${input.artifactId} is not linked to session ${input.sessionId}`,
        })
      }
      const eventType = input.eventType.trim()
      if (eventType === "" || eventType.length > 128) {
        throw new ProtocolError({
          code: ErrorCode.invalidInput,
          message: "artifact eventType must be between 1 and 128 characters",
        })
      }
      const summary = input.summary.trim()
      if (summary === "" || summary.length > 512) {
        throw new ProtocolError({
          code: ErrorCode.invalidInput,
          message: "artifact event summary must be between 1 and 512 characters",
        })
      }
      let payloadJson: string | undefined
      try {
        payloadJson = JSON.stringify(input.payload === undefined ? null : input.payload)
      } catch {
        throw new ProtocolError({ code: ErrorCode.invalidInput, message: "artifact event payload must be JSON-serializable" })
      }
      if (typeof payloadJson !== "string") {
        throw new ProtocolError({ code: ErrorCode.invalidInput, message: "artifact event payload must be JSON-serializable" })
      }
      if (Buffer.byteLength(payloadJson, "utf8") > 16 * 1024) {
        throw new ProtocolError({
          code: ErrorCode.invalidInput,
          message: "artifact event payload exceeds the 16 KiB limit",
        })
      }
      // Idempotent retries of an already-observed submissionId bypass the rate limiter.
      const existingReceipt = this.inputReceipt(input.sessionId, input.submissionId)
      if (existingReceipt === null) {
        const rate = this.artifactEventLimiter.check(`${input.sessionId}:${input.artifactId}`)
        if (!rate.allowed) {
          endSpan(span, {}, "artifact_rate_limited")
          spanEnded = true
          throw new ProtocolError({
            code: ErrorCode.conflict,
            message: `artifact wake-up event rate limit exceeded; retry after ${rate.retryAfterMs} ms`,
          })
        }
      }
      const text = `[Artifact event: ${artifact.title} (${artifact.id}) · ${eventType}]\nSummary: ${summary}\nPayload:\n${payloadJson}`
      const accepted = this.input(input.sessionId, text, input.delivery, sender, {
        submissionId: input.submissionId,
      })
      const receipt = this.inputReceipt(input.sessionId, accepted.submissionId)
      if (receipt === null) {
        throw new ProtocolError({ code: ErrorCode.conflict, message: "the accepted artifact event has no receipt" })
      }
      endSpan(span, {})
      spanEnded = true
      return receipt
    } catch (error) {
      if (!spanEnded) {
        const errorClass: ErrorClass =
          error instanceof ProtocolError
            ? this.protocolErrorClass(error)
            : error instanceof ArtifactStoreError && error.code === "not_found"
              ? "not_found"
              : "invalid_input"
        endSpan(span, {}, errorClass)
      }
      throw error
    }
  }

  deleteArtifact(artifactId: string): { readonly artifactId: string; readonly deleted: boolean } {
    const span = startSpan("ashe_agent.artifact.operation", {
      "ashe_agent.artifact.operation": "delete",
      "ashe_agent.artifact.kind": "app",
    })
    try {
      const result = this.store.artifacts.delete(artifactId, this.now())
      const suffix = `:${artifactId}`
      this.artifactEventLimiter.deleteMatching((key) => key.endsWith(suffix))
      this.artifactStateLimiter.deleteMatching((key) => key.endsWith(suffix))
      for (const sessionId of result.unlinkedSessionIds) {
        this.emit(sessionId, { type: "ARTIFACT_UNLINKED", artifactId, reason: "deleted" })
      }
      for (const window of result.updatedWindows) {
        this.emit(window.sessionId, {
          type: "SESSION_WINDOW_UPDATED",
          isOpen: window.isOpen,
          activeTarget: window.activeTarget,
          revision: window.revision,
          updatedAt: window.updatedAt,
        })
      }
      endSpan(span, {})
      return { artifactId, deleted: result.deleted }
    } catch (error) {
      endSpan(span, {}, "internal")
      throw error
    }
  }

  /** Registers dynamic titles owned by `providerId` on `connectionId`. */
  registerClientTitles(
    providerId: string,
    connectionId: string,
    titles: ReadonlyArray<ClientTitleRegistration>,
  ): ReadonlyArray<string> {
    return this.titleRegistry.registerClientTitles(providerId, connectionId, titles)
  }

  /** Registers direct-only tools owned by `providerId` under one namespace on `connectionId`. */
  registerClientTools(
    providerId: string,
    connectionId: string,
    send: (message: unknown) => void,
    input: {
      readonly namespace: string
      readonly permission: string
      readonly toolset: string | null
      readonly tools: ReadonlyArray<ClientToolDeclaration>
    },
  ): ReadonlyArray<string> {
    return this.clientTools.register(providerId, connectionId, send, input)
  }

  /** Settles one dispatched `client.tool.invoke` call from its owning Harness Client connection. */
  respondClientTool(connectionId: string, invocationId: string, outcome: ClientToolOutcome, content: string) {
    this.clientTools.respond(connectionId, invocationId, outcome, content)
  }

  /** Cleans up live title and tool registrations bound to a disconnected Harness Client connection. */
  disconnectClient(connectionId: string) {
    this.titleRegistry.unregisterConnection(connectionId)
    this.clientTools.disconnect(connectionId)
  }

  /** Enqueues a bounded, idempotent, rate-limited developer notification component into `sessionId`. */
  notifySession(input: {
    readonly sessionId: string
    readonly notificationId: string
    readonly heading: string
    readonly body: string
    readonly source?: string
  }): { readonly inputId: string; readonly notificationId: string; readonly deduplicated: boolean } {
    const span = startSpan("ashe_agent.client.operation", { "ashe_agent.client.operation": "notify" })
    let spanEnded = false
    try {
      this.session(input.sessionId)
      const notificationId = input.notificationId.trim()
      if (notificationId === "") {
        throw invalid("notificationId must be non-empty")
      }
      const heading = input.heading.trim()
      if (heading === "" || [...heading].length > MAX_NOTIFY_HEADING_CHARS) {
        throw invalid(`notification heading must be between 1 and ${MAX_NOTIFY_HEADING_CHARS} characters`)
      }
      if (Buffer.byteLength(input.body, "utf8") > MAX_NOTIFY_BODY_BYTES) {
        throw invalid(`notification body exceeds the ${MAX_NOTIFY_BODY_BYTES} byte limit`)
      }
      const source = input.source === undefined ? undefined : input.source.trim()
      if (
        source !== undefined &&
        (source === "" || [...source].length > MAX_NOTIFY_SOURCE_CHARS || /[\0\r\n]/.test(source))
      ) {
        throw invalid(`notification source must be 1 to ${MAX_NOTIFY_SOURCE_CHARS} characters without control characters`)
      }

      // Check durable deduplication BEFORE consuming a per-session rate-limit slot.
      const existing = this.store.clientPrimitives.notification(input.sessionId, notificationId)
      if (existing !== null) {
        endSpan(span, { "ashe_agent.client.outcome": "deduplicated" })
        spanEnded = true
        return { inputId: existing.inputId, notificationId, deduplicated: true }
      }

      if (this.stopping) throw conflict("the server is stopping")
      if (this.state(input.sessionId).controlled) throw conflict("the session's history is being changed")
      const rate = this.notifyLimiter.check(input.sessionId)
      if (!rate.allowed) {
        endSpan(span, { "ashe_agent.client.outcome": "rate_limited" }, "conflict")
        spanEnded = true
        throw conflict(`session notification rate limit exceeded; retry after ${rate.retryAfterMs} ms`)
      }

      const component = clientNotification(heading, input.body, source)
      const inputId = crypto.randomUUID()
      const now = this.now()
      let deduplicated = false
      let resolvedInputId: string = inputId

      this.commit(input.sessionId, () => {
        const inside = this.store.clientPrimitives.notification(input.sessionId, notificationId)
        if (inside !== null) {
          deduplicated = true
          resolvedInputId = inside.inputId
          return
        }
        this.store.clientPrimitives.insertNotification({
          sessionId: input.sessionId,
          notificationId,
          inputId,
          source: source ?? null,
          createdAt: now,
        })
        this.conversation.addWaiting(
          input.sessionId,
          {
            kind: "notification",
            inputId,
            component,
            trigger: "notification",
          },
          now,
        )
      })
      if (!deduplicated && !this.stopping) this.startNext(input.sessionId)
      endSpan(span, { "ashe_agent.client.outcome": deduplicated ? "deduplicated" : "ok" })
      spanEnded = true
      return { inputId: resolvedInputId, notificationId, deduplicated }
    } catch (error) {
      if (!spanEnded) {
        if (error instanceof ProtocolError) {
          const code = error.error.code
          if (code === ErrorCode.notFound) endSpan(span, { "ashe_agent.client.outcome": "failed" }, "not_found")
          else if (code === ErrorCode.conflict) endSpan(span, { "ashe_agent.client.outcome": "conflict" }, "conflict")
          else endSpan(span, { "ashe_agent.client.outcome": "invalid" }, "invalid_input")
        } else {
          endSpan(span, { "ashe_agent.client.outcome": "failed" }, "internal")
        }
      }
      throw error
    }
  }

  /** Validates and stores one session-scoped raster image with optional opaque metadata. */
  storeSessionContent(input: {
    readonly sessionId: string
    readonly mediaType: string
    readonly dataBase64: string
    readonly name: string
    readonly metadata?: Readonly<Record<string, unknown>>
  }): {
    readonly storedContentId: string
    readonly contentId: string
    readonly mediaType: string
    readonly byteLength: number
  } {
    const span = startSpan("ashe_agent.client.operation", { "ashe_agent.client.operation": "content_store" })
    let spanEnded = false
    try {
      this.session(input.sessionId)
      const name = input.name.trim()
      if (name === "" || name.length > 256 || /[\0\r\n]/.test(name)) {
        throw invalid("content name must be 1 to 256 characters without control characters")
      }
      let metadata: Readonly<Record<string, unknown>> | null = null
      if (input.metadata !== undefined) {
        if (input.metadata === null || typeof input.metadata !== "object" || Array.isArray(input.metadata)) {
          throw invalid("content metadata must be a JSON object")
        }
        let encoded: string | undefined
        try {
          encoded = JSON.stringify(input.metadata)
        } catch {
          throw invalid("content metadata must be JSON-serializable")
        }
        if (typeof encoded !== "string") throw invalid("content metadata must be JSON-serializable")
        if (Buffer.byteLength(encoded, "utf8") > MAX_STORED_CONTENT_METADATA_BYTES) {
          throw invalid(`content metadata exceeds the ${MAX_STORED_CONTENT_METADATA_BYTES} byte limit`)
        }
        metadata = JSON.parse(encoded) as Record<string, unknown>
      }

      const cleaned = input.dataBase64.replace(/\s+/g, "")
      if (cleaned.length === 0 || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
        throw invalid("dataBase64 must be valid standard base64")
      }
      const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0
      const estimatedBytes = Math.floor((cleaned.length * 3) / 4) - padding
      const maxImageBytes = this.attachments.limits.maxImageBytes
      if (estimatedBytes <= 0 || estimatedBytes > maxImageBytes) {
        throw invalid(`image payload must be between 1 and ${maxImageBytes} bytes`)
      }
      const bytes = new Uint8Array(Buffer.from(cleaned, "base64"))
      if (bytes.byteLength === 0 || bytes.byteLength > maxImageBytes) {
        throw invalid(`image payload must be between 1 and ${maxImageBytes} bytes`)
      }
      const detectedMediaType = sniffImageMediaType(bytes)
      if (detectedMediaType === null) {
        throw invalid("content must be a valid PNG, JPEG, GIF, or WebP raster image")
      }
      const declaredMediaType = input.mediaType.trim().toLowerCase()
      if (declaredMediaType !== detectedMediaType) {
        throw invalid(`declared mediaType ${JSON.stringify(input.mediaType)} does not match image magic bytes (${detectedMediaType})`)
      }

      const contentSha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
      const storedContentId = crypto.randomUUID()
      const now = this.now()
      this.store.db.transaction(() => {
        const count = this.store.clientPrimitives.storedContentCount(input.sessionId)
        if (count >= MAX_STORED_CONTENTS_PER_SESSION) {
          throw conflict(`session stored content limit of ${MAX_STORED_CONTENTS_PER_SESSION} entries reached`)
        }
        this.conversation.putContent(contentSha256, bytes, detectedMediaType)
        this.store.clientPrimitives.insertStoredContent({
          sessionId: input.sessionId,
          storedContentId,
          contentSha256,
          mediaType: detectedMediaType,
          name,
          byteLength: bytes.byteLength,
          metadata,
          createdAt: now,
        })
      })()
      endSpan(span, { "ashe_agent.client.outcome": "ok" })
      spanEnded = true
      return {
        storedContentId,
        contentId: contentSha256,
        mediaType: detectedMediaType,
        byteLength: bytes.byteLength,
      }
    } catch (error) {
      if (!spanEnded) {
        if (error instanceof ProtocolError) {
          const code = error.error.code
          if (code === ErrorCode.notFound) endSpan(span, { "ashe_agent.client.outcome": "failed" }, "not_found")
          else if (code === ErrorCode.conflict) endSpan(span, { "ashe_agent.client.outcome": "conflict" }, "conflict")
          else endSpan(span, { "ashe_agent.client.outcome": "invalid" }, "invalid_input")
        } else {
          endSpan(span, { "ashe_agent.client.outcome": "failed" }, "internal")
        }
      }
      throw error
    }
  }

  /** Stops taking input and interrupts every running turn; their turns stay running for `recover`. */
  async stop() {
    this.stopping = true
    this.clearAllSubscriptionTimers()
    this.context.stop()
    const fibers = [...this.states.values()].flatMap((state) => (state.live === null ? [] : [state.live.fiber]))
    await Effect.runPromise(Fiber.interruptAll(fibers))
    await this.titleUpdater.stop()
  }
}

export class Sessions extends Context.Service<Sessions, SessionHub>()("ashe-agent/sessions/Sessions") {
  /** The hub over the `Store` database, started before it serves. */
  static readonly layer = (
    options: Omit<HubOptions, "files"> & {
      /** The directory holding each session's directory. */
      readonly sessionsDir: string
      /** The directory holding each session's memory generations. */
      readonly memoryDir: string
      /** The directory holding each session's scratch target. */
      readonly scratchRoot: string
    },
  ) =>
    Layer.effect(
      Sessions,
      Effect.gen(function* () {
        const { db } = yield* Store
        return yield* Effect.acquireRelease(
          Effect.sync(() => {
            const files = new SessionFiles(options.sessionsDir, options.memoryDir, options.scratchRoot)
            const hub = new SessionHub(new SessionStore(db, options.sessionsDir), { ...options, files })
            hub.start()
            return hub
          }),
          (hub) => Effect.promise(() => hub.stop()),
        )
      }),
    )
}
