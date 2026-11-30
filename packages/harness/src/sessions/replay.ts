import type { SessionEvent, SessionEventBody } from "@ashe-agent/protocol"

const isProvisionalCallEvent = (
  body: SessionEventBody,
): body is Extract<
  SessionEventBody,
  {
    readonly modelCallId: string
  }
> =>
  body.type === "MODEL_CALL_STARTED" ||
  body.type === "MODEL_CALL_DISCARDED" ||
  body.type === "TEXT_MESSAGE_START" ||
  body.type === "TEXT_MESSAGE_CONTENT" ||
  body.type === "TEXT_MESSAGE_END" ||
  body.type === "REASONING_START" ||
  body.type === "REASONING_MESSAGE_START" ||
  body.type === "REASONING_MESSAGE_CONTENT" ||
  body.type === "REASONING_MESSAGE_END" ||
  body.type === "REASONING_END" ||
  body.type === "TOOL_CALL_START" ||
  body.type === "TOOL_CALL_ARGS" ||
  body.type === "TOOL_CALL_END" ||
  body.type === "TOOL_EXECUTION_STARTED" ||
  body.type === "TOOL_CALL_RESULT" ||
  body.type === "PROGRAM_CALL_FINISHED"

const deltaKey = (body: SessionEventBody): string | null => {
  switch (body.type) {
    case "TEXT_MESSAGE_CONTENT":
      return `text:${body.modelCallId}:${body.messageId}`
    case "REASONING_MESSAGE_CONTENT":
      return `reasoning:${body.modelCallId}:${body.messageId}`
    case "TOOL_CALL_ARGS":
      return `tool:${body.modelCallId}:${body.toolCallId}`
    default:
      return null
  }
}

/**
 * Compacts persisted session events for fast inline replay while preserving
 * strictly ascending `seq` numbers, exact final projection state, and the
 * highest `seq` of the slice.
 */
export const compactReplayEvents = (events: ReadonlyArray<SessionEvent>): ReadonlyArray<SessionEvent> => {
  if (events.length === 0) return []

  const lastIndex = events.length - 1
  const startedCalls = new Set<string>()
  const whollyDiscardedCalls = new Set<string>()
  for (const { event } of events) {
    if (event.type === "MODEL_CALL_STARTED") startedCalls.add(event.modelCallId)
    else if (event.type === "MODEL_CALL_DISCARDED" && startedCalls.has(event.modelCallId)) {
      whollyDiscardedCalls.add(event.modelCallId)
    }
  }

  // Group delta chunks within each rewind segment so even interleaved parallel
  // tool-call or text/reasoning deltas collapse to one event at the final delta's seq.
  let segment = 0
  const deltaAccum = new Map<string, { readonly chunks: Array<string>; lastIdx: number }>()
  for (let i = 0; i < events.length; i++) {
    const body = events[i]!.event
    if (body.type === "SESSION_REWOUND") {
      segment++
      continue
    }
    if (isProvisionalCallEvent(body) && whollyDiscardedCalls.has(body.modelCallId)) {
      continue
    }
    const baseKey = deltaKey(body)
    if (baseKey === null) continue
    const key = `${segment}:${baseKey}`
    const existing = deltaAccum.get(key)
    const delta = (body as { readonly delta: string }).delta
    if (existing === undefined) {
      deltaAccum.set(key, { chunks: [delta], lastIdx: i })
    } else {
      existing.chunks.push(delta)
      existing.lastIdx = i
    }
  }

  const out: Array<SessionEvent> = []
  segment = 0
  for (let i = 0; i < events.length; i++) {
    const item = events[i]!
    const body = item.event
    if (body.type === "SESSION_REWOUND") {
      segment++
      out.push(item)
      continue
    }
    if (isProvisionalCallEvent(body) && whollyDiscardedCalls.has(body.modelCallId)) {
      // Keep the very last event if it is a discarded marker so the replayed lastSeq stays exact.
      if (i === lastIndex && body.type === "MODEL_CALL_DISCARDED") {
        out.push(item)
      }
      continue
    }
    const baseKey = deltaKey(body)
    if (baseKey !== null) {
      const key = `${segment}:${baseKey}`
      const entry = deltaAccum.get(key)
      if (entry === undefined || entry.lastIdx !== i) continue
      const combined = entry.chunks.length === 1 ? entry.chunks[0]! : entry.chunks.join("")
      out.push({
        ...item,
        event: { ...body, delta: combined } as SessionEventBody,
      })
      continue
    }
    out.push(item)
  }

  return out
}
