import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  HelpCircleIcon,
  ShieldAlertIcon,
} from "lucide-react"
import { Component, useEffect, useState, type ErrorInfo, type ReactNode } from "react"
import { cn } from "cn"
import { useClient, useClientState } from "@/app/client-context.tsx"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.tsx"
import { Badge } from "@/components/ui/badge.tsx"
import { Button } from "@/components/ui/button.tsx"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible.tsx"
import { Input } from "@/components/ui/input.tsx"
import type { PendingPermission, QuestionsItem } from "@/session/projection.ts"
import { PlainText } from "./markdown.tsx"

let renderFailureReporter: (() => void) | null = null
let draftFailureReporter: (() => void) | null = null

export const setRenderFailureReporter = (reporter: (() => void) | null) => {
  renderFailureReporter = reporter
}

export const setDraftFailureReporter = (reporter: (() => void) | null) => {
  draftFailureReporter = reporter
}

export const reportDraftFailure = () => {
  draftFailureReporter?.()
}

export class BlockBoundary extends Component<
  { readonly children: ReactNode; readonly fallback?: ReactNode },
  { readonly failed: boolean }
> {
  override state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    renderFailureReporter?.()
  }
  override render() {
    return this.state.failed ? (
      <Alert variant="destructive" className="my-1">
        <AlertTriangleIcon className="size-4" />
        <AlertTitle>Block render error</AlertTitle>
        <AlertDescription className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span>This block failed to render; the rest of the session remains usable.</span>
            <Button type="button" size="xs" variant="outline" onClick={() => this.setState({ failed: false })}>
              Retry
            </Button>
          </div>
          {this.props.fallback !== undefined && <div>{this.props.fallback}</div>}
        </AlertDescription>
      </Alert>
    ) : (
      this.props.children
    )
  }
}

export const DisclosureCard = ({
  summary,
  children,
  defaultOpen = false,
  className,
}: {
  readonly summary: ReactNode
  readonly children: ReactNode
  readonly defaultOpen?: boolean
  readonly className?: string
}) => {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <Collapsible open={open} onOpenChange={setOpen} className={cn("bg-card rounded-xl border", className)}>
      <CollapsibleTrigger className="hover:bg-muted/50 flex w-full items-center gap-2 rounded-xl px-3 py-2 text-start text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRightIcon className={cn("text-muted-foreground size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
        <span className="flex min-w-0 flex-1 items-center gap-2">{summary}</span>
      </CollapsibleTrigger>
      <CollapsibleContent keepMounted className={cn("border-t px-3 py-2.5 text-sm", !open && "hidden")}>
        {children}
      </CollapsibleContent>
    </Collapsible>
  )
}

export const RetainedMedia = ({
  entry,
  referenceId,
}: {
  readonly entry: {
    readonly content: { readonly contentId: string; readonly representationId: string; readonly mediaType: string }
    readonly name: string
  }
  readonly referenceId: string
}) => {
  const client = useClient()
  const sessionId = useClientState((state) => state.activeSessionId)
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    setUrl(null)
    setError(null)
    if (sessionId === null) return
    let active = true
    let created: string | null = null
    void client
      .downloadContent(sessionId, entry.content.contentId, referenceId)
      .then((blob) => {
        if (!active) return
        created = URL.createObjectURL(blob)
        setUrl(created)
      })
      .catch((failure: unknown) => {
        if (!active) return
        setError(failure instanceof Error ? failure.message : "download failed")
      })
    return () => {
      active = false
      if (created !== null) URL.revokeObjectURL(created)
    }
  }, [client, entry.content.contentId, referenceId, sessionId])

  const safeImage = /^image\/(png|jpeg|webp|gif)$/.test(entry.content.mediaType)
  if (error !== null) return <span className="text-destructive text-xs">{error}</span>
  if (url === null) return <span className="text-muted-foreground text-xs">Loading {entry.name}…</span>
  if (safeImage) return <img src={url} alt={entry.name} className="max-h-96 max-w-full rounded-lg border object-contain" />
  if (entry.content.mediaType === "application/pdf") {
    return (
      <div className="bg-muted/40 inline-flex flex-col gap-1 rounded-lg border p-2.5 text-xs">
        <a className="text-primary inline-flex items-center gap-1.5 font-medium underline underline-offset-2" href={url} download={entry.name}>
          <DownloadIcon className="size-3.5" />
          Download PDF original
        </a>
        <span className="text-muted-foreground">Retained page images are not available for this representation.</span>
      </div>
    )
  }
  return (
    <a className="text-primary inline-flex items-center gap-1.5 text-xs font-medium underline underline-offset-2" href={url} download={entry.name}>
      <DownloadIcon className="size-3.5" />
      Download {entry.name} ({entry.content.mediaType})
    </a>
  )
}

