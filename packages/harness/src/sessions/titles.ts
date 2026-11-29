import type { SessionTitleSource } from "@ashe-agent/protocol"
import type { Prompt } from "../context/auxiliary.ts"

export const SESSION_TITLE_MAX_CHARS = 60
export const SESSION_TITLE_MANUAL_MAX_CHARS = 120
export const SESSION_TITLE_MAX_OUTPUT_TOKENS = 64

const EXCHANGE_CHAR_LIMIT = 1_200

export const TITLE_INITIAL_PROMPT: Prompt = {
  revision: "session-title-initial@1",
  text: [
    "Write a concise 3 to 7 word title describing the main topic of this conversation.",
    "Return only the plain title text with no quotes, markdown, numbering, or trailing punctuation.",
  ].join("\n"),
}

export const TITLE_UPDATE_PROMPT: Prompt = {
  revision: "session-title-update@1",
  text: [
    "You are maintaining a concise 3 to 7 word session title.",
    "Given the current title and recent conversation turns, return exactly KEEP if the conversation is still on the same main topic.",
    "Only if the main topic has clearly shifted, return the new plain 3 to 7 word title with no quotes, markdown, numbering, or trailing punctuation.",
  ].join("\n"),
}

/** Derives an immediate fallback session title from the first user message. */
export const deriveBaseSessionTitle = (text: string): string | null => {
  const cleaned = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find((line) => line !== "")
  if (cleaned === undefined) return null
  const singleLine = cleaned.replace(/\s+/g, " ").trim()
  if (singleLine === "") return null
  if (singleLine.length <= SESSION_TITLE_MAX_CHARS) return singleLine
  const slice = singleLine.slice(0, SESSION_TITLE_MAX_CHARS)
  const space = slice.lastIndexOf(" ")
  const cut = space >= Math.floor(SESSION_TITLE_MAX_CHARS * 0.5) ? slice.slice(0, space) : slice
  return `${cut.trimEnd()}…`
}

/** Normalizes a manually supplied user or agent title; returns null when blank. */
export const normalizeManualTitle = (raw: string | null): string | null => {
  if (raw === null) return null
  const collapsed = raw.replace(/\s+/g, " ").trim()
  if (collapsed === "") return null
  return collapsed.length <= SESSION_TITLE_MANUAL_MAX_CHARS
    ? collapsed
    : collapsed.slice(0, SESSION_TITLE_MANUAL_MAX_CHARS).trimEnd()
}

/**
 * Parses an auxiliary LLM title response.
 * Returns `{ kind: "keep" }` when the model answered `KEEP`, `{ kind: "title", title }`
 * for a usable title, or `{ kind: "invalid" }` when the output is empty or unusable.
 */
export const parseGeneratedTitle = (
  raw: string,
): { readonly kind: "keep" } | { readonly kind: "title"; readonly title: string } | { readonly kind: "invalid" } => {
  const firstLine = raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "")
  if (firstLine === undefined) return { kind: "invalid" }
  const stripped = firstLine
    .replace(/^title\s*:\s*/i, "")
    .replace(/^[`"'“”‘’*#>\-\s]+/, "")
    .replace(/[`"'“”‘’*.\s]+$/, "")
    .replace(/\s+/g, " ")
    .trim()
  if (stripped === "") return { kind: "invalid" }
  if (stripped.toUpperCase() === "KEEP") return { kind: "keep" }
  const bounded =
    stripped.length <= SESSION_TITLE_MAX_CHARS
      ? stripped
      : `${stripped.slice(0, SESSION_TITLE_MAX_CHARS).trimEnd()}…`
  return { kind: "title", title: bounded }
}

/**
 * Continuous update cadence for auto-managed session titles:
 * turn 1 (initial LLM title), turn 4, turn 10, then every 10 turns.
 */
export const shouldGenerateSessionTitle = (
  completedTurns: number,
  titleSource: SessionTitleSource,
  lastUpdatedTurn: number,
): boolean => {
  if (titleSource !== "auto") return false
  if (completedTurns <= 0 || completedTurns <= lastUpdatedTurn) return false
  if (completedTurns === 1) return lastUpdatedTurn < 1
  if (completedTurns === 4) return lastUpdatedTurn < 4
  if (completedTurns === 10) return lastUpdatedTurn < 10
  return completedTurns > 10 && completedTurns - lastUpdatedTurn >= 10
}

const clip = (text: string): string => {
  const trimmed = text.trim()
  if (trimmed.length <= EXCHANGE_CHAR_LIMIT) return trimmed
  return `${trimmed.slice(0, EXCHANGE_CHAR_LIMIT).trimEnd()}…`
}

export interface TitleExchange {
  readonly user: string
  readonly assistant: string
}

/** Formats the auxiliary prompt input for either initial generation or topic-shift evaluation. */
export const buildTitleInput = (
  currentTitle: string | null,
  exchanges: ReadonlyArray<TitleExchange>,
): string => {
  const lines: Array<string> = []
  if (currentTitle !== null) {
    lines.push(`Current title: ${currentTitle}`, "")
  }
  for (const [index, exchange] of exchanges.entries()) {
    if (index > 0) lines.push("")
    if (exchange.user.trim() !== "") lines.push(`User: ${clip(exchange.user)}`)
    if (exchange.assistant.trim() !== "") lines.push(`Assistant: ${clip(exchange.assistant)}`)
  }
  return lines.join("\n")
}
