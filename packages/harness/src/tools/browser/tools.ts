import { Schema } from "effect"
import { builtinTool, EmptyArgs, type Tool } from "../../agent/tools.ts"
import type { BrowserManager } from "./manager.ts"

const OpenArgs = Schema.Struct({
  ephemeral: Schema.optionalKey(Schema.Boolean.annotate({ description: "Start from an empty browser profile." })),
  profile: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: "Named browserctl profile to open." })),
  provider: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: "Browser provider name." })),
  source: Schema.optionalKey(
    Schema.Unknown.annotate({
      description: 'Browser starting state: {"type":"ephemeral"}, {"type":"profile","name":"..."}, or {"type":"existing"}.',
    }),
  ),
  wait_seconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60 })).annotate({
      description: "Seconds to wait for a managed slot when full (0-60).",
    }),
  ),
  loopback_ports: Schema.optionalKey(
    Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))).annotate({
      description: "Optional host loopback TCP ports on 127.0.0.1 to allow for a managed session.",
    }),
  ),
})

const NavigateArgs = Schema.Struct({
  url: Schema.NonEmptyString.annotate({ description: "URL to navigate to." }),
})

const SnapshotArgs = Schema.Struct({
  target: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: "Optional element ref or selector." })),
  depth: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: "Optional max snapshot depth." })),
  boxes: Schema.optionalKey(Schema.Boolean.annotate({ description: "Include viewport-relative bounding boxes." })),
})

const ClickArgs = Schema.Struct({
  target: Schema.NonEmptyString.annotate({ description: "Element ref from the snapshot or a unique selector." }),
  element: Schema.optionalKey(Schema.String.annotate({ description: "Human-readable element description." })),
  button: Schema.optionalKey(Schema.Literals(["left", "right", "middle"])),
  doubleClick: Schema.optionalKey(Schema.Boolean),
  modifiers: Schema.optionalKey(Schema.Array(Schema.Literals(["Alt", "Control", "ControlOrMeta", "Meta", "Shift"]))),
})

const TypeArgs = Schema.Struct({
  target: Schema.NonEmptyString.annotate({ description: "Element ref from the snapshot or a unique selector." }),
  text: Schema.String.annotate({ description: "Text to type into the element." }),
  element: Schema.optionalKey(Schema.String.annotate({ description: "Human-readable element description." })),
  slowly: Schema.optionalKey(Schema.Boolean),
  submit: Schema.optionalKey(Schema.Boolean),
})

const FillFormField = Schema.Struct({
  target: Schema.NonEmptyString,
  name: Schema.String,
  type: Schema.Literals(["textbox", "checkbox", "radio", "combobox", "slider"]),
  value: Schema.String,
  element: Schema.optionalKey(Schema.String),
})

const FillFormArgs = Schema.Struct({
  fields: Schema.Array(FillFormField).annotate({ description: "Form fields to fill." }),
})

const PressKeyArgs = Schema.Struct({
  key: Schema.NonEmptyString.annotate({ description: "Key name or character to press (e.g. Enter, ArrowLeft, a)." }),
})

const HoverArgs = Schema.Struct({
  target: Schema.NonEmptyString.annotate({ description: "Element ref from the snapshot or a unique selector." }),
  element: Schema.optionalKey(Schema.String.annotate({ description: "Human-readable element description." })),
})

const SelectOptionArgs = Schema.Struct({
  target: Schema.NonEmptyString.annotate({ description: "Element ref from the snapshot or a unique selector." }),
  values: Schema.Array(Schema.String).annotate({ description: "Option value(s) to select." }),
  element: Schema.optionalKey(Schema.String.annotate({ description: "Human-readable element description." })),
})

const WaitForArgs = Schema.Struct({
  text: Schema.optionalKey(Schema.String.annotate({ description: "Text to wait for." })),
  textGone: Schema.optionalKey(Schema.String.annotate({ description: "Text to wait to disappear." })),
  time: Schema.optionalKey(Schema.Number.annotate({ description: "Time to wait in seconds (max 30)." })),
})

const ScreenshotArgs = Schema.Struct({
  fullPage: Schema.optionalKey(Schema.Boolean.annotate({ description: "Capture the full scrollable page." })),
  scale: Schema.optionalKey(Schema.Literals(["css", "device"])),
  target: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: "Optional element ref or selector." })),
  element: Schema.optionalKey(Schema.String.annotate({ description: "Human-readable element description." })),
  type: Schema.optionalKey(Schema.Literals(["png", "jpeg", "webp"])),
})

const EvaluateArgs = Schema.Struct({
  function: Schema.NonEmptyString.annotate({ description: "JavaScript function expression to evaluate in the page." }),
  target: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: "Optional element ref or selector." })),
  element: Schema.optionalKey(Schema.String.annotate({ description: "Human-readable element description." })),
})

