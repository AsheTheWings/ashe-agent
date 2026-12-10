import type { SharedMemorySeedSnapshot } from "../memory/store.ts"
import type { FileMetadata } from "../titles/titles.ts"
import type { Agent, MessageCategory, MessageSender } from "@ashe-agent/protocol"
import { agentBlock, block, escapeTags, lowerHeadings, userBlock } from "../agent/blocks.ts"
import { escapeEntryForContext } from "./auxiliary.ts"
import { ENTRY_FIELD_MAX_LENGTH, TIMELINES_FILES_MAX } from "./constants.ts"
import type { EntryKind } from "./entries.ts"
import harness from "./prompts/harness.md" with { type: "text" }

/** How a developer component is injected: rendered at construction, riding on a delivery, or delivered into a UserTurn. */
export type ComponentType = "seed" | "state" | "notification"

/** A source whose state reconciliation compares with what a checkpoint window knows. */
export type SourceName =
  | "userInstructions"
  | "skillCatalog"
  | "codeModeCatalog"
  | "identity"
  | "dates"
  | "subscribers"
  | "scratchGeneration"
  | "timelinesRestoreGeneration"

/** One session currently subscribed to this session's replies. */
export interface SubscriberState {
  readonly sessionId: string
  readonly intermediateMessages: boolean
}

/** The user instructions a checkpoint window knows: none, or a version of the title or global file. */
export type InstructionsState =
  | { readonly kind: "none" }
  | { readonly kind: "title" | "global"; readonly path: string; readonly sha256: string; readonly metadata: FileMetadata }

/** The server's and the user's dates, each with its time zone. */
export interface Dates {
  readonly serverDate: string
  readonly serverWeekday: string
  readonly serverZone: string
  readonly userDate: string
  readonly userWeekday: string
  readonly userZone: string
}

/** The state each source has, as components establish it. */
export interface SourceStates {
  readonly userInstructions?: InstructionsState
  readonly skillCatalog?: { readonly text: string | null }
  readonly codeModeCatalog?: { readonly text: string | null }
  readonly identity?: { readonly sessionId: string }
  readonly dates?: Dates
  /** Sessions currently subscribed to this session's replies, sorted by session id. */
  readonly subscribers?: ReadonlyArray<SubscriberState>
  /** How often the session's scratch target was found lost. */
  readonly scratchGeneration?: number
  /** How often the session's secondary timelines were republished after a mismatch. */
  readonly timelinesRestoreGeneration?: number
}

/** Structured metadata carried by a `session_message` subscription notification component. */
export interface SessionMessagePublication {
  readonly sessionId: string
  readonly category: MessageCategory
  readonly text: string
}

/** One unit of harness content under its own `#` heading, and the source states it establishes. */
export interface Component {
  readonly type: ComponentType
  /** What the component is, such as `user_instructions` or `rewind`. */
  readonly name: string
  readonly heading: string
  /** The component as the model reads it, its heading line included. */
  readonly text: string
  readonly sources: SourceStates
  readonly publication?: SessionMessagePublication
}

const component = (
  type: ComponentType,
  name: string,
  heading: string,
  body: string,
  sources: SourceStates = {},
  publication?: SessionMessagePublication,
): Component => ({
  type,
  name,
  heading,
  text: `# ${heading}\n\n${body.trim()}`,
  sources,
  ...(publication === undefined ? {} : { publication }),
})

/** Content placed in a component: reserved tags escaped and headings lowered below the component's own. */
const content = (text: string) => lowerHeadings(escapeTags(text.trim()))

/** The harness instructions of a server whose sessions live in `sessionsDir`. */
export const harnessInstructions = (sessionsDir: string) => harness.trim().replace("{{sessionsDir}}", escapeTags(sessionsDir))

/** Adjoining components as one `<developer>` block, the developer message they form. */
export const developerBlock = (components: ReadonlyArray<Pick<Component, "text">>) =>
  block("developer", components.map((part) => part.text).join("\n\n"))