export const PatchDiffPre = ({ patch }: { readonly patch: string }) => (
  <pre className="scrollbar-compact bg-muted/50 max-h-96 overflow-auto rounded-lg border p-2.5 font-mono text-xs leading-relaxed">
    {patch.split("\n").map((line, index) => {
      const tone =
        line.startsWith("+") && !line.startsWith("+++")
          ? "bg-positive-background/70 text-positive"
          : line.startsWith("-") && !line.startsWith("---")
            ? "bg-destructive/10 text-destructive"
            : line.startsWith("@@") || line.startsWith("***")
              ? "text-muted-foreground font-medium"
              : ""
      return (
        <span key={index} className={cn("block px-1", tone)}>
          {line || " "}
        </span>
      )
    })}
  </pre>
)

export const AgentQuestion = ({ item }: { readonly item: QuestionsItem }) => {
  const client = useClient()
  const owned = useClientState((state) => state.owned.questions.includes(item.id))
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [index, setIndex] = useState(0)

  useEffect(() => {
    setIndex(0)
  }, [item.id])

  if (!item.open || item.questions.length === 0) return null

  const total = item.questions.length
  const safeIndex = Math.min(index, total - 1)
  const question = item.questions[safeIndex]!
  const isLast = safeIndex === total - 1

  const submitAnswers = () => {
    void client
      .answerQuestion(
        item.id,
        item.questions.map((candidate) => {
          const selection = answers[candidate.id]
          const note = notes[candidate.id]?.trim()
          return {
            id: candidate.id,
            ...(selection === undefined ? {} : { selection }),
            ...(note ? { note } : {}),
          }
        }),
      )
      .catch(() => {})
  }

  return (
    <section
      data-slot="agent-question"
      data-attention="question"
      className="flex flex-col"
    >
      <div className="flex min-h-9 items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <HelpCircleIcon className="text-primary size-3.5 shrink-0" />
          <span className="font-medium text-foreground">Agent question</span>
          {question.header.trim() !== "" && (
            <>
              <span className="text-muted-foreground/60" aria-hidden="true">·</span>
              <span className="text-muted-foreground truncate text-[11px] font-medium uppercase tracking-wide">
                {question.header}
              </span>
            </>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {total > 1 && (
            <button
              type="button"
              aria-label="Previous question"
              disabled={safeIndex === 0}
              onClick={() => setIndex((current) => Math.max(0, current - 1))}
              className="text-muted-foreground hover:bg-accent/70 hover:text-foreground focus-visible:ring-ring/50 inline-flex size-6 items-center justify-center rounded-md outline-none transition-colors disabled:opacity-35 focus-visible:ring-2"
            >
              <ChevronLeftIcon className="size-3.5" />
            </button>
          )}
          <span
            data-slot="agent-question-progress"
            className="text-muted-foreground px-1 font-mono text-[11px] tabular-nums"
          >
            {safeIndex + 1}/{total}
          </span>
          {total > 1 && (
            <button
              type="button"
              aria-label="Next question"
              disabled={isLast}
              onClick={() => setIndex((current) => Math.min(total - 1, current + 1))}
              className="text-muted-foreground hover:bg-accent/70 hover:text-foreground focus-visible:ring-ring/50 inline-flex size-6 items-center justify-center rounded-md outline-none transition-colors disabled:opacity-35 focus-visible:ring-2"
            >
              <ChevronRightIcon className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-2.5 px-3 py-2.5">
        {item.feedback !== null && (
          <PlainText text={item.feedback} className="text-muted-foreground text-xs leading-snug" />
        )}

        <fieldset key={question.id} className="flex flex-col gap-2">
          <legend className="sr-only">{question.header}</legend>
          <p className="text-[13px] font-medium leading-snug text-foreground">{question.question}</p>

          <div className="flex flex-col gap-1.5">
            {question.options.map((option) => {
              const selected = answers[question.id] === option.label
              return (
                <button
                  key={option.label}
                  type="button"
                  disabled={!owned}
                  aria-pressed={selected}
                  onClick={() =>
                    setAnswers((current) => {
                      if (current[question.id] === option.label) {
                        const { [question.id]: _, ...rest } = current
                        return rest
                      }
                      return { ...current, [question.id]: option.label }
                    })
                  }
                  className={cn(
                    "focus-visible:ring-ring/50 flex w-full items-start gap-2 rounded-lg border px-2.5 py-1.5 text-start outline-none transition-colors disabled:opacity-60 focus-visible:ring-2",
                    selected
                      ? "border-primary/60 bg-primary/10 text-foreground"
                      : "border-border/70 bg-background/60 hover:bg-accent/55 text-foreground",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border transition-colors",
                      selected
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-muted-foreground/45 bg-transparent",
                    )}
                  >
                    {selected && <CheckIcon className="size-2.5 stroke-[3]" />}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-xs font-medium leading-snug text-foreground">{option.label}</span>
                    {option.description.trim() !== "" && (
                      <span className="text-muted-foreground text-[11px] leading-snug">{option.description}</span>
                    )}
                  </span>
                </button>
              )
            })}
          </div>
        </fieldset>

        {owned ? (
          <div className="flex items-center gap-2 pt-0.5">
            <Input
              type="text"
              value={notes[question.id] ?? ""}
              onChange={(event) => setNotes((current) => ({ ...current, [question.id]: event.target.value }))}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault()
                  if (event.metaKey || event.ctrlKey || isLast) {
                    submitAnswers()
                  } else {
                    setIndex((current) => Math.min(total - 1, current + 1))
                  }
                }
              }}
              maxLength={2000}
              placeholder="Add a note or custom answer…"
              aria-label={`Note for ${question.header}`}
              className="bg-background/70 h-8 min-w-0 flex-1 text-[13px]"
            />
            {isLast ? (
              <Button type="button" size="sm" className="h-8 shrink-0 px-3 text-xs" onClick={submitAnswers}>
                {total > 1 ? "Send answers" : "Send answer"}
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                className="h-8 shrink-0 px-3 text-xs"
                onClick={() => setIndex((current) => Math.min(total - 1, current + 1))}
              >
                Next
              </Button>
            )}
          </div>
        ) : (
          <p className="text-muted-foreground text-xs">This question belongs to another connected browser.</p>
        )}
      </div>
    </section>
  )
}

const NO_PERMISSIONS: ReadonlyArray<PendingPermission> = []

export const Permissions = ({ embedded = false }: { readonly embedded?: boolean } = {}) => {
  const client = useClient()
  const permissions = useClientState((state) =>
    state.activeSessionId === null ? NO_PERMISSIONS : (state.projections[state.activeSessionId]?.permissions ?? NO_PERMISSIONS),
  )
  const owned = useClientState((state) => state.owned.permissions)
  if (permissions.length === 0) return null
  return (
    <div
      className={cn(embedded ? "divide-y divide-border/60" : "flex flex-col gap-2")}
      data-attention="permission"
    >
      {permissions.map((permission) =>
        owned.includes(permission.requestId) ? (
          <div
            key={permission.requestId}
            className={cn(
              "flex flex-wrap items-center gap-2",
              embedded
                ? "bg-warning-background/25 min-h-9 px-3 py-2 text-xs"
                : "bg-warning-background/40 border-warning/40 rounded-xl border p-3 text-sm",
            )}
          >
            <ShieldAlertIcon className="text-warning size-3.5 shrink-0" />
            <Badge variant="outline" className="font-mono text-[11px]">{permission.permission}</Badge>
            <span className="min-w-0 flex-1 truncate font-mono text-xs">{permission.subjects.join(", ")}</span>
            <div className="flex items-center gap-1.5">
              <Button type="button" size="xs" variant="default" onClick={() => void client.answerPermission(permission.requestId, "once").catch(() => {})}>
                Allow once
              </Button>
              <Button type="button" size="xs" variant="outline" onClick={() => void client.answerPermission(permission.requestId, "always").catch(() => {})}>
                Always allow
              </Button>
              <Button type="button" size="xs" variant="destructive" onClick={() => void client.answerPermission(permission.requestId, "reject").catch(() => {})}>
                Reject
              </Button>
            </div>
          </div>
        ) : (
          <p
            key={permission.requestId}
            className={cn("text-muted-foreground text-xs", embedded && "px-3 py-2")}
          >
            Waiting on another connected browser for {permission.permission}.
          </p>
        ),
      )}
    </div>
  )
}
