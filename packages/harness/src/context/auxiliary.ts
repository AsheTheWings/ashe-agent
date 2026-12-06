import { createHash } from "node:crypto"
import { HumanMessage } from "@langchain/core/messages"
import { estimateText } from "@ashe-agent/protocol"
import { block, escapeTags, userBlock } from "../agent/blocks.ts"
import type { ModelPort } from "../agent/model.ts"
import { renderTranscript, toolContentText } from "../agent/window.ts"
import type { CallSettings } from "../models/registry.ts"
import type { Item } from "../sessions/conversation.ts"
import { COMPACTION_MAX_TEXT_CHARS, HANDOFF_TOOL_OUTPUT_CLIP, RESEARCH_INPUT_CLIP } from "./constants.ts"
import { clipMiddle } from "./entries.ts"
import compactionText from "./prompts/compaction.md" with { type: "text" }
import handoffText from "./prompts/handoff.md" with { type: "text" }
import researchText from "./prompts/research.md" with { type: "text" }

/** A versioned prompt file's text and its revision: the first 12 hex digits of the text's SHA-256. */
export interface Prompt {
  readonly text: string
  readonly revision: string
}

const prompt = (text: string): Prompt => ({ text: text.trim(), revision: createHash("sha256").update(text.trim()).digest("hex").slice(0, 12) })

export const COMPACTION_PROMPT = prompt(compactionText)
export const RESEARCH_PROMPT = prompt(researchText)
export const HANDOFF_PROMPT = prompt(handoffText)

/** The tags an auxiliary call's input uses, escaped in the content placed in them. */
const inputTag = /<(\/?)(user|agent|primary_timeline|conversation|transcript|file|description|diff|content|created|deleted)\b/g

const escapeInput = (text: string) => text.replace(inputTag, "&lt;$1$2")

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const peerTagPattern = (peerIds: ReadonlyArray<string>): RegExp | null => {
  const unique = [...new Set(peerIds)].filter((id) => id !== "" && id !== "user" && id !== "agent" && id !== "none").sort((a, b) => b.length - a.length)
  return unique.length === 0 ? null : new RegExp(`<(\\/?)(${unique.map(escapeRegExp).join("|")})(?=[\\s>])`, "g")
}

const escapeCompactionContent = (text: string, peerPattern: RegExp | null) => {
  const base = escapeInput(text)
  return peerPattern === null ? base : base.replace(peerPattern, "&lt;$1$2")
}

const attribute = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")

/**
 * Runs one auxiliary call: `prompt` as the instructions and `input` as its
 * one user message, with no tools. Returns the reply's text and whether
 * the reply stopped at its output limit.
 */
export const auxiliaryCall = async (
  port: ModelPort,
  call: {
    readonly model: string
    readonly settings: CallSettings
    readonly prompt: Prompt
    readonly input: string
    readonly maxOutputTokens?: number
  },
  signal: AbortSignal,
): Promise<{ readonly text: string; readonly truncated: boolean }> => {
  let text = ""
  let truncated = false
  const stream = port.stream(
    {
      model: call.model,
      instructions: call.prompt.text,
      messages: [new HumanMessage(call.input)],
      tools: [],
      ...(call.maxOutputTokens === undefined ? {} : { maxOutputTokens: call.maxOutputTokens }),
      ...call.settings,
    },
    signal,
  )
  for await (const chunk of stream) {
    const parts = typeof chunk.content === "string" ? [{ type: "text", text: chunk.content }] : chunk.content
    for (const part of parts) if (part.type === "text" && typeof part.text === "string") text += part.text
    if ((chunk.response_metadata as { status?: unknown } | undefined)?.status === "incomplete") truncated = true
  }
  return { text: text.trim(), truncated }
}

/** One message a compaction call summarizes: human user, this session's agent, or a peer agent session. */
export type DialogueMessage =
  | { readonly kind: "user" | "agent"; readonly text: string }
  | { readonly kind: "peer"; readonly sessionId: string; readonly text: string }

