import type { SemanticEntry } from "@ashe-agent/protocol"
import { cn } from "cn"
import { Badge } from "@/components/ui/badge.tsx"
import { sessionPath } from "@/shared/routes.ts"

type SemanticToolEntry = Extract<SemanticEntry, { kind: "agent-tool" }>

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

const asString = (value: unknown): string | null => (typeof value === "string" ? value : null)

const resultTextOf = (entry: SemanticToolEntry): string => {
  if (entry.tool.result === null) return ""
  return entry.tool.result.content
    .map((part) => (part.kind === "text" ? part.text : `[${part.name} ${part.content.mediaType}]`))
    .join("\n")
}

const parseJsonResult = (entry: SemanticToolEntry): Record<string, unknown> | null => {
  if (entry.tool.result?.structured !== null && entry.tool.result?.structured !== undefined) {
    const val = entry.tool.result.structured.value
    if (val !== null && typeof val === "object" && !Array.isArray(val)) return val as Record<string, unknown>
  }
  const text = resultTextOf(entry).trim()
  if (!text.startsWith("{")) return null
  try {
    const parsed = JSON.parse(text) as unknown
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

interface ParsedDiffLine {
  readonly kind: "add" | "del" | "context" | "hunk"
  readonly oldNum: number | null
  readonly newNum: number | null
  readonly text: string
}

interface ParsedPatchFile {
  readonly action: "Edited" | "Added" | "Deleted"
  readonly path: string
  readonly added: number
  readonly removed: number
  readonly lines: ReadonlyArray<ParsedDiffLine>
}

const parseV4aPatch = (patch: string): ReadonlyArray<ParsedPatchFile> => {
  const rawLines = patch.replace(/\r\n/g, "\n").split("\n")
  const files: Array<ParsedPatchFile> = []
  let current: {
    action: "Edited" | "Added" | "Deleted"
    path: string
    added: number
    removed: number
    lines: Array<ParsedDiffLine>
    oldLine: number | null
    newLine: number | null
  } | null = null

  const flush = () => {
    if (current !== null) {
      files.push({
        action: current.action,
        path: current.path,
        added: current.added,
        removed: current.removed,
        lines: current.lines,
      })
      current = null
    }
  }

  for (const line of rawLines) {
    if (line.startsWith("*** Begin Patch") || line.startsWith("*** End Patch") || line === "*** End of File") {
      continue
    }
    const updateMatch = /^\*\*\* Update File: (.+)$/.exec(line)
    if (updateMatch !== null) {
      flush()
      current = { action: "Edited", path: updateMatch[1]!.trim(), added: 0, removed: 0, lines: [], oldLine: null, newLine: null }
      continue
    }
    const addMatch = /^\*\*\* Add File: (.+)$/.exec(line)
    if (addMatch !== null) {
      flush()
      current = { action: "Added", path: addMatch[1]!.trim(), added: 0, removed: 0, lines: [], oldLine: null, newLine: 1 }
      continue
    }
    const delMatch = /^\*\*\* Delete File: (.+)$/.exec(line)
    if (delMatch !== null) {
      flush()
      current = { action: "Deleted", path: delMatch[1]!.trim(), added: 0, removed: 0, lines: [], oldLine: 1, newLine: null }
      continue
    }
    const moveMatch = /^\*\*\* Move to: (.+)$/.exec(line)
    if (moveMatch !== null && current !== null) {
      current.path = `${current.path} → ${moveMatch[1]!.trim()}`
      continue
    }
    if (current === null) continue
    if (line.startsWith("@@")) {
      const unified = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/.exec(line)
      if (unified !== null) {
        current.oldLine = Number(unified[1])
        current.newLine = Number(unified[2])
        const ctx = unified[3]?.trim() ?? ""
        if (ctx !== "") current.lines.push({ kind: "hunk", oldNum: null, newNum: null, text: ctx })
      } else {
        current.oldLine = null
        current.newLine = null
        const ctx = line.slice(2).trim()
        if (ctx !== "") current.lines.push({ kind: "hunk", oldNum: null, newNum: null, text: ctx })
      }
      continue
    }
    if (line.startsWith("+")) {
      current.added += 1
      const num = current.newLine
      if (current.newLine !== null) current.newLine += 1
      current.lines.push({ kind: "add", oldNum: null, newNum: num, text: line.slice(1) })
    } else if (line.startsWith("-")) {
      current.removed += 1
      const num = current.oldLine
      if (current.oldLine !== null) current.oldLine += 1
      current.lines.push({ kind: "del", oldNum: num, newNum: null, text: line.slice(1) })
    } else if (line.startsWith(" ") || line === "") {
      const oldNum = current.oldLine
      const newNum = current.newLine
      if (current.oldLine !== null) current.oldLine += 1
      if (current.newLine !== null) current.newLine += 1
      current.lines.push({ kind: "context", oldNum, newNum, text: line.startsWith(" ") ? line.slice(1) : "" })
    }
  }
  flush()
  return files
}

const SessionIdLink = ({
  sessionId,
  onOpenSession,
}: {
  readonly sessionId: string
  readonly onOpenSession?: ((sessionId: string) => void) | undefined
}) =>
  onOpenSession !== undefined ? (
    <a
      href={sessionPath(sessionId)}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        onOpenSession(sessionId)
      }}
      className="text-brand font-mono hover:underline"
    >
      {sessionId}
    </a>
  ) : (
    <code className="font-mono text-foreground">{sessionId}</code>
  )