const TabsArgs = Schema.Struct({
  action: Schema.Literals(["list", "new", "close", "select"]),
  index: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  url: Schema.optionalKey(Schema.String),
  isolatedContext: Schema.optionalKey(Schema.String),
})

const ConsoleMessagesArgs = Schema.Struct({
  level: Schema.optionalKey(Schema.Literals(["error", "warning", "info", "debug"])),
  all: Schema.optionalKey(Schema.Boolean),
})

const NetworkRequestsArgs = Schema.Struct({
  static: Schema.optionalKey(Schema.Boolean),
  all: Schema.optionalKey(Schema.Boolean),
  filter: Schema.optionalKey(Schema.String),
})

const forwarded = <S extends Schema.Codec<unknown, unknown, never, never>>(
  manager: BrowserManager,
  name: string,
  mcpName: string,
  description: string,
  argsSchema: S,
  subject: (args: Readonly<Record<string, unknown>>) => ReadonlyArray<string> = () => [mcpName],
): Tool =>
  builtinTool({
    namespace: "browser",
    name,
    codemode: true,
    description,
    args: argsSchema,
    permission: "browser",
    prepare: (args) => {
      const subjects = subject(args as Readonly<Record<string, unknown>>)
      return { check: { permission: "browser", subjects: [...subjects], patterns: [...subjects] }, plan: undefined }
    },
    run: async (args, run) => manager.call(run.sessionId, mcpName, mcpName, args as Readonly<Record<string, unknown>>, run),
  })

/**
 * Built-in `browser` namespace backed by `browserctl`, defaulted to Code Mode.
 * Each `ashe-agent` session owns at most one bound `browserctl` session; callers
 * never pass raw `browserctl` session IDs.
 */
export const browserTools = (manager: BrowserManager): ReadonlyArray<Tool> => [
  builtinTool({
    namespace: "browser",
    name: "open",
    codemode: true,
    description: "Open and bind a browserctl session for this agent session.",
    args: OpenArgs,
    permission: "browser",
    prepare: () => ({ check: { permission: "browser", subjects: ["browser_open"], patterns: ["browser_open"] }, plan: undefined }),
    run: async (args, run) => manager.open(run.sessionId, args as Readonly<Record<string, unknown>>, run),
  }),
  builtinTool({
    namespace: "browser",
    name: "close",
    codemode: true,
    description: "Close and unbind the active browserctl session for this agent session.",
    args: EmptyArgs,
    permission: "browser",
    prepare: () => ({ check: { permission: "browser", subjects: ["browser_close"], patterns: ["browser_close"] }, plan: undefined }),
    run: async (_args, run) => manager.close(run.sessionId, run),
  }),
  builtinTool({
    namespace: "browser",
    name: "status",
    codemode: true,
    description: "Inspect the status and live-view info of this session's bound browserctl session.",
    args: EmptyArgs,
    permission: "browser",
    prepare: () => ({ check: { permission: "browser", subjects: ["browser_status"], patterns: ["browser_status"] }, plan: undefined }),
    run: async (_args, run) => manager.status(run.sessionId, run),
  }),
  forwarded(
    manager,
    "navigate",
    "browser_navigate",
    "Navigate the bound browser session to a URL.",
    NavigateArgs,
    (args) => [typeof args.url === "string" ? args.url : "browser_navigate"],
  ),
  forwarded(manager, "navigate_back", "browser_navigate_back", "Go back to the previous page in browser history.", EmptyArgs),
  forwarded(manager, "snapshot", "browser_snapshot", "Capture an accessibility snapshot of the current page.", SnapshotArgs),
  forwarded(manager, "click", "browser_click", "Click an element on the current page.", ClickArgs),
  forwarded(manager, "type", "browser_type", "Type text into an editable element on the current page.", TypeArgs),
  forwarded(manager, "fill_form", "browser_fill_form", "Fill multiple form fields on the current page.", FillFormArgs),
  forwarded(manager, "press_key", "browser_press_key", "Press a keyboard key in the current page.", PressKeyArgs),
  forwarded(manager, "hover", "browser_hover", "Hover over an element on the current page.", HoverArgs),
  forwarded(manager, "select_option", "browser_select_option", "Select option(s) in a dropdown on the current page.", SelectOptionArgs),
  forwarded(manager, "wait_for", "browser_wait_for", "Wait for text to appear/disappear or a duration in seconds.", WaitForArgs),
  forwarded(manager, "take_screenshot", "browser_take_screenshot", "Take a screenshot of the current page (returns image content).", ScreenshotArgs),
  forwarded(manager, "evaluate", "browser_evaluate", "Evaluate a JavaScript function expression on the page or element.", EvaluateArgs),
  forwarded(manager, "tabs", "browser_tabs", "List, create, close, or select browser tabs.", TabsArgs),
  forwarded(manager, "console_messages", "browser_console_messages", "Read browser console messages.", ConsoleMessagesArgs),
  forwarded(manager, "network_requests", "browser_network_requests", "List browser network requests.", NetworkRequestsArgs),
]