/** The system block of harness instructions. */
export const systemBlock = (instructions: string) => block("system", instructions)

const fromTitle = (title: string | null) => (title === null ? "" : `, as written for your title, ${escapeTags(title)}`)

/** The user instructions seed component; null for empty instructions, which have none. */
export const userInstructionsSeed = (text: string, title: string | null, state: InstructionsState): Component | null =>
  text.trim() === ""
    ? null
    : component(
        "seed",
        "user_instructions",
        "User Instructions",
        `The user's standing instructions for this session${state.kind === "title" ? fromTitle(title) : ""}.\n\n${content(text)}`,
        { userInstructions: state },
      )

/** The skill catalog seed component; null without skills. */
export const skillCatalogSeed = (catalog: string | null): Component | null =>
  catalog === null
    ? null
    : component(
        "seed",
        "skill_catalog",
        "Skill Catalog",
        `Skills you can load with the \`skill\` tool. Load one before starting a task its description matches.\n\n${content(catalog)}`,
        { skillCatalog: { text: catalog } },
      )

/** The code mode catalog seed component, followed by the catalog's own instructions; null without code mode. */
export const codeModeCatalogSeed = (catalog: string | null): Component | null =>
  catalog === null
    ? null
    : component("seed", "code_mode_catalog", "Code Mode Catalog", `Tools a program passed to \`execute\` can call.\n\n${content(catalog)}`, {
        codeModeCatalog: { text: catalog },
      })

/**
 * The frozen per-window shared memory seed component: full non-empty contents
 * of `user.md` and `memory.md` plus a one-line catalog of custom domain files
 * under `memory/`. Omitted (`null`) when memory is denied or wholly empty.
 */
export const memorySeed = (snapshot: SharedMemorySeedSnapshot | null | undefined): Component | null => {
  if (snapshot === null || snapshot === undefined) return null
  const sections: Array<string> = []
  if (snapshot.userBody.trim() !== "") {
    sections.push(`## memory/user.md\n\n${lowerHeadings(content(snapshot.userBody))}`)
  }
  if (snapshot.memoryBody.trim() !== "") {
    sections.push(`## memory/memory.md\n\n${lowerHeadings(content(snapshot.memoryBody))}`)
  }
  if (snapshot.customFiles.length > 0) {
    const lines = snapshot.customFiles.map((file) => `- \`memory/${escapeTags(file.name)}\`: ${escapeTags(file.description)}`)
    sections.push(`## Domain Memory Files\n\n${lines.join("\n")}`)
  }
  if (sections.length === 0) return null
  return component(
    "seed",
    "memory",
    "Memory",
    [
      "Cross-session shared memory snapshot taken when this checkpoint window opened. Read domain files with `file_read` and update any memory file with `file_patch`.",
      ...sections,
    ].join("\n\n"),
  )
}

const dateLines = (dates: Dates) =>
  `- Server date: ${dates.serverDate}, ${dates.serverWeekday} (${dates.serverZone})\n- User date: ${dates.userDate}, ${dates.userWeekday} (${dates.userZone})`

/** The session facts seed component: identity and dates, and no path. */
export const sessionFacts = (facts: {
  readonly sessionId: string
  readonly title: string | null
  readonly dates: Dates
  readonly scratchGeneration: number
  readonly timelinesRestoreGeneration: number
}): Component =>
  component(
    "seed",
    "session_facts",
    "Session Facts",
    [
      "This session's facts as of when this checkpoint window was built. Run `date` for the current time.",
      "",
      `- Session id: \`${facts.sessionId}\``,
      ...(facts.title === null ? [] : [`- Your title: ${escapeTags(facts.title)}`]),
      dateLines(facts.dates),
    ].join("\n"),
    {
      identity: { sessionId: facts.sessionId },
      dates: facts.dates,
      scratchGeneration: facts.scratchGeneration,
      timelinesRestoreGeneration: facts.timelinesRestoreGeneration,
    },
  )

