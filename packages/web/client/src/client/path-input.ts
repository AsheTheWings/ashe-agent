/*
 * Composer `@` completion token extraction, path insertion, and middle truncation
 * ported from Codex CLI (codex-rs/tui/src/bottom_pane/chat_composer/completion_target.rs,
 * chat_composer.rs, and file_search_popup.rs at b77175f92), plus host-path paste parsing.
 */

import type { PathCompletionItem } from "@ashe-agent/protocol"

export interface AtCompletionToken {
  /** Inclusive UTF-16 index of the leading `@`. */
  readonly start: number
  /** Exclusive UTF-16 end index of the token. */
  readonly end: number
  /** Text after `@` (without the leading `@`). */
  readonly query: string
}

const isWhitespace = (ch: string): boolean => /\s/.test(ch)
const isLineBreak = (ch: string): boolean => ch === "\n" || ch === "\r"

/**
 * Extracts the active `@token` around `cursor`, matching Codex CLI's boundary rules:
 * - `@` must start the input or follow whitespace (mid-word `@` such as emails is ignored).
 * - Line breaks end the token.
 * - Bare `@` returns `{ start, end, query: "" }` so the popup opens immediately.
 */
export const extractAtCompletionToken = (text: string, cursor: number): AtCompletionToken | null => {
  const safeCursor = Math.max(0, Math.min(cursor, text.length))

  // Walk backward from cursor to the start of the current whitespace-delimited token.
  let tokenStart = safeCursor
  while (tokenStart > 0) {
    const prev = text[tokenStart - 1]!
    if (isWhitespace(prev) || isLineBreak(prev)) break
    tokenStart -= 1
  }

  // Walk forward from cursor to the end of the token.
  let tokenEnd = safeCursor
  while (tokenEnd < text.length) {
    const ch = text[tokenEnd]!
    if (isWhitespace(ch) || isLineBreak(ch)) break
    tokenEnd += 1
  }

  if (tokenStart >= tokenEnd) return null
  if (text[tokenStart] !== "@") return null
  if (tokenStart > 0 && !isWhitespace(text[tokenStart - 1]!)) return null

  const query = text.slice(tokenStart + 1, tokenEnd)
  // Ignore already-quoted completed paths like `@"/path/with space.png"`.
  if (query.startsWith('"') && query.endsWith('"') && query.length >= 2) return null

  return { start: tokenStart, end: tokenEnd, query }
}

/**
 * Replaces `token` with `@<path>` (quoting whitespace paths as `@"<path>"`).
 * - `"drill"` (directory via Tab / click): omits trailing space so completion continues inside the directory.
 * - `"accept"` (file, or directory via Enter): adds a trailing space unless already followed by whitespace.
 */
export const applyAtCompletion = (
  text: string,
  token: Pick<AtCompletionToken, "start" | "end">,
  item: Pick<PathCompletionItem, "path" | "kind">,
  mode: "accept" | "drill",
): { readonly text: string; readonly cursor: number } => {
  const needsQuotes = /\s/.test(item.path) && !item.path.includes('"')
  const core = needsQuotes ? `@"${item.path}"` : `@${item.path}`
  const after = text.slice(token.end)
  const addSpace = mode === "accept" && (after === "" || !isWhitespace(after[0]!))
  const inserted = addSpace ? `${core} ` : core
  const nextText = `${text.slice(0, token.start)}${inserted}${after}`
  return {
    text: nextText,
    cursor: token.start + inserted.length,
  }
}

const EXTERNAL_SCHEME = /^(?:https?|mailto|tel|data|javascript|blob|ftp):/i

const unquoteSinglePath = (raw: string): { readonly value: string; readonly wasQuoted: boolean } => {
  const trimmed = raw.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return { value: trimmed.slice(1, -1), wasQuoted: true }
  }
  return { value: trimmed, wasQuoted: false }
}

const unescapeShellSpaces = (value: string): string => value.replace(/\\([ ()'"&;])/g, "$1")

const normalizePastedCandidate = (raw: string): string | null => {
  const { value: unquoted, wasQuoted } = unquoteSinglePath(raw)
  if (unquoted === "" || unquoted.includes("\0")) return null
  // Pasted paths starting with `@` stay as text references, never attachments.
  if (unquoted.startsWith("@")) return null
  if (/^file:\/\//i.test(unquoted)) return unquoted
  if (EXTERNAL_SCHEME.test(unquoted)) return null

  const hasShellEscapedSpace = /\\ /.test(unquoted)
  const normalized = !wasQuoted && hasShellEscapedSpace ? unescapeShellSpaces(unquoted) : unquoted

  // Reject unquoted multi-word prose sentences (unless shell-escaped or quoted).
  if (!wasQuoted && !hasShellEscapedSpace && /\s/.test(normalized)) return null

  const looksAbsolute = normalized.startsWith("/") || normalized === "~" || normalized.startsWith("~/")
  const looksRelativePath =
    normalized.startsWith("./") ||
    normalized.startsWith("../") ||
    normalized.includes("/") ||
    /^[^/\s]+\.[a-zA-Z0-9]{1,8}$/.test(normalized)

  if (!looksAbsolute && !looksRelativePath) return null
  if (normalized.endsWith("/")) return null
  return normalized
}

/**
 * Extracts candidate host or workspace file paths from pasted plain text.
 * Returns `null` when the paste starts with `@`, contains ordinary prose, or holds no path candidates.
 */
export const parsePastedHostPaths = (pastedText: string, maxPaths = 20): ReadonlyArray<string> | null => {
  const trimmed = pastedText.trim()
  if (trimmed === "" || trimmed.startsWith("@")) return null
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
  if (lines.length === 0 || lines.length > maxPaths) return null

  const paths: Array<string> = []
  for (const line of lines) {
    const candidate = normalizePastedCandidate(line)
    if (candidate === null) return null
    paths.push(candidate)
  }
  return paths
}

/**
 * Middle-truncates long paths while keeping the distinguishing filename visible
 * and adjusting highlight indices to the truncated string (ported from Codex's file_search_popup).
 */
export const truncatePathMiddle = (
  path: string,
  maxChars: number,
  indices: ReadonlyArray<number>,
): { readonly text: string; readonly indices: ReadonlyArray<number> } => {
  const chars = Array.from(path)
  if (chars.length <= maxChars || maxChars < 8) {
    return { text: path, indices }
  }

  const trailingSlash = path.endsWith("/")
  const withoutTrailing = trailingSlash ? chars.slice(0, -1) : chars
  const lastSlash = withoutTrailing.lastIndexOf("/")
  const tailLen = lastSlash >= 0 ? chars.length - lastSlash : Math.min(Math.floor(maxChars * 0.6), chars.length)
  const ellipsis = "…"

  if (tailLen + 2 >= maxChars) {
    const keepTail = maxChars - 1
    const dropped = chars.length - keepTail
    return {
      text: `${ellipsis}${chars.slice(dropped).join("")}`,
      indices: indices.flatMap((idx) => (idx >= dropped ? [idx - dropped + 1] : [])),
    }
  }

  const headLen = Math.max(1, maxChars - tailLen - 1)
  const tailStart = chars.length - tailLen
  const removed = tailStart - headLen
  return {
    text: `${chars.slice(0, headLen).join("")}${ellipsis}${chars.slice(tailStart).join("")}`,
    indices: indices.flatMap((idx) => {
      if (idx < headLen) return [idx]
      if (idx >= tailStart) return [idx - removed + 1]
      return []
    }),
  }
}
