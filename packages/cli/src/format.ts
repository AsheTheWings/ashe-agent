import type {
  ApprovalGrant,
  Model,
  PendingActionObservation,
  SessionEvent,
  SessionObservation,
  SessionSummary,
  SessionTimelines,
  Title,
} from "@ashe-agent/protocol"

export const clip = (text: string, max = 200): string => {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length <= max ? flat : `${flat.slice(0, max)}… (${text.length}c)`
}

export const formatSessions = (sessions: ReadonlyArray<SessionSummary>): string => {
  if (sessions.length === 0) return "No sessions."
  return sessions
    .map((s) => {
      const model = s.selection.model.id ?? "(none)"
      const maxWin = s.selection.maxCheckpointWindowSize ?? "default"
      const label = s.title ?? "(untitled)"
      return `${s.id}  ${s.activity.padEnd(7)}  seq=${String(s.lastSeq).padStart(5)}  model=${model}  maxWin=${maxWin}  ${label}`
    })
    .join("\n")
}

export const formatModels = (models: ReadonlyArray<Model>, defaultModel: string): string =>
  models
    .map((m) => {
      const mark = m.id === defaultModel ? "*" : " "
      const efforts = m.reasoningEfforts.length > 0 ? `efforts=[${m.reasoningEfforts.join(",")}]` : "no-reasoning"
      return `${mark} ${m.id}  ctx=${m.contextLimit}  maxWin=${m.maxCheckpointWindowSize}  ${efforts}`
    })
    .join("\n")

export const formatTitles = (titles: ReadonlyArray<Title>, defaultTitle: string | null): string => {
  if (titles.length === 0) return "No configured titles."
  return titles
    .map((t) => {
      const mark = t.key === defaultTitle ? "*" : " "
      const desc = t.description ?? `(${t.titleFile.state})`
      return `${mark} ${t.key}  ${t.title}  ${clip(desc, 120)}`
    })
    .join("\n")
}

export const formatPendingAction = (action: PendingActionObservation): string => {
  const args = action.arguments as Record<string, unknown>
  if (action.name === "permission.decide") {
    const subjects = Array.isArray(args.subjects) ? args.subjects.join(", ") : ""
    return `${action.actionId}  permission.decide  permission=${String(args.permission ?? "")}  subjects=[${clip(subjects, 120)}]`
  }
  if (action.name === "questions.answer") {
    const qs = Array.isArray(args.questions) ? (args.questions as Array<{ id?: string; header?: string; question?: string }>) : []
    const summary = qs.map((q) => `${q.id ?? "?"}: ${q.question ?? q.header ?? ""}`).join(" | ")
    return `${action.actionId}  questions.answer  questions=[${clip(summary, 160)}]`
  }
  return `${action.actionId}  ${action.name}  ${clip(JSON.stringify(action.arguments), 160)}`
}

const formatUsageLine = (usage: SessionObservation["providerUsage"]): string => {
  const cachePct =
    usage.cachedTokens !== null && usage.cacheMeasuredInputTokens !== null && usage.cacheMeasuredInputTokens > 0
      ? ` (${Math.min(100, Math.max(0, Math.round((usage.cachedTokens / usage.cacheMeasuredInputTokens) * 100)))}%)`
      : ""
  const parts = [
    `in=${usage.inputTokens ?? 0}`,
    `cached=${usage.cachedTokens ?? 0}${cachePct}`,
    `out=${usage.outputTokens ?? 0}`,
    `reasoning=${usage.reasoningTokens ?? 0}`,
    `calls=${usage.modelCalls}`,
  ]
  if (usage.rewindCount > 0) parts.push(`rewinds=${usage.rewindCount}`)
  return `usage:    ${parts.join("  ")}`
}

export const formatObservation = (obs: SessionObservation): string => {
  const lines = [
    `session:  ${obs.sessionId}`,
    `activity: ${obs.execution.activity}  workflow=${obs.execution.activeWorkflow}  cursor=${obs.cursor}`,
    `model:    ${obs.selection.model.id ?? "(none)"}  effort=${obs.selection.model.reasoningEffort ?? "default"}  title=${obs.selection.title}`,
    `window:   #${obs.checkpointWindow.position}  size=${obs.checkpointWindow.checkpointWindowSize}/${obs.checkpointWindow.maxCheckpointWindowSize ?? "?"} (reserve ${obs.checkpointWindow.reserve})`,
    formatUsageLine(obs.providerUsage),
    `pending:  inputs=${obs.pending.length}  actions=${obs.pendingActions.length}  canRetry=${obs.execution.canRetry}  canFork=${obs.execution.canFork}  canRewind=${obs.execution.canRewind}`,
  ]
  if (obs.pendingActions.length > 0) {
    lines.push("pending actions:")
    for (const action of obs.pendingActions) lines.push(`  ${formatPendingAction(action)}`)
  }
  return lines.join("\n")
}

export const formatTimelines = (tl: SessionTimelines): string => {
  const lines = [`checkpoint window: #${tl.currentCheckpointWindowPosition}  trimmedOpen=${tl.trimmedOpenCount}`]
  if (tl.secondaryTimelines.length > 0) {
    lines.push("secondary timelines:")
    for (const sec of tl.secondaryTimelines) lines.push(`  ${sec.path}: ${sec.description}`)
  }
  if (tl.primaryTimeline.length === 0) {
    lines.push("primary timeline: (empty)")
  } else {
    lines.push(`primary timeline (${tl.primaryTimeline.length} entries):`)
    for (const entry of tl.primaryTimeline) {
      const resolved = entry.resolvedBy === null ? "" : ` (resolved by #${entry.resolvedBy})`
      lines.push(`  #${entry.number} [w${entry.checkpointWindowPosition}] ${entry.kind}${resolved}: ${clip(entry.rendered, 180)}`)
    }
  }
  return lines.join("\n")
}