/** A backtick run longer than any in `text`, so a fence around it cannot close early. */
const fenceFor = (text: string) => "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((run) => run[0].length + 1)))

/** The state component of instructions that changed within their source: one unified diff. */
export const instructionsDiff = (diff: string, state: InstructionsState): Component => {
  const fence = fenceFor(diff)
  return component(
    "state",
    "user_instructions_changed",
    "User Instructions Changed",
    `The user instructions changed since this conversation last showed them. Follow them as this diff leaves them:\n\n${fence}diff\n${escapeTags(diff.trimEnd())}\n${fence}`,
    { userInstructions: state },
  )
}

const sourceName = (state: InstructionsState, title: string | null) =>
  state.kind === "title"
    ? `the instructions for your title${title === null ? "" : `, ${escapeTags(title)}`}`
    : state.kind === "global"
      ? "the global user instructions"
      : "no user instructions"

/** The state component of instructions that switched source: the new source and its full content. */
export const instructionsSwitched = (
  text: string,
  state: InstructionsState,
  previous: InstructionsState,
  title: string | null,
): Component => {
  const sources = { userInstructions: state }
  const heading = "User Instructions Changed"
  if (state.kind === "none") {
    return component(
      "state",
      "user_instructions_changed",
      heading,
      `There are no user instructions now, in place of ${sourceName(previous, title)}; set the earlier ones aside.`,
      sources,
    )
  }
  if (text.trim() === "") {
    return component(
      "state",
      "user_instructions_changed",
      heading,
      `The user instructions are now ${sourceName(state, title)}, which are empty, in place of ${sourceName(previous, title)}; set the earlier ones aside.`,
      sources,
    )
  }
  const instead =
    previous.kind === "none"
      ? "this conversation showed none before. Follow them:"
      : `in place of ${sourceName(previous, title)}. Follow these instead of the earlier ones:`
  return component("state", "user_instructions_changed", heading, `The user instructions are now ${sourceName(state, title)}, ${instead}\n\n${content(text)}`, sources)
}

/** The state component of a changed skill catalog, as it stands now. */
export const skillCatalogChanged = (catalog: string | null): Component =>
  component(
    "state",
    "skill_catalog_changed",
    "Skill Catalog Changed",
    `The skill catalog changed; use it as it stands now.\n\n${catalog === null ? "No skills are available now." : content(catalog)}`,
    { skillCatalog: { text: catalog } },
  )

/** The state component of a changed code mode catalog, as it stands now. */
export const codeModeCatalogChanged = (catalog: string | null): Component =>
  component(
    "state",
    "code_mode_catalog_changed",
    "Code Mode Catalog Changed",
    `The code mode catalog changed; use it as it stands now.\n\n${catalog === null ? "No tools are available to programs now." : content(catalog)}`,
    { codeModeCatalog: { text: catalog } },
  )

/** The state component of changed dates. */
export const datesChanged = (dates: Dates): Component =>
  component("state", "dates_changed", "Dates Changed", `The dates changed since this conversation last showed them.\n\n${dateLines(dates)}`, { dates })

export const sameSubscribers = (
  a: ReadonlyArray<SubscriberState>,
  b: ReadonlyArray<SubscriberState>,
): boolean =>
  a.length === b.length &&
  a.every((entry, index) => entry.sessionId === b[index]!.sessionId && entry.intermediateMessages === b[index]!.intermediateMessages)

/** The reconciled state component listing sessions currently subscribed to this session's replies. */
export const subscribersChanged = (subscribers: ReadonlyArray<SubscriberState>): Component =>
  component(
    "state",
    "subscribers",
    "Subscribers",
    subscribers.length === 0
      ? "No other sessions are currently subscribed to this session's replies."
      : [
          "The following sessions are subscribed to this session's replies. Your normal replies in this session are delivered to them automatically.",
          "",
          ...subscribers.map(
            (subscriber) =>
              `- Session \`${escapeTags(subscriber.sessionId)}\`: ${subscriber.intermediateMessages ? "intermediate and final replies" : "final replies"}`,
          ),
        ].join("\n"),
    { subscribers },
  )

