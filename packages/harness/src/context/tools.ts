import { Schema } from "effect"
import { QUESTIONS_ACTION } from "@ashe-agent/protocol"
import { builtinTool, EmptyArgs, type Tool, type ToolResult, type ToolRun } from "../agent/tools.ts"
import {
  APPEND_MAX_ENTRIES,
  ENTRY_FIELD_MAX_LENGTH,
  NOTE_MAX_LENGTH,
  OPTION_DESCRIPTION_MAX_LENGTH,
  OPTION_LABEL_MAX_LENGTH,
  QUESTION_HEADER_MAX_LENGTH,
  QUESTION_MAX_LENGTH,
  QUESTION_OPTIONS_MAX,
  QUESTION_OPTIONS_MIN,
  QUESTIONS_MAX,
  RESOLVES_MAX_ENTRIES,
} from "./constants.ts"
import type { AppendInput } from "./entries.ts"

/** The context tools that no permission rule applies to. */
export const UNCHECKED_CONTEXT_TOOLS: ReadonlyArray<string> = ["context_append", "context_get_open_items"]

/** The tools every model call of ContextManagement offers, as far as the session offers them. */
export const CONTEXT_MANAGEMENT_TOOLS: ReadonlyArray<string> = [
  "context_append",
  "context_get_open_items",
  "shell_command",
  "shell_write_stdin",
  "file_read",
  "file_patch",
]

/** The permission `context_ask_question` calls are decided under, and withheld by. */
export const ASK_PERMISSION = "context_ask_question"

/** The names of the `context` tools, whose results no clearing replaces. */
export const CONTEXT_TOOLS: ReadonlySet<string> = new Set(["context_append", "context_get_open_items", "context_ask_question"])

const APPEND_DESCRIPTION = `Appends 1 to ${APPEND_MAX_ENTRIES} entries to this session's primary timeline. The timelines carry your work into later checkpoint windows; most else in this checkpoint window will be gone from your context. Call this incrementally as events happen — right after locking a design or scope choice, finishing a milestone, resolving an item, hitting a blocker, or leaving follow-up work — rather than waiting for ContextManagement.

- \`open\` (\`Text\`): strictly for remaining unfinished work or follow-up steps you will resolve later with \`done\`, never for completed findings or background facts.
- \`done\` (\`Text\`, optional \`resolves\`): work you finished, such as a passing test run or a pushed branch, for any of the tasks at hand. \`resolves\` lists the numbers of already-recorded \`open\` and \`problem\` entries it settles (never numbers from the same call); the harness restates each under the entry.
- \`decision\` (\`Decision\`, \`Rationale\`): when you lock an approach, API name, value, or scope change that later work depends on.
- \`problem\` (\`Text\`): when an obstacle blocks the task or puts it at risk. Resolve it with a \`done\` entry once it clears.

Aim for concise entries (~180 characters per field; hard limit 1 to ${ENTRY_FIELD_MAX_LENGTH} characters on one line). Write each entry so it makes sense without the rest of this checkpoint window: name files, commands, values, and identifiers exactly. Record each fact once. A call with an invalid entry appends none. The result is the entries as recorded, with their numbers. Keep timelines terse — put detailed durable findings, code maps, API/schema inventories, line numbers, or verification analysis in flat Markdown files under \`research/\` with a one-line YAML frontmatter \`description:\` (wrap values containing \`: \` or \`#\` in double quotes); changes to \`research/\` need no entry because the harness records them automatically.`

const OPEN_ITEMS_DESCRIPTION =
  "Lists this session's open and problem entries that no `done` entry has resolved, oldest first, wherever they are: those still in the primary timeline and those trimmed into secondary timelines."

const ASK_DESCRIPTION = `Asks the user one to three short questions and waits for the answers. Ask when a choice is the user's to make and later work depends on it; otherwise make a reasonable choice and state it. Never ask for secrets: answers are recorded in the primary timeline. Not available during ContextManagement.

Give each question 2 or 3 mutually exclusive options, the recommended one first with "(Recommended)" ending its label. The user may select one, add a note, answer only in a note, or skip; never add an "Other" option. Write each question and option so it makes sense on its own later.

When this call follows earlier questions, use \`feedback\` to respond to their answers, such as what a selection implies or where you disagree; the user sees it before these questions.

The result holds the answers as \`[ANSWER]\` entries with their numbers and names any skipped question. If the user sends a message instead of answering, the result says so and the message follows.`

/**
 * Annotates a string schema with JSON Schema `minLength`/`maxLength` bounds
 * while keeping decoding permissive so runtime validators report every Unicode
 * code-point problem in one batch.
 */