const CodexBullet = ({
  verb,
  target,
  extra,
}: {
  readonly verb: string
  readonly target?: React.ReactNode
  readonly extra?: React.ReactNode
}) => (
  <div className="flex flex-wrap items-baseline gap-1.5 font-mono text-[12.5px] leading-5">
    <span className="text-muted-foreground select-none" aria-hidden="true">•</span>
    <span className="font-semibold text-foreground">{verb}</span>
    {target !== undefined && <span className="min-w-0 break-all text-foreground/90">{target}</span>}
    {extra}
  </div>
)

const CodexTreeOutput = ({ text, maxLines = 18 }: { readonly text: string; readonly maxLines?: number }) => {
  const trimmed = text.trimEnd()
  if (trimmed === "") return null
  const lines = trimmed.split("\n")
  const clipped = lines.length > maxLines
  const shown = clipped ? `${lines.slice(0, maxLines).join("\n")}\n… (${lines.length - maxLines} more lines)` : trimmed
  return (
    <div className="mt-1 flex items-start gap-2 ps-1 font-mono text-[12px] leading-[1.45]">
      <span className="text-muted-foreground/70 select-none" aria-hidden="true">└</span>
      <pre className="scrollbar-compact max-h-64 min-w-0 flex-1 overflow-auto whitespace-pre-wrap break-words text-foreground/85">
        {shown}
      </pre>
    </div>
  )
}