/** The fork state component, which reconciles the session identity; `skipped` counts the scratch entries the copy left out. */
export const forkComponent = (source: string, target: string, skipped = 0): Component =>
  component(
    "state",
    "fork",
    "Fork",
    `This session was forked: session \`${target}\` is a copy of session \`${source}\` through the turns above. It has its own session directory, with \`research/\` and \`timelines/\` as they stood at that point and a copy of \`scratch/\`${skipped === 0 ? "" : `, without ${skipped} sockets, FIFOs, and devices`}. Absolute paths above, and files in \`scratch/\`, may still refer to the source's directory; arrange what the work needs. Other files, processes, and effects of the source's turns may persist.`,
    { identity: { sessionId: target } },
  )

export interface BundledIncomingMessage {
  readonly sender: MessageSender
  readonly text: string
  readonly attachments: ReadonlyArray<{ readonly name: string }>
}

const formatBundledEntry = (entry: BundledIncomingMessage): string => {
  const bodyParts: Array<string> = []
  if (entry.text.trim() !== "") bodyParts.push(entry.text.trim())
  if (entry.attachments.length > 0) {
    bodyParts.push(`Attachments: ${entry.attachments.map((attachment) => `\`${attachment.name}\``).join(", ")}.`)
  }
  const body = bodyParts.join("\n\n")
  return entry.sender.kind === "session" ? agentBlock(body, entry.sender) : userBlock(body)
}

const formatBundledMessages = (
  bundled: ReadonlyArray<BundledIncomingMessage>,
  sourceSessionId?: string,
): ReadonlyArray<string> => {
  if (bundled.length === 0) return []
  const intro =
    sourceSessionId === undefined
      ? "Messages from the user or other agents received by that session before this event:"
      : `Messages from the user or other agents received by session \`${escapeTags(sourceSessionId)}\` before this reply:`
  return [
    "## Preceding Messages",
    "",
    intro,
    "",
    ...bundled.flatMap((entry) => [formatBundledEntry(entry), ""]),
  ]
}

