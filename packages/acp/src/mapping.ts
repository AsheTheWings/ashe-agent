import {
  RequestError,
  type ContentBlock,
  type PermissionOption,
  type RequestPermissionResponse,
  type SessionUpdate,
  type ToolKind,
} from "@agentclientprotocol/sdk"
import type {
  PermissionActionArgs,
  PermissionAnswer,
  QuestionsActionArgs,
  SessionEvent,
} from "@ashe-agent/protocol"
import type { AcpBinaryAttachment } from "./port.ts"

export interface ConvertedPromptInput {
  readonly text: string
  readonly attachments: ReadonlyArray<AcpBinaryAttachment>
}

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "application/json": ".json",
}

const extensionForMime = (mimeType: string): string => MIME_EXTENSIONS[mimeType.toLowerCase()] ?? ".bin"

const decodeBase64Strict = (raw: string, label: string): Uint8Array => {
  const cleaned = raw.replace(/\s+/g, "")
  if (cleaned.length === 0 || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    throw RequestError.invalidParams({ field: label }, `${label} must be valid non-empty base64`)
  }
  return new Uint8Array(Buffer.from(cleaned, "base64"))
}

const fileNameFromUri = (uri: string | null | undefined, fallbackPrefix: string, mimeType: string, index: number): string => {
  if (typeof uri === "string" && uri.length > 0) {
    const clean = uri.split(/[?#]/, 1)[0] ?? ""
    const tail = clean.split(/[\\/]/).filter((part) => part.length > 0).pop()
    if (tail !== undefined && tail.length > 0 && !tail.endsWith(":")) return tail
  }
  return `${fallbackPrefix}-${index + 1}${extensionForMime(mimeType)}`
}

/**
 * Converts ACP v1 `ContentBlock[]` into AsheAgent user message text and binary
 * attachments. Rejects unsupported `audio` blocks and empty prompts.
 */
export const promptBlocksToInput = (blocks: ReadonlyArray<ContentBlock>): ConvertedPromptInput => {
  const parts: Array<string> = []
  const attachments: Array<AcpBinaryAttachment> = []

  blocks.forEach((block, index) => {
    switch (block.type) {
      case "text": {
        if (block.text.length > 0) parts.push(block.text)
        break
      }
      case "resource": {
        const res = block.resource
        if ("text" in res) {
          const header = res.mimeType ? ` uri="${res.uri}" mimeType="${res.mimeType}"` : ` uri="${res.uri}"`
          parts.push(`<resource${header}>\n${res.text}\n</resource>`)
        } else if ("blob" in res) {
          const mediaType = res.mimeType ?? "application/octet-stream"
          attachments.push({
            fileName: fileNameFromUri(res.uri, "resource", mediaType, index),
            mediaType,
            bytes: decodeBase64Strict(res.blob, `prompt[${index}].resource.blob`),
          })
        }
        break
      }
      case "resource_link": {
        const label = block.title ?? block.name
        const detail = block.description ? ` — ${block.description}` : ""
        parts.push(`[Resource: ${label} (${block.uri})${detail}]`)
        break
      }
      case "image": {
        attachments.push({
          fileName: fileNameFromUri(block.uri, "image", block.mimeType, index),
          mediaType: block.mimeType,
          bytes: decodeBase64Strict(block.data, `prompt[${index}].data`),
        })
        break
      }
      case "audio": {
        throw RequestError.invalidParams(
          { blockIndex: index, type: "audio" },
          "Audio content blocks are not supported by this agent",
        )
      }
    }
  })

  const text = parts.join("\n\n").trim()
  if (text.length === 0 && attachments.length === 0) {
    throw RequestError.invalidParams({ prompt: "empty" }, "Prompt must include non-empty text or an attachment")
  }
  return { text, attachments }
}

/** Maps an AsheAgent tool name to its ACP `ToolKind` category. */
export const toolKindForName = (toolName: string): ToolKind => {
  if (toolName === "file_read" || toolName === "session_list" || toolName === "db_list" || toolName === "db_schema") {
    return "read"
  }
  if (toolName === "file_patch") return "edit"
  if (toolName === "db_delete") return "delete"
  if (toolName === "web_search" || toolName === "db_query") return "search"
  if (toolName === "web_fetch") return "fetch"
  if (
    toolName === "shell_command" ||
    toolName === "shell_write_stdin" ||
    toolName === "execute" ||
    toolName === "db_execute"
  ) {
    return "execute"
  }
  if (toolName.startsWith("context_") || toolName === "skill") return "think"
  return "other"
}

const clipInline = (value: string, max = 80): string => {
  const oneLine = value.replace(/\s+/g, " ").trim()
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`
}

/** Parses accumulated tool argument deltas into structured JSON or a `{ raw }` wrapper. */
export const parseToolArgs = (raw: string): unknown => {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return {}
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    return { raw }
  }
}

/** Produces a concise ACP display title for a tool invocation. */
export const formatToolTitle = (toolName: string, rawInput: unknown): string => {
  if (typeof rawInput === "object" && rawInput !== null) {
    const rec = rawInput as Record<string, unknown>
    const pathDetail =
      typeof rec.path === "string"
        ? rec.path
        : Array.isArray(rec.path)
          ? rec.path.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).join(", ")
          : null
    const detail =
      typeof rec.cmd === "string"
        ? rec.cmd
        : pathDetail !== null && pathDetail.length > 0
          ? pathDetail
          : typeof rec.query === "string"
            ? rec.query
            : typeof rec.url === "string"
              ? rec.url
              : typeof rec.name === "string"
                ? rec.name
                : typeof rec.sql === "string"
                  ? rec.sql
                  : null
    if (detail !== null && detail.trim().length > 0) {
      return `${toolName}: ${clipInline(detail)}`
    }
  }
  return toolName
}

/** Renders a `questions.answer` action as readable text surfaced to an ACP client. */
export const formatQuestionsForMessage = (args: Partial<QuestionsActionArgs>): string => {
  const questions = args.questions ?? []
  if (questions.length === 0) return "The agent asked a clarifying question."
  const blocks: Array<string> = []
  if (typeof args.feedback === "string" && args.feedback.trim().length > 0) {
    blocks.push(args.feedback.trim())
  }
  for (const q of questions) {
    const lines = [`**${q.header}:** ${q.question}`]
    q.options.forEach((opt, idx) => {
      lines.push(`${idx + 1}. **${opt.label}** — ${opt.description}`)
    })
    blocks.push(lines.join("\n"))
  }
  return blocks.join("\n\n")
}

export const PERMISSION_OPTION_IDS = {
  once: "allow-once",
  always: "allow-always",
  reject: "reject-once",
} as const

/** Builds the standard ACP permission options for a `permission.decide` action. */
export const buildPermissionOptions = (args: Partial<PermissionActionArgs>): Array<PermissionOption> => {
  const label = args.permission ?? "operation"
  return [
    { optionId: PERMISSION_OPTION_IDS.once, name: `Allow ${label} once`, kind: "allow_once" },
    { optionId: PERMISSION_OPTION_IDS.always, name: `Always allow ${label}`, kind: "allow_always" },
    { optionId: PERMISSION_OPTION_IDS.reject, name: `Reject ${label}`, kind: "reject_once" },
  ]
}

/** Maps an ACP `RequestPermissionResponse` to AsheAgent's `PermissionAnswer`. */
export const mapPermissionOutcome = (response: RequestPermissionResponse): PermissionAnswer => {
  if (response.outcome.outcome !== "selected") return "reject"
  switch (response.outcome.optionId) {
    case PERMISSION_OPTION_IDS.once:
      return "once"
    case PERMISSION_OPTION_IDS.always:
      return "always"
    default:
      return "reject"
  }
}

export interface ToolStreamTracker {
  readonly names: Map<string, string>
  readonly argBuffers: Map<string, string>
  readonly announcedStart: Set<string>
  readonly announcedArgs: Set<string>
  readonly itemToCallId: Map<string, string>
  readonly streamedItems: Set<string>
}

export const createToolStreamTracker = (): ToolStreamTracker => ({
  names: new Map(),
  argBuffers: new Map(),
  announcedStart: new Set(),
  announcedArgs: new Set(),
  itemToCallId: new Map(),
  streamedItems: new Set(),
})

/**
 * Translates one AsheAgent Protocol v3 `SessionEvent` into zero or more ACP
 * `SessionUpdate` notifications. When `includeUserMessages` is true (used
 * during `session/load` replay), committed `user` items also emit
 * `user_message_chunk`.
 */
export const mapSessionEventToUpdates = (
  envelope: SessionEvent,
  tracker: ToolStreamTracker,
  opts: { readonly includeUserMessages?: boolean } = {},
): Array<SessionUpdate> => {
  const ev = envelope.event
  switch (ev.type) {
    case "ITEM_STARTED": {
      if (ev.item.kind === "assistant" || ev.item.kind === "reasoning") {
        tracker.streamedItems.add(ev.item.id)
        return []
      }
      if (ev.item.kind === "tool") {
        const toolCallId = ev.item.tool.providerCallId ?? ev.item.id
        tracker.itemToCallId.set(ev.item.id, toolCallId)
        tracker.names.set(toolCallId, ev.item.tool.name)
        tracker.argBuffers.set(toolCallId, "")
        tracker.announcedStart.add(toolCallId)
        return [
          {
            sessionUpdate: "tool_call",
            toolCallId,
            title: ev.item.tool.name,
            name: ev.item.tool.name,
            kind: toolKindForName(ev.item.tool.name),
            status: "pending",
          },
        ]
      }
      return []
    }
    case "ITEM_DELTA": {
      if (ev.delta.length === 0) return []
      if (ev.field === "text") {
        tracker.streamedItems.add(ev.itemId)
        return [
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: ev.delta },
            messageId: ev.itemId,
          },
        ]
      }
      if (ev.field === "reasoning") {
        tracker.streamedItems.add(ev.itemId)
        return [
          {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: ev.delta },
            messageId: ev.itemId,
          },
        ]
      }
      const toolCallId = tracker.itemToCallId.get(ev.itemId) ?? ev.itemId
      const prev = tracker.argBuffers.get(toolCallId) ?? ""
      tracker.argBuffers.set(toolCallId, prev + ev.delta)
      return []
    }
    case "TOOL_EXECUTION_STARTED": {
      if (tracker.announcedArgs.has(ev.toolCallId)) return []
      tracker.announcedArgs.add(ev.toolCallId)
      const toolName = tracker.names.get(ev.toolCallId) ?? "tool"
      const rawInput = parseToolArgs(tracker.argBuffers.get(ev.toolCallId) ?? "")
      return [
        {
          sessionUpdate: "tool_call_update",
          toolCallId: ev.toolCallId,
          title: formatToolTitle(toolName, rawInput),
          status: "in_progress",
          rawInput,
        },
      ]
    }
    case "ITEM_COMPLETED": {
      const item = ev.item
      if (item.kind === "user") {
        if (!opts.includeUserMessages) return []
        const text = item.parts
          .flatMap((part) => (part.kind === "text" ? [part.text] : []))
          .join("\n")
        if (text.length === 0) return []
        return [
          {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text },
            messageId: item.inputId ?? item.id,
          },
        ]
      }
      if (item.kind === "assistant") {
        const wasStreamed = tracker.streamedItems.delete(item.id)
        if (wasStreamed) return []
        const text = item.parts
          .flatMap((part) => (part.kind === "text" ? [part.text] : []))
          .join("")
        if (text.length === 0) return []
        return [
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
            messageId: item.id,
          },
        ]
      }
      if (item.kind === "reasoning") {
        const wasStreamed = tracker.streamedItems.delete(item.id)
        if (wasStreamed || item.text.length === 0) return []
        return [
          {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: item.text },
            messageId: item.id,
          },
        ]
      }
      if (item.kind === "tool") {
        const { tool } = item
        const toolCallId = tool.providerCallId ?? tool.id
        tracker.itemToCallId.set(item.id, toolCallId)
        tracker.names.set(toolCallId, tool.name)
        const updates: Array<SessionUpdate> = []
        if (tool.outcome === null) {
          if (!tracker.announcedStart.has(toolCallId)) {
            tracker.announcedStart.add(toolCallId)
            updates.push({
              sessionUpdate: "tool_call",
              toolCallId,
              title: tool.name,
              name: tool.name,
              kind: toolKindForName(tool.name),
              status: "pending",
            })
          }
          if (!tracker.announcedArgs.has(toolCallId)) {
            tracker.announcedArgs.add(toolCallId)
            const rawInput = tool.arguments.value ?? parseToolArgs(tracker.argBuffers.get(toolCallId) ?? "")
            updates.push({
              sessionUpdate: "tool_call_update",
              toolCallId,
              title: formatToolTitle(tool.name, rawInput),
              status: "in_progress",
              rawInput,
            })
          }
          return updates
        }
        const rawInput = tracker.announcedArgs.has(toolCallId)
          ? undefined
          : (tool.arguments.value ?? parseToolArgs(tracker.argBuffers.get(toolCallId) ?? ""))
        const text = (tool.result?.content ?? [])
          .map((part) => (part.kind === "text" ? part.text : `[media: ${part.name}]`))
          .join("\n")
        const status = tool.outcome === "success" ? "completed" : "failed"
        updates.push({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status,
          ...(rawInput === undefined ? {} : { title: formatToolTitle(tool.name, rawInput), rawInput }),
          content: [{ type: "content", content: { type: "text", text } }],
          rawOutput: { outcome: tool.outcome, content: text },
        })
        tracker.names.delete(toolCallId)
        tracker.argBuffers.delete(toolCallId)
        tracker.announcedStart.delete(toolCallId)
        tracker.announcedArgs.delete(toolCallId)
        tracker.itemToCallId.delete(item.id)
        return updates
      }
      return []
    }
    default:
      return []
  }
}