const hintedString = (maxLength: number, description?: string) => {
  const schema = Schema.String.check(
    Schema.makeFilter(() => true, {
      toJsonSchema: () => ({ minLength: 1, maxLength }),
    }),
  )
  return description === undefined ? schema : schema.annotate({ description })
}

/**
 * Annotates an array schema with JSON Schema `minItems`/`maxItems` bounds
 * while keeping decoding permissive for runtime batch validation.
 */
const hintedArray = <S extends Schema.Top>(item: S, minItems: number, maxItems: number, description?: string) => {
  const schema = Schema.Array(item).check(
    Schema.makeFilter(() => true, {
      toJsonSchema: () => ({ minItems, maxItems }),
    }),
  )
  return description === undefined ? schema : schema.annotate({ description })
}

const Text = hintedString(ENTRY_FIELD_MAX_LENGTH)

const AppendEntry = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("open"), Text }),
  Schema.Struct({
    kind: Schema.Literal("done"),
    Text,
    resolves: Schema.optionalKey(hintedArray(Schema.Int, 1, RESOLVES_MAX_ENTRIES)),
  }),
  Schema.Struct({ kind: Schema.Literal("decision"), Decision: Text, Rationale: Text }),
  Schema.Struct({ kind: Schema.Literal("problem"), Text }),
])

const described = <S extends Schema.Top>(schema: S, description: string) => schema.annotate({ description }) as S

const AskArgs = Schema.Struct({
  feedback: Schema.optionalKey(
    hintedString(
      NOTE_MAX_LENGTH,
      "Your response to the user's answers to your previous questions, shown before these. Leave it out on a first call.",
    ),
  ),
  questions: hintedArray(
    Schema.Struct({
      id: described(Schema.String, "A stable snake_case identifier for the question."),
      header: hintedString(QUESTION_HEADER_MAX_LENGTH, `A label of at most ${QUESTION_HEADER_MAX_LENGTH} characters for the question.`),
      question: hintedString(QUESTION_MAX_LENGTH, `One sentence of at most ${QUESTION_MAX_LENGTH} characters.`),
      options: hintedArray(
        Schema.Struct({
          label: hintedString(OPTION_LABEL_MAX_LENGTH, `One to five words, at most ${OPTION_LABEL_MAX_LENGTH} characters.`),
          description: hintedString(
            OPTION_DESCRIPTION_MAX_LENGTH,
            `One sentence on the choice's effect, at most ${OPTION_DESCRIPTION_MAX_LENGTH} characters.`,
          ),
        }),
        QUESTION_OPTIONS_MIN,
        QUESTION_OPTIONS_MAX,
        "Two or three mutually exclusive choices, the recommended one first.",
      ),
    }),
    1,
    QUESTIONS_MAX,
    "One to three questions; prefer one.",
  ),
})

/** The arguments of a `context_ask_question` call, as they decode. */
export type AskArgs = typeof AskArgs.Type

/** What the context tools do, given by the session hub. */
export interface ContextToolPort {
  readonly append: (run: ToolRun, entries: ReadonlyArray<AppendInput>) => ToolResult
  readonly openItems: (run: ToolRun) => ToolResult
  /** A result that ends the call before its authorization, such as a refusal during ContextManagement, or null to go on. */
  readonly refuseAsk: (run: ToolRun, args: AskArgs) => ToolResult | null
  readonly ask: (run: ToolRun, args: AskArgs) => Promise<ToolResult>
}

/**
 * The built-in `context` namespace: `context_append` and
 * `context_get_open_items`, which ask no permission, and
 * `context_ask_question`, decided under its own permission.
 */
export const contextTools = (port: ContextToolPort): ReadonlyArray<Tool> => [
  builtinTool({
    namespace: "context",
    name: "append",
    permission: null,
    description: APPEND_DESCRIPTION,
    args: Schema.Struct({ entries: hintedArray(AppendEntry, 1, APPEND_MAX_ENTRIES) }),
    run: async ({ entries }, run) => port.append(run, entries),
  }),
  builtinTool({
    namespace: "context",
    name: "get_open_items",
    permission: null,
    description: OPEN_ITEMS_DESCRIPTION,
    args: EmptyArgs,
    run: async (_, run) => port.openItems(run),
  }),
  builtinTool({
    namespace: "context",
    name: "ask_question",
    permission: ASK_PERMISSION,
    actions: [QUESTIONS_ACTION],
    description: ASK_DESCRIPTION,
    args: AskArgs,
    prepare: (args, run) => port.refuseAsk(run, args) ?? { check: { permission: ASK_PERMISSION, subjects: [], patterns: ["*"] }, plan: undefined },
    run: (args, run) => port.ask(run, args),
  }),
]