/** A subscription publication as an attributed developer message. */
export const sessionMessage = (
  author: Agent,
  category: MessageCategory,
  messageId: string,
  text: string,
  attachments: ReadonlyArray<{ readonly name: string }>,
  bundled: ReadonlyArray<BundledIncomingMessage> = [],
): Component => {
  const effort = author.model.reasoningEffort === null ? "" : `, effort \`${escapeTags(author.model.reasoningEffort)}\``
  return component(
    "notification",
    "session_message",
    "Session Message",
    [
      `A subscribed message from session \`${escapeTags(author.sessionId)}\` (title \`${escapeTags(author.title)}\`, model \`${escapeTags(author.model.id ?? "none")}\`${effort}, message \`${escapeTags(messageId)}\`, category \`${category}\`):`,
      "",
      ...(bundled.length === 0
        ? [content(text)]
        : [...formatBundledMessages(bundled, author.sessionId), "## Reply", "", content(text)]),
      ...(attachments.length === 0
        ? []
        : ["", `Attachments named by the source: ${attachments.map((attachment) => `\`${escapeTags(attachment.name)}\``).join(", ")}.`]),
    ].join("\n"),
    {},
    { sessionId: author.sessionId, category, text },
  )
}

/** An abnormal idle notice with optional preceding incoming messages. */
export const abnormalIdle = (
  outcome: "failed" | "cancelled" | "interrupted",
  reason: string | null,
  bundled: ReadonlyArray<BundledIncomingMessage> = [],
): Component =>
  component(
    "notification",
    "session_abnormal_idle",
    "Subscribed Session Stopped Abnormally",
    [
      `A subscribed source session reached idle after an abnormal outcome (\`${outcome}\`).${reason === null ? "" : ` ${escapeTags(reason)}`}`,
      ...(bundled.length === 0 ? [] : ["", ...formatBundledMessages(bundled)]),
    ].join("\n"),
  )

/** A notification that a subscription's notification timeout elapsed without activity from the source. */
export const subscriptionTimeout = (sourceSessionId: string): Component =>
  component(
    "notification",
    "session_subscription_timeout",
    "Subscription Notification Timeout",
    `No activity was published by subscribed session \`${escapeTags(sourceSessionId)}\` before the notification timeout elapsed. The subscription remains active.`,
  )

/** A developer notification submitted by an authenticated Harness Client via `session.notify`. */
export const clientNotification = (heading: string, body: string, source?: string): Component => {
  const safeHeading = lowerHeadings(escapeTags(heading.replace(/[\r\n]+/g, " ").trim()))
  const safeBody = body.trim() === "" ? "" : content(body)
  const safeSource = source === undefined ? undefined : escapeTags(source.replace(/[\0\r\n`]+/g, " ").trim())
  const parts = [
    ...(safeSource === undefined || safeSource === "" ? [] : [`Source: \`${safeSource}\``]),
    ...(safeBody === "" ? [] : [safeBody]),
  ]
  return component("notification", "client_notification", safeHeading, parts.join("\n\n"))
}

/** The rewind notification component. */
export const rewindComponent = (): Component =>
  component(
    "notification",
    "rewind",
    "Rewind",
    "The user rewound this session: later turns were removed from the conversation, and the next message starts again from here. `research/` and `timelines/` are back to their state at this point; `scratch/` and other files, processes, and effects of the removed turns may persist.",
  )

/**
 * The scratch lost notification component, establishing the scratch
 * generation it reports; `recomputed` when a rewind or fork queues it
 * again, since scratch may then hold files of turns no longer in the
 * history.
 */
export const scratchLost = (generation: number, recomputed: boolean): Component =>
  component(
    "notification",
    "scratch_lost",
    "Scratch Lost",
    `The contents of \`scratch/\` were lost, so files you wrote there earlier are gone. ${recomputed ? "It may hold files written later by turns no longer in your history; check what is there before relying on it. " : ""}Recreate what you need from \`research/\`, \`timelines/\`, or the original sources.`,
    { scratchGeneration: generation },
  )

/**
 * The timelines restored notification component, establishing the timelines
 * restore generation it reports: naming the paths a republish put back,
 * or, queued again by a rewind or fork, naming none.
 */
export const timelinesRestored = (generation: number, paths: ReadonlyArray<string> | null): Component =>
  component(
    "notification",
    "timelines_restored",
    "Timelines Restored",
    paths === null
      ? "`timelines/` may differ from what turns in your history wrote there; it holds the secondary timelines as last checked."
      : `These files in \`timelines/\` changed outside ContextManagement: ${paths.map((path) => `\`${escapeTags(path)}\``).join(", ")}. The harness put back the secondary timelines as last checked; they change only through \`timelines-draft/\` during ContextManagement.`,
    { timelinesRestoreGeneration: generation },
  )

/** The day and weekday of `at` in `timeZone`, with the zone's name. */
const dayIn = (at: Date, timeZone: string) => {
  const date = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at)
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long" }).format(at)
  return { date, weekday }
}

/** The server's and the user's dates at `now`, in the server's own time zone and `userZone`. */
export const currentDates = (now: number, userZone: string, serverZone = Intl.DateTimeFormat().resolvedOptions().timeZone): Dates => {
  const at = new Date(now)
  const server = dayIn(at, serverZone)
  const user = dayIn(at, userZone)
  return { serverDate: server.date, serverWeekday: server.weekday, serverZone, userDate: user.date, userWeekday: user.weekday, userZone }
}