export const formatGrants = (grants: ReadonlyArray<ApprovalGrant>): string => {
  if (grants.length === 0) return "No persisted grants."
  return grants
    .map((g) => `#${g.position}  title=${g.title}  permission=${g.permission}  pattern=${g.pattern}`)
    .join("\n")
}

export const formatEventLine = (envelope: SessionEvent): string | null => {
  const ts = new Date(envelope.timestamp).toISOString().slice(11, 23)
  const e = envelope.event
  switch (e.type) {
    case "SESSION_CREATED":
      return `[${ts}] #${envelope.seq} SESSION_CREATED model=${e.selection.model.id ?? "none"} maxWin=${e.selection.maxCheckpointWindowSize ?? "default"}`
    case "CHECKPOINT_WINDOW_SEEDED":
      return `[${ts}] #${envelope.seq} CHECKPOINT_WINDOW_SEEDED win=${e.checkpointWindow} comps=[${e.components.map((c) => c.heading).join(", ")}]`
    case "TURN_STARTED":
      return `[${ts}] #${envelope.seq} TURN_STARTED run=${e.runId.slice(0, 8)} cause=${e.cause}`
    case "TURN_FINISHED":
      return `[${ts}] #${envelope.seq} TURN_FINISHED run=${e.runId.slice(0, 8)} outcome=${e.outcome.type}`
    case "TURN_ERROR":
      return `[${ts}] #${envelope.seq} TURN_ERROR run=${e.runId.slice(0, 8)} code=${e.code ?? ""} msg=${e.message}`
    case "TURN_INTERRUPTED":
      return `[${ts}] #${envelope.seq} TURN_INTERRUPTED run=${e.runId.slice(0, 8)}`
    case "ITEM_STARTED":
      if (e.item.kind === "tool") {
        return `[${ts}] #${envelope.seq} TOOL_CALL ${e.item.tool.name} (${e.item.tool.providerCallId ?? e.item.id})`
      }
      return null
    case "ITEM_DELTA":
      if (e.field === "text") return `[${ts}] #${envelope.seq} TEXT ${clip(e.delta, 180)}`
      return null
    case "ITEM_COMPLETED": {
      if (e.item.kind === "user") {
        const text = e.item.parts
          .flatMap((part) => (part.kind === "text" ? [part.text] : []))
          .join("\n")
        return `[${ts}] #${envelope.seq} USER ${clip(text, 160)}`
      }
      if (e.item.kind === "tool") {
        if (e.item.tool.outcome === null) {
          return `[${ts}] #${envelope.seq} TOOL_CALL ${e.item.tool.name} (${e.item.tool.providerCallId ?? e.item.id})`
        }
        const content = (e.item.tool.result?.content ?? [])
          .map((part) => (part.kind === "text" ? part.text : `[media: ${part.name}]`))
          .join("\n")
        return `[${ts}] #${envelope.seq} TOOL_RESULT outcome=${e.item.tool.outcome}: ${clip(content, 160)}`
      }
      return null
    }
    case "TIMELINE_ENTRY":
      return `[${ts}] #${envelope.seq} TIMELINE #${e.entry.number} [${e.entry.kind.toUpperCase()}] ${clip(JSON.stringify(e.entry.fields), 160)}`
    case "WORKFLOW_STARTED":
      return `[${ts}] #${envelope.seq} WORKFLOW_STARTED ${e.workflow} trigger=${e.trigger}`
    case "CHECKPOINT_WINDOW_FAILED":
      return `[${ts}] #${envelope.seq} CHECKPOINT_WINDOW_FAILED ${e.message}`
    case "TOOL_RESULTS_CLEARED":
      return `[${ts}] #${envelope.seq} TOOL_RESULTS_CLEARED attempt=${e.attempt} tokensFreed=${e.tokensFreed}`
    case "VALIDATION_FAILED":
      return `[${ts}] #${envelope.seq} VALIDATION_FAILED attempt=${e.attempt} violations=${e.violations.length}`
    case "PERMISSION_REQUESTED":
      return `[${ts}] #${envelope.seq} PERMISSION_REQUESTED ${e.permission} subjects=[${clip(e.subjects.join(", "), 120)}]`
    case "PERMISSION_RESOLVED":
      return `[${ts}] #${envelope.seq} PERMISSION_RESOLVED answer=${e.answer}`
    case "QUESTIONS_ASKED":
      return `[${ts}] #${envelope.seq} QUESTIONS_ASKED count=${e.questions.length}`
    case "QUESTIONS_ANSWERED":
      return `[${ts}] #${envelope.seq} QUESTIONS_ANSWERED count=${e.answers.length}`
    case "ACTION_ASSIGNED":
      return `[${ts}] #${envelope.seq} ACTION_ASSIGNED ${e.name} actionId=${e.actionId}`
    case "ACTION_SETTLED":
      return `[${ts}] #${envelope.seq} ACTION_SETTLED ${e.name} actionId=${e.actionId} outcome=${e.outcome}`
    default:
      return null
  }
}
