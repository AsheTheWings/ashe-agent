import {
  ErrorCode,
  type InputMode,
  type RetainedAttachmentRef,
  type SelectionPatch,
  type SemanticEntry,
  type Sender,
  type SessionSelection,
} from "@ashe-agent/protocol"
import type { Component } from "../context/components.ts"
import { SESSION_ID_LENGTH } from "../context/constants.ts"
import { ProtocolError } from "../server/websocket.ts"
import type { WaitingEntry } from "./conversation.ts"

export const notFound = (what: string) => new ProtocolError({ code: ErrorCode.notFound, message: `no ${what}` })
export const conflict = (message: string) => new ProtocolError({ code: ErrorCode.conflict, message })
export const invalid = (message: string) => new ProtocolError({ code: ErrorCode.invalidInput, message })
export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
export const senderOwner = (sender: Sender): string => {
  switch (sender.kind) {
    case "token":
      return `token:${sender.tokenId}`
    case "relay":
      return `remote:${sender.connectionName ?? "default"}:${sender.relayId}`
  }
}

const present = <A>(value: A | undefined) => (value === undefined ? { present: false } : { present: true, value })

/**
 * The durable identity of one submitted payload. Omitted selection fields
 * stay distinct from explicit nulls, and attachment order is significant.
 */
export const submissionFingerprint = (input: {
  readonly text: string
  readonly mode: InputMode | undefined
  readonly selection: SelectionPatch | undefined
  readonly attachments: ReadonlyArray<RetainedAttachmentRef> | undefined
}) =>
  new Bun.CryptoHasher("sha256")
    .update(
      JSON.stringify({
        text: input.text,
        mode: present(input.mode),
        attachments:
          input.attachments === undefined
            ? { present: false }
            : {
                present: true,
                items: input.attachments.map((attachment) => ({
                  attachmentId: attachment.attachmentId,
                  contentId: attachment.contentId,
                  representationId: attachment.representationId,
                  name: attachment.name,
                  mediaType: attachment.mediaType,
                  digest: attachment.digest,
                  ...(attachment.sourcePath === undefined ? {} : { sourcePath: attachment.sourcePath }),
                })),
              },
        selection:
          input.selection === undefined
            ? { present: false }
            : {
                present: true,
                title: present(input.selection.title),
                model:
                  input.selection.model === undefined
                    ? { present: false }
                    : {
                        present: true,
                        id: present(input.selection.model.id),
                        temperature: present(input.selection.model.temperature),
                        reasoningEffort: present(input.selection.model.reasoningEffort),
                      },
                maxCheckpointWindowSize: present(input.selection.maxCheckpointWindowSize),
              },
      }),
    )
    .digest("hex")

/** The identity of one owner history operation: its target, confirmation and requested changes. */
export const historyFingerprint = (
  action: "rewind" | "fork",
  runId: string | undefined,
  historyScope: string,
  changes: { readonly text?: string; readonly selection?: SelectionPatch },
) =>
  new Bun.CryptoHasher("sha256")
    .update(
      JSON.stringify({
        action,
        runId: runId ?? null,
        historyScope,
        text: present(changes.text),
        selection: present(changes.selection),
      }),
    )
    .digest("hex")

/** Bodies larger than this are returned by reference instead of inline in a page. */
export const SEMANTIC_INLINE_BODY_BYTES = 64 * 1024

export const omitEntryBody = (entry: SemanticEntry): SemanticEntry => {
  switch (entry.kind) {
    case "system-message":
      return { ...entry, content: { ...entry.content, text: "" } }
    case "developer-message":
      return { ...entry, components: entry.components.map((component) => ({ ...component, text: "" })) }
    case "user-message":
      return { ...entry, parts: [] }
    case "agent-message":
      return { ...entry, parts: [] }
    case "agent-thought":
      return { ...entry, text: "" }
    case "agent-tool":
      return {
        ...entry,
        tool: {
          ...entry.tool,
          arguments: { ...entry.tool.arguments, value: null },
          result:
            entry.tool.result === null
              ? null
              : { ...entry.tool.result, content: [], structured: null },
        },
      }
  }
}