/** Whether two date states name the same days in the same zones. */
export const sameDates = (a: Dates, b: Dates) =>
  a.serverDate === b.serverDate && a.serverZone === b.serverZone && a.userDate === b.userDate && a.userZone === b.userZone

/** What started ContextManagement: the reserve running short, or the checkpoint window limit. */
export type ContextTrigger = "threshold" | "limit"

/** A list item of `lines` under a bullet, indented one level. */
const subList = (lines: ReadonlyArray<string>) => lines.map((line) => `  - ${line}`).join("\n")

/**
 * The ContextManagement notification component: what starts the workflow,
 * the state to record, the research and memory violations found at its
 * start, a draft over the file limit, and how ContextManagement ends.
 */
export const contextManagementComponent = (options: {
  readonly trigger: ContextTrigger
  readonly reserve: number
  readonly openItems?: ReadonlyArray<{
    readonly number: number
    readonly kind: "open" | "problem"
    readonly text: string
    readonly trimmed: boolean
  }>
  readonly violations: ReadonlyArray<string>
  readonly count: number
  readonly maxFiles: number
}): Component => {
  const opening =
    options.trigger === "threshold"
      ? `Less than ${options.reserve.toLocaleString("en-US")} tokens are left in this checkpoint window, so ContextManagement is now active. Stop working on the user's task until the next checkpoint window begins, and put your context in order:`
      : "This checkpoint window reached its limit, so the harness replaced the oldest tool results with placeholders, and ContextManagement is now active. Stop working on the user's task until the next checkpoint window begins. Only `context_append`, `context_get_open_items`, `shell_command`, `shell_write_stdin`, `file_read`, and `file_patch` remain; use shell and file tools only to organize `research/` and `timelines-draft/`. If the checkpoint window fills up twice more, the harness summarizes it into a handoff entry and ends this workflow, so organize first and inspect only what you need."
  const unresolved = options.openItems ?? []
  const steps = [
    "- Record your current state in the primary timeline with `context_append`: `done` entries resolving what you finished, `open` entries for remaining work, and `decision` or `problem` entries the checkpoint will not show.",
    ...(options.trigger === "threshold"
      ? [
          "- Capture durable code maps, specs, schemas, or verification notes that later checkpoint windows will need in flat Markdown files under `research/<topic>.md` (with one-line YAML frontmatter `description:`), so future turns do not re-read unchanged files; skip if nothing durable needs recording.",
        ]
      : []),
    ...(unresolved.length === 0
      ? []
      : [
          `- Unresolved open and problem items (resolve completed ones with \`done\`):\n${subList(
            unresolved.map(
              (item) => `\`[${item.kind.toUpperCase()} #${item.number}]\` ${escapeTags(item.text)}${item.trimmed ? " (trimmed)" : ""}`,
            ),
          )}`,
        ]),
    "- Make any change to the secondary timelines in `timelines-draft/`, a writable copy of `timelines/` that replaces it once the check passes.",
    ...(options.violations.length === 0 ? [] : [`- Fix these problems in \`research/\` and \`timelines-draft/\`:\n${subList(options.violations.map(escapeTags))}`]),
    ...(options.count > options.maxFiles ? [`- \`timelines-draft/\` holds ${options.count} files; merge them into at most ${options.maxFiles}.`] : []),
  ]
  return component(
    "notification",
    "context_management",
    "Context Management",
    `${opening}\n\n${steps.join("\n")}\n\n## Ending Context Management\n\nOnce your context updates are recorded, reply in one line without calling a tool. If the primary timeline is then over its allowance, the harness trims its oldest entries and asks you to file them. Otherwise it checks \`research/\` and \`timelines-draft/\`; when something is wrong, a component lists it and ContextManagement continues, for at most three checks. Messages that arrive meanwhile wait for the next checkpoint window.`,
  )
}