/** A compaction call's input: the primary timeline, then the checkpoint window's dialogue messages in order. */
export const compactionInput = (timeline: ReadonlyArray<string>, messages: ReadonlyArray<DialogueMessage>) => {
  const peerPattern = peerTagPattern(messages.flatMap((message) => (message.kind === "peer" ? [message.sessionId] : [])))
  return [
    "<primary_timeline>",
    escapeCompactionContent(timeline.join("\n\n"), peerPattern),
    "</primary_timeline>",
    "<conversation>",
    ...messages.map((message) => {
      const tag = message.kind === "peer" ? message.sessionId : message.kind
      return `<${tag}>${escapeCompactionContent(message.text, peerPattern)}</${tag}>`
    }),
    "</conversation>",
  ].join("\n")
}

/**
 * Renders compacted dialogue blocks with harness-owned `<user>`, `<agent>`,
 * and `<agent session_id="...">` framing matching `renderTranscript`, escaping
 * reserved tags inside each block's inner content once.
 */
export const renderCompactedDialogue = (messages: ReadonlyArray<DialogueMessage>): string =>
  messages
    .map((message) => {
      const text = message.text.trim()
      if (message.kind === "user") return userBlock(text)
      if (message.kind === "peer") return block("agent", escapeTags(text), ` session_id="${attribute(message.sessionId)}"`)
      return block("agent", escapeTags(text))
    })
    .join("\n")

/** Result of parsing a compaction model reply. */
export type CompactedTranscriptResult =
  | { readonly ok: true; readonly kind: "none" }
  | { readonly ok: true; readonly kind: "blocks"; readonly blocks: ReadonlyArray<DialogueMessage>; readonly rendered: string }
  | { readonly ok: false; readonly error: string }

