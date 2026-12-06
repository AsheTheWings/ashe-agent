import type { SessionEventBody } from "@ashe-agent/protocol"
import type { ModelPort } from "../agent/model.ts"
import { messageText } from "../agent/window.ts"
import { auxiliaryCall as runAuxiliaryCall } from "../context/auxiliary.ts"
import { callSettings, lowestAuxiliaryEffort, type ConfiguredModel } from "../models/registry.ts"
import { endSpan, startSpan } from "../telemetry/signals.ts"
import type { Conversation } from "./conversation.ts"
import type { SessionStore } from "./store.ts"
import {
  buildTitleInput,
  deriveBaseSessionTitle,
  parseGeneratedTitle,
  SESSION_TITLE_MAX_OUTPUT_TOKENS,
  shouldGenerateSessionTitle,
  TITLE_INITIAL_PROMPT,
  TITLE_UPDATE_PROMPT,
  type TitleExchange,
} from "./titles.ts"

export interface TitleUpdaterDeps {
  readonly store: SessionStore
  readonly conversation: Conversation
  readonly port: ModelPort
  readonly models: ReadonlyArray<ConfiguredModel>
  readonly auxiliaryModels: { readonly title?: string; readonly compaction?: string } | undefined
  readonly enabled: boolean
  readonly commit: (sessionId: string, write: (append: (body: SessionEventBody) => void) => void) => void
}

/** Manages best-effort background session title generation with rewind-epoch fencing and graceful shutdown. */
export class SessionTitleUpdater {
  private readonly generations = new Map<string, Promise<void>>()
  private readonly epochs = new Map<string, number>()
  private readonly abort = new AbortController()
  private stopping = false

  constructor(private readonly deps: TitleUpdaterDeps) {}

  firstUserTitle(sessionId: string): string | null {
    const window = this.deps.conversation.currentWindow(sessionId)
    if (window === null) return null
    for (const item of this.deps.conversation.items(sessionId, window.position)) {
      if (item.kind === "user") {
        const derived = deriveBaseSessionTitle(item.text)
        if (derived !== null) return derived
      }
    }
    return null
  }

  private recentExchanges(sessionId: string, limit: number): ReadonlyArray<TitleExchange> {
    const window = this.deps.conversation.currentWindow(sessionId)
    if (window === null) return []
    const items = this.deps.conversation.items(sessionId, window.position)
    const exchanges: Array<TitleExchange> = []
    let currentUser: Array<string> = []
    let currentAssistant: Array<string> = []
    const flush = () => {
      const user = currentUser.join("\n").trim()
      const assistant = currentAssistant.join("\n").trim()
      if (user !== "" || assistant !== "") {
        exchanges.push({ user, assistant })
      }
      currentUser = []
      currentAssistant = []
    }
    for (const item of items) {
      if (item.kind === "user") {
        if (currentAssistant.length > 0) flush()
        if (item.text.trim() !== "") currentUser.push(item.text)
      } else if (item.kind === "assistant") {
        const text = messageText(item.message).trim()
        if (text !== "") currentAssistant.push(text)
      }
    }
    flush()
    return exchanges.slice(-limit)
  }

  /** Invalidates any in-flight title generation for `sessionId` (for example after a rewind). */
  bumpEpoch(sessionId: string): void {
    this.epochs.set(sessionId, (this.epochs.get(sessionId) ?? 0) + 1)
  }

  schedule(sessionId: string): void {
    if (this.stopping || !this.deps.enabled || this.generations.has(sessionId)) return
    const session = this.deps.store.getSession(sessionId)
    if (session === null || session.titleSource !== "auto") return
    const completedTurns = this.deps.store.turns(sessionId).filter((turn) => turn.status === "finished").length
    if (!shouldGenerateSessionTitle(completedTurns, session.titleSource, session.titleUpdatedTurn)) return
    const epoch = this.epochs.get(sessionId) ?? 0

    const task = (async () => {
      try {
        const current = this.deps.store.getSession(sessionId)
        if (current === null || current.titleSource !== "auto") return
        const latest = this.deps.store.turns(sessionId).at(-1)
        const modelId =
          this.deps.auxiliaryModels?.title ??
          this.deps.auxiliaryModels?.compaction ??
          latest?.model ??
          current.model
        if (modelId === null) return
        const model = this.deps.models.find((candidate) => candidate.id === modelId)
        if (model === undefined) return
        const isInitial = current.titleUpdatedTurn === 0
        const exchanges = this.recentExchanges(sessionId, isInitial ? 1 : 3)
        if (exchanges.length === 0) return
        const prompt = isInitial ? TITLE_INITIAL_PROMPT : TITLE_UPDATE_PROMPT
        const input = buildTitleInput(isInitial ? null : current.title, exchanges)
        const settings = callSettings(model, { temperature: null, reasoningEffort: lowestAuxiliaryEffort(model.efforts) ?? null })
        const span = startSpan("ashe_agent.title_generation", { "ashe_agent.model": model.id })
        let output: Awaited<ReturnType<typeof runAuxiliaryCall>>
        try {
          output = await runAuxiliaryCall(
            this.deps.port,
            { model: model.id, settings, prompt, input, maxOutputTokens: SESSION_TITLE_MAX_OUTPUT_TOKENS },
            this.abort.signal,
          )
          endSpan(span)
        } catch (error) {
          endSpan(
            span,
            {},
            this.abort.signal.aborted || (error instanceof DOMException && error.name === "AbortError")
              ? "canceled"
              : "title_generation_failed",
          )
          throw error
        }
        if (this.stopping || this.abort.signal.aborted) return
        if ((this.epochs.get(sessionId) ?? 0) !== epoch) return
        const fresh = this.deps.store.getSession(sessionId)
        if (fresh === null || fresh.titleSource !== "auto") return
        const parsed = parseGeneratedTitle(output.text)
        if (parsed.kind === "keep") {
          this.deps.store.setSessionTitle(sessionId, fresh.title, "auto", completedTurns)
          return
        }
        if (parsed.kind === "title") {
          this.deps.commit(sessionId, (append) => {
            this.deps.store.setSessionTitle(sessionId, parsed.title, "auto", completedTurns)
            if (parsed.title !== fresh.title) {
              append({ type: "SESSION_TITLE_UPDATED", title: parsed.title, source: "auto" })
            }
          })
        }
      } catch {
        // Title generation is best-effort and never interrupts session execution.
      }
    })().finally(() => {
      this.generations.delete(sessionId)
    })
    this.generations.set(sessionId, task)
  }

  /** Aborts in-flight title generations and waits for them to settle before storage closes. */
  async stop(): Promise<void> {
    this.stopping = true
    this.abort.abort()
    await Promise.allSettled([...this.generations.values()])
  }
}