const SECONDARY_TIMELINE_FORMAT = `## Secondary Timelines

A secondary timeline is a file in \`timelines-draft/\` grouping related entries, such as the work on one component:

\`\`\`markdown
---
description: Parser rewrite, its decisions and steps
---

[DECISION #14]
Decision: Parse with a hand-written lexer
Rationale: The grammar needs context the generator cannot express

[DONE #17]
Text: Lexer passes the fixture suite
Resolves: #15 [OPEN] Make the lexer pass the fixture suite
\`\`\`

Its body holds only entries copied exactly as recorded, in ascending number order, separated by blank lines. Each trimmed entry is in exactly one file. Its \`description:\` says what its entries cover. The path and the description hold at most ${ENTRY_FIELD_MAX_LENGTH} characters each. Create, merge, split, rename, and delete files freely while these rules hold, and keep at most ${TIMELINES_FILES_MAX} files. \`research/\` and \`timelines-draft/\` hold only Markdown files directly inside them, no subdirectories and no symlinks, and each research file has a \`description:\` of at most ${ENTRY_FIELD_MAX_LENGTH} characters too.`

/**
 * The timelines trimmed notification component: the range an idle trimmed,
 * the stored text of trimmed entries the checkpoint window cannot show,
 * and the secondary timeline format and its rules.
 */
export const timelinesTrimmed = (
  first: number,
  last: number,
  entries: ReadonlyArray<{ readonly kind: EntryKind; readonly text: string }>,
): Component =>
  component(
    "notification",
    "timelines_trimmed",
    "Timelines Trimmed",
    `The primary timeline is over its allowance, so the harness trimmed entries #${first} to #${last} from it. Copy each into exactly one secondary timeline in \`timelines-draft/\`, then reply in one line without calling a tool.${
      entries.length === 0
        ? ""
        : `\n\nThese trimmed entries were written after this checkpoint window began, so nothing above shows them as stored; copy them from here:\n\n${entries.map((entry) => escapeEntryForContext(entry.kind, entry.text)).join("\n\n")}`
    }\n\n${SECONDARY_TIMELINE_FORMAT}`,
  )

/** The failed validation notification component: the check's attempt and every violation. */
export const validationFailed = (attempt: number, attempts: number, violations: ReadonlyArray<string>): Component =>
  component(
    "notification",
    "validation_failed",
    "Context Check Failed",
    `\`research/\` and \`timelines-draft/\` failed check ${attempt} of ${attempts}, so ContextManagement continues. Fix each problem, then reply in one line without calling a tool:\n\n${violations.map((line) => `- ${escapeTags(line)}`).join("\n")}\n\nAfter a third failed check, \`timelines-draft/\` replaces \`timelines/\` if its secondary timelines pass; otherwise \`timelines/\` stays as it was when ContextManagement started, with the trimmed entries added in one unsorted file. Problems left in \`research/\` wait for a later ContextManagement run.`,
  )

/**
 * The continuation notification component, which starts the continuation
 * turn after the seed: after a handoff it names the handoff entry, and
 * after the fallback it names the unsorted file.
 */
export const continuationComponent = (options: {
  readonly handoff?: number
  readonly unsorted?: { readonly first: number; readonly last: number; readonly path: string }
}): Component =>
  component(
    "notification",
    "continuation",
    "Continuation",
    [
      "This checkpoint window continues the session after ContextManagement. Continue the task from the checkpoint, or tell the user it is done. When the checkpoint lists `research/` files, consult them before re-reading unchanged source files.",
      ...(options.handoff === undefined
        ? []
        : [`The previous checkpoint window filled up before ContextManagement finished; \`[HANDOFF #${options.handoff}]\` summarizes it.`]),
      ...(options.unsorted === undefined
        ? []
        : [
            `The secondary timelines failed three checks, so \`timelines/\` kept its earlier state, with entries #${options.unsorted.first} to #${options.unsorted.last} added in \`${escapeTags(options.unsorted.path)}\`. Sort them into secondary timelines in a later ContextManagement run.`,
          ]),
    ].join("\n\n"),
  )