const FilePatchRenderer = ({ entry }: { readonly entry: SemanticToolEntry }) => {
  const args = asRecord(entry.tool.arguments.value)
  const patch = asString(args.patch) ?? ""
  const files = parseV4aPatch(patch)
  const failed = entry.tool.outcome !== "success" && entry.tool.outcome !== null
  const resultText = resultTextOf(entry)

  if (files.length === 0) {
    return (
      <div className="flex flex-col gap-1">
        <CodexBullet verb="Patched" target="files" />
        <CodexTreeOutput text={resultText || patch} />
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-3" data-slot="codex-file-patch">
      {files.map((file, fileIdx) => {
        const hasLineNumbers = file.lines.some((line) => line.oldNum !== null || line.newNum !== null)
        return (
          <div key={`${file.path}:${fileIdx}`} className="flex flex-col gap-1">
            <CodexBullet
              verb={file.action}
              target={file.path}
              extra={
                <span className="text-[12px] font-medium tabular-nums">
                  (
                  <span className="text-emerald-600 dark:text-emerald-400">+{file.added}</span>
                  {" "}
                  <span className="text-rose-600 dark:text-rose-400">-{file.removed}</span>
                  )
                </span>
              }
            />
            {file.lines.length > 0 && (
              <div className="scrollbar-compact max-h-96 overflow-auto rounded-md border border-border/50 bg-muted/20 font-mono text-[12px] leading-[1.45]">
                {file.lines.map((line, lineIdx) => {
                  if (line.kind === "hunk") {
                    return (
                      <div
                        key={lineIdx}
                        className="text-muted-foreground/80 border-y border-border/40 bg-muted/40 px-3 py-0.5 text-[11px] first:border-t-0"
                      >
                        @@ {line.text}
                      </div>
                    )
                  }
                  const num = line.kind === "del" ? line.oldNum : line.newNum ?? line.oldNum
                  return (
                    <div
                      key={lineIdx}
                      className={cn(
                        "flex min-w-fit whitespace-pre px-2",
                        line.kind === "add" && "bg-emerald-500/15 text-foreground dark:bg-emerald-500/20",
                        line.kind === "del" && "bg-rose-500/15 text-foreground dark:bg-rose-500/20",
                        line.kind === "context" && "text-foreground/80",
                      )}
                    >
                      {hasLineNumbers && (
                        <span className="text-muted-foreground/65 w-10 shrink-0 pe-2 text-right select-none tabular-nums">
                          {num ?? ""}
                        </span>
                      )}
                      <span
                        className={cn(
                          "w-4 shrink-0 text-center select-none",
                          line.kind === "add" && "text-emerald-600 dark:text-emerald-400",
                          line.kind === "del" && "text-rose-600 dark:text-rose-400",
                          line.kind === "context" && "text-muted-foreground/40",
                        )}
                      >
                        {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
                      </span>
                      <span className="flex-1">{line.text}</span>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )
      })}
      {failed && resultText.trim() !== "" && (
        <p className="text-destructive font-mono text-xs">{resultText.trim()}</p>
      )}
    </div>
  )
}

const ShellRenderer = ({ entry }: { readonly entry: SemanticToolEntry }) => {
  const args = asRecord(entry.tool.arguments.value)
  const isStdin = entry.tool.name === "shell_write_stdin"
  const cmd = asString(args.cmd)
  const chars = asString(args.chars)
  const pid = typeof args.process_id === "number" ? args.process_id : null
  const resultText = resultTextOf(entry)

  return (
    <div className="flex flex-col gap-0.5" data-slot="codex-shell">
      <CodexBullet
        verb={isStdin ? "Wrote stdin" : "Ran"}
        target={
          isStdin
            ? `process #${pid ?? "?"}${chars ? ` (${JSON.stringify(chars.slice(0, 60))})` : ""}`
            : (cmd ?? "(command)")
        }
        extra={
          entry.tool.outcome !== null && entry.tool.outcome !== "success" ? (
            <Badge variant="destructive" className="text-[10px]">
              {entry.tool.outcome}
            </Badge>
          ) : null
        }
      />
      <CodexTreeOutput text={resultText} />
    </div>
  )
}

const FileReadRenderer = ({ entry }: { readonly entry: SemanticToolEntry }) => {
  const args = asRecord(entry.tool.arguments.value)
  const path = asString(args.path) ?? "(file)"
  const offset = typeof args.offset === "number" ? args.offset : null
  const limit = typeof args.limit === "number" ? args.limit : null
  const range =
    offset !== null || limit !== null
      ? `(${offset !== null ? `from ${offset}` : "start"}${limit !== null ? `, ${limit} lines` : ""})`
      : null
  return (
    <div className="flex flex-col gap-0.5" data-slot="codex-file-read">
      <CodexBullet
        verb="Read"
        target={path}
        extra={range !== null ? <span className="text-muted-foreground text-xs">{range}</span> : null}
      />
      <CodexTreeOutput text={resultTextOf(entry)} maxLines={14} />
    </div>
  )
}

const ExecuteRenderer = ({ entry }: { readonly entry: SemanticToolEntry }) => {
  const args = asRecord(entry.tool.arguments.value)
  const code = asString(args.code) ?? ""
  const resultText = resultTextOf(entry)
  return (
    <div className="flex flex-col gap-1.5" data-slot="codex-execute">
      <CodexBullet verb="Executed" target="code-mode script" />
      {code.trim() !== "" && (
        <pre className="scrollbar-compact bg-muted/35 max-h-48 overflow-auto rounded-md border border-border/50 px-3 py-2 font-mono text-[12px] leading-[1.45] text-foreground/90">
          {code.trim()}
        </pre>
      )}
      <CodexTreeOutput text={resultText} maxLines={14} />
    </div>
  )
}

const WebRenderer = ({ entry }: { readonly entry: SemanticToolEntry }) => {
  const args = asRecord(entry.tool.arguments.value)
  if (entry.tool.name === "web_search") {
    const query = asString(args.query) ?? ""
    return (
      <div className="flex flex-col gap-0.5">
        <CodexBullet verb="Searched" target={query !== "" ? `"${query}"` : "web"} />
        <CodexTreeOutput text={resultTextOf(entry)} maxLines={12} />
      </div>
    )
  }
  const urls = Array.isArray(args.urls) ? args.urls.filter((u): u is string => typeof u === "string") : []
  return (
    <div className="flex flex-col gap-0.5">
      <CodexBullet verb="Fetched" target={urls.join(", ") || "URL"} />
      <CodexTreeOutput text={resultTextOf(entry)} maxLines={12} />
    </div>
  )
}

const SkillRenderer = ({ entry }: { readonly entry: SemanticToolEntry }) => {
  const args = asRecord(entry.tool.arguments.value)
  const name = asString(args.name) ?? "(skill)"
  return (
    <div className="flex flex-col gap-0.5">
      <CodexBullet verb="Loaded skill" target={name} />
      <CodexTreeOutput text={resultTextOf(entry)} maxLines={10} />
    </div>
  )
}

const SessionToolRenderer = ({
  entry,
  onOpenSession,
}: {
  readonly entry: SemanticToolEntry
  readonly onOpenSession?: ((sessionId: string) => void) | undefined
}) => {
  const args = asRecord(entry.tool.arguments.value)
  const res = parseJsonResult(entry)
  const name = entry.tool.name

  if (name === "session_message") {
    const targetId = asString(res?.sessionId) ?? asString(args.sessionId)
    const created = res?.created === true
    const text = asString(args.text) ?? ""
    const subObj = asRecord(args.subscribe)
    const subscribed = args.subscribe !== undefined
    const intermediate = subObj.intermediateMessages === true
    return (
      <div className="flex flex-col gap-0.5">
        <CodexBullet
          verb={created ? "Messaged new session" : "Messaged"}
          target={targetId !== null ? <SessionIdLink sessionId={targetId} onOpenSession={onOpenSession} /> : "new session"}
          extra={
            subscribed ? (
              <Badge variant="secondary" className="text-[10px]">
                {intermediate ? "subscribed · intermediate + final" : "subscribed"}
              </Badge>
            ) : null
          }
        />
        {text !== "" && <CodexTreeOutput text={text} maxLines={8} />}
      </div>
    )
  }

  if (name === "session_fork") {
    const branchId = asString(res?.sessionId)
    return (
      <CodexBullet
        verb="Forked session"
        target={branchId !== null ? <SessionIdLink sessionId={branchId} onOpenSession={onOpenSession} /> : "branch"}
      />
    )
  }

  if (name === "session_subscription") {
    const action = asString(args.action) ?? (res?.subscribed === true ? "subscribe" : "unsubscribe")
    if (action === "list") {
      const subscribedTo = Array.isArray(res?.subscribedTo) ? res.subscribedTo.length : null
      const subscribers = Array.isArray(res?.subscribers) ? res.subscribers.length : null
      const summary =
        subscribedTo !== null && subscribers !== null
          ? `${subscribedTo} subscribed, ${subscribers} subscribers`
          : "subscriptions"
      return <CodexBullet verb="Listed" target={summary} />
    }
    const sourceId = asString(res?.sourceSessionId) ?? asString(args.sourceSessionId)
    const intermediate = res?.intermediateMessages === true || args.intermediateMessages === true
    const detail = action !== "subscribe" ? "" : intermediate ? "intermediate + final" : "final only"
    return (
      <CodexBullet
        verb={action === "subscribe" ? "Subscribed to" : "Unsubscribed from"}
        target={sourceId !== null ? <SessionIdLink sessionId={sourceId} onOpenSession={onOpenSession} /> : "session"}
        extra={detail !== "" ? <span className="text-muted-foreground text-xs">({detail})</span> : null}
      />
    )
  }

  if (name === "session_set_title") {
    const targetId = asString(res?.sessionId) ?? asString(args.sessionId)
    const title = asString(res?.title) ?? asString(args.title) ?? ""
    return (
      <CodexBullet
        verb="Set title"
        target={`"${title}"`}
        extra={targetId !== null ? <SessionIdLink sessionId={targetId} onOpenSession={onOpenSession} /> : null}
      />
    )
  }

  if (name === "session_list") {
    const count = Array.isArray(res?.sessions) ? res.sessions.length : null
    return <CodexBullet verb="Listed sessions" target={count !== null ? `${count} session(s)` : undefined} />
  }

  return <CodexTreeOutput text={resultTextOf(entry)} maxLines={10} />
}

const ContextToolRenderer = ({ entry }: { readonly entry: SemanticToolEntry }) => {
  const args = asRecord(entry.tool.arguments.value)
  if (entry.tool.name === "context_append") {
    const entries = Array.isArray(args.entries) ? args.entries : []
    return (
      <div className="flex flex-col gap-0.5">
        <CodexBullet verb="Appended" target={`${entries.length} timeline entry(s)`} />
        <CodexTreeOutput text={resultTextOf(entry)} maxLines={10} />
      </div>
    )
  }
  if (entry.tool.name === "context_ask_question") {
    const questions = Array.isArray(args.questions) ? args.questions : []
    return (
      <div className="flex flex-col gap-0.5">
        <CodexBullet verb="Asked" target={`${questions.length} question(s)`} />
        <CodexTreeOutput text={resultTextOf(entry)} maxLines={10} />
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-0.5">
      <CodexBullet verb="Checked" target="open timeline items" />
      <CodexTreeOutput text={resultTextOf(entry)} maxLines={10} />
    </div>
  )
}

const SPECIALIZED_TOOLS = new Set([
  "file_patch",
  "file_read",
  "shell_exec_command",
  "shell_write_stdin",
  "execute",
  "web_search",
  "web_fetch",
  "skill",
  "session_message",
  "session_fork",
  "session_subscription",
  "session_list",
  "session_set_title",
  "context_append",
  "context_get_open_items",
  "context_ask_question",
])

export const hasSpecializedToolRenderer = (name: string): boolean => SPECIALIZED_TOOLS.has(name)

export const SpecializedToolView = ({
  entry,
  onOpenSession,
}: {
  readonly entry: SemanticToolEntry
  readonly onOpenSession?: ((sessionId: string) => void) | undefined
}) => {
  switch (entry.tool.name) {
    case "file_patch":
      return <FilePatchRenderer entry={entry} />
    case "shell_exec_command":
    case "shell_write_stdin":
      return <ShellRenderer entry={entry} />
    case "file_read":
      return <FileReadRenderer entry={entry} />
    case "execute":
      return <ExecuteRenderer entry={entry} />
    case "web_search":
    case "web_fetch":
      return <WebRenderer entry={entry} />
    case "skill":
      return <SkillRenderer entry={entry} />
    case "session_message":
    case "session_fork":
    case "session_subscription":
    case "session_list":
    case "session_set_title":
      return <SessionToolRenderer entry={entry} onOpenSession={onOpenSession} />
    case "context_append":
    case "context_get_open_items":
    case "context_ask_question":
      return <ContextToolRenderer entry={entry} />
    default:
      return null
  }
}