const stripMarkdownCode = (text: string) =>
  text.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*$/gm, "").replace(/`[^`\n]+`/g, "")

/**
 * Parses a compaction model's reply: either `<none/>`, or one or more `<user>`,
 * `<agent>`, and known peer `<session-id>` blocks with no stray text outside
 * blocks, normalized through `renderCompactedDialogue` within `maxChars`.
 */
export const parseCompactedTranscript = (
  raw: string,
  options?: { readonly peerSessionIds?: ReadonlySet<string>; readonly maxChars?: number },
): CompactedTranscriptResult => {
  const maxChars = options?.maxChars ?? COMPACTION_MAX_TEXT_CHARS
  const trimmed = raw.trim()
  if (trimmed === "") return { ok: false, error: "empty output" }
  if (/^<none\s*\/>$/.test(trimmed)) return { ok: true, kind: "none" }
  const peerIds = [...(options?.peerSessionIds ?? [])]
    .filter((id) => id !== "" && id !== "user" && id !== "agent" && id !== "none")
    .sort((a, b) => b.length - a.length)
  const tagNames = ["user", "agent", ...peerIds].map(escapeRegExp).join("|")
  const blockPattern = new RegExp(`<(${tagNames})>([\\s\\S]*?)<\\/\\1>`, "g")
  const nestedTagPattern = new RegExp(`<\\/?(?:${tagNames})(?=[\\s>])`)
  const blocks: Array<DialogueMessage> = []
  let position = 0
  let match: RegExpExecArray | null
  while ((match = blockPattern.exec(trimmed)) !== null) {
    const gap = trimmed.slice(position, match.index).trim()
    if (gap !== "") return { ok: false, error: "stray text outside dialogue blocks" }
    const tag = match[1]!
    const text = (match[2] ?? "").trim()
    if (text === "") return { ok: false, error: `empty <${tag}> block` }
    if (nestedTagPattern.test(stripMarkdownCode(text))) return { ok: false, error: `unescaped dialogue tag inside <${tag}> block` }
    if (tag === "user" || tag === "agent") blocks.push({ kind: tag, text })
    else blocks.push({ kind: "peer", sessionId: tag, text })
    position = blockPattern.lastIndex
  }
  if (trimmed.slice(position).trim() !== "") return { ok: false, error: "stray trailing text outside dialogue blocks" }
  if (blocks.length === 0) return { ok: false, error: "no dialogue blocks matched" }
  const rendered = renderCompactedDialogue(blocks)
  if (rendered.length > maxChars) return { ok: false, error: `compacted transcript exceeds ${maxChars} characters` }
  return { ok: true, kind: "blocks", blocks, rendered }
}

/**
 * A research call's input: the file's name, change, and description, its
 * diff from the baseline version or its full content when created, cut to
 * 16,000 characters from each end, and the other files created and deleted.
 */
export const researchInput = (file: {
  readonly name: string
  readonly change: "created" | "changed"
  readonly description: string
  readonly body: string
  readonly created: ReadonlyArray<string>
  readonly deleted: ReadonlyArray<string>
}) => {
  const tag = file.change === "created" ? "content" : "diff"
  return [
    `<file name="${attribute(file.name)}" change="${file.change}">`,
    `<description>${escapeInput(file.description)}</description>`,
    `<${tag}>${escapeInput(clipMiddle(file.body, RESEARCH_INPUT_CLIP))}</${tag}>`,
    "</file>",
    ...file.created.map((name) => `<created>${escapeInput(name)}</created>`),
    ...file.deleted.map((name) => `<deleted>${escapeInput(name)}</deleted>`),
  ].join("\n")
}

/** A handoff call's input: the primary timeline, then the transcript. */
export const handoffInput = (timeline: ReadonlyArray<string>, transcript: string) =>
  ["<primary_timeline>", escapeInput(timeline.join("\n\n")), "</primary_timeline>", "<transcript>", transcript, "</transcript>"].join("\n")

/** How far an exchange of a handoff transcript is shortened: not, tool outputs cut, tool outputs left out, user text only. */
type Level = 0 | 1 | 2 | 3

/** An exchange at a level; a cleared result keeps its placeholder at every level but the last. */
const atLevel = (items: ReadonlyArray<Item>, level: Level): ReadonlyArray<Item> => {
  if (level === 0) return items
  if (level === 3) return items.filter((item) => item.kind === "user")
  return items.map((item) => {
    if (item.kind !== "result" || item.cleared === true) return item
    return { ...item, content: level === 1 ? clipMiddle(toolContentText(item.content), HANDOFF_TOOL_OUTPUT_CLIP) : "[output left out]" }
  })
}

/**
 * A handoff transcript of `items` that fits `budget` estimated tokens, as
 * a transcript component renders them: whole, else shortened oldest
 * exchange first, an exchange starting at each user message, by levels:
 * tool outputs cut to 2,000 characters from each end, then left out, then
 * user text only. Null when it does not fit at the last level.
 */
export const handoffTranscript = (items: ReadonlyArray<Item>, budget: number): string | null => {
  const exchanges: Array<Array<Item>> = []
  for (const item of items) {
    if (exchanges.length === 0 || item.kind === "user") exchanges.push([])
    exchanges.at(-1)!.push(item)
  }
  const rendered = new Map<string, string>()
  const render = (index: number, level: Level) => {
    const key = `${index}:${level}`
    let text = rendered.get(key)
    if (text === undefined) {
      text = `${renderTranscript(atLevel(exchanges[index]!, level))}\n`
      rendered.set(key, text)
    }
    return text
  }
  const levels: Array<Level> = exchanges.map(() => 0)
  const fits = () => levels.reduce<number>((sum, level, index) => sum + estimateText(render(index, level)), 0) <= budget
  if (fits()) return levels.map((level, index) => render(index, level)).join("").trimEnd()
  for (const level of [1, 2, 3] as const) {
    for (let index = 0; index < exchanges.length; index += 1) {
      levels[index] = level
      if (fits()) return levels.map((value, at) => render(at, value)).join("").trimEnd()
    }
  }
  return null
}