export const turnOutcome = (status: string): "completed" | "failed" | "cancelled" | "interrupted" | null =>
  status === "running" ? null : status === "finished" ? "completed" : (status as "failed" | "cancelled" | "interrupted")

const SESSION_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"
/** The largest multiple of the alphabet's size below 256: bytes from it on are discarded, so each character is uniform. */
const SESSION_ID_BYTE_LIMIT = 256 - (256 % SESSION_ID_ALPHABET.length)

/** A random session id of `a-z` and `0-9` from a cryptographically secure source. */
export const randomSessionId = (): string => {
  let id = ""
  while (id.length < SESSION_ID_LENGTH) {
    for (const byte of crypto.getRandomValues(new Uint8Array(SESSION_ID_LENGTH * 2))) {
      if (byte < SESSION_ID_BYTE_LIMIT && id.length < SESSION_ID_LENGTH) id += SESSION_ID_ALPHABET[byte % SESSION_ID_ALPHABET.length]
    }
  }
  return id
}

export const wire = (component: Component) => ({ type: component.type, heading: component.heading, text: component.text })

export const effectiveSelection = (
  title: string,
  model: string | null,
  temperature: number | null,
  reasoningEffort: string | null,
  maxCheckpointWindowSize: number | null,
): SessionSelection => ({
  title,
  model: { id: model, temperature, reasoningEffort },
  maxCheckpointWindowSize,
})

export const coalesceSelectionPatch = (
  previous: SelectionPatch | undefined,
  incoming: SelectionPatch | undefined,
): SelectionPatch | undefined => {
  if (previous === undefined && incoming === undefined) return undefined
  if (incoming === undefined) return previous
  if (previous === undefined) return incoming
  const titleChanged = incoming.title !== undefined && incoming.title !== previous.title
  const baseModel = titleChanged ? undefined : previous.model
  const baseWindow = titleChanged ? undefined : previous.maxCheckpointWindowSize
  const modelChanged = incoming.model?.id !== undefined && incoming.model.id !== baseModel?.id
  const mergedModel =
    baseModel === undefined && incoming.model === undefined
      ? undefined
      : modelChanged
        ? { ...incoming.model }
        : {
            ...(baseModel ?? {}),
            ...(incoming.model ?? {}),
          }
  const mergedWindow =
    incoming.maxCheckpointWindowSize !== undefined
      ? incoming.maxCheckpointWindowSize
      : modelChanged
        ? undefined
        : baseWindow
  const mergedTitle = incoming.title !== undefined ? incoming.title : previous.title
  return {
    ...(mergedTitle === undefined ? {} : { title: mergedTitle }),
    ...(mergedModel === undefined ? {} : { model: mergedModel }),
    ...(mergedWindow === undefined ? {} : { maxCheckpointWindowSize: mergedWindow }),
  }
}

export const sameSelection = (a: SessionSelection, b: SessionSelection): boolean =>
  a.title === b.title &&
  a.model.id === b.model.id &&
  a.model.temperature === b.model.temperature &&
  a.model.reasoningEffort === b.model.reasoningEffort &&
  a.maxCheckpointWindowSize === b.maxCheckpointWindowSize

export const isContinuation = (entry: WaitingEntry) => entry.kind === "notification" && entry.trigger === "continuation"
export const isForkAttach = (entry: WaitingEntry) => entry.kind === "notification" && entry.trigger === "fork"
export const takeCause = (taken: ReadonlyArray<WaitingEntry>) =>
  isContinuation(taken[0]!) ? "continuation" : taken.some((entry) => entry.kind === "user") ? "user" : "notification"
export const isContextInput = (entry: WaitingEntry) => entry.kind === "notification" && entry.trigger === "context"
export const isIndependent = (entry: WaitingEntry) =>
  (entry.kind === "user" && entry.mode === "steer") || (entry.kind === "notification" && entry.trigger === "notification")
