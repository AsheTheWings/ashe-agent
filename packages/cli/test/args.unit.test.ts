import { describe, expect, test } from "bun:test"
import {
  buildSelectionPatch,
  normalizeServerUrl,
  parseCommandFlags,
  parseGlobalArgv,
  parseIntFlag,
  parseNumberFlag,
  parseQuestionResult,
  UsageError,
} from "../src/args.ts"

describe("normalizeServerUrl", () => {
  test("converts http/https to ws/wss and appends /v1/ws when path is empty", () => {
    expect(normalizeServerUrl("http://127.0.0.1:4193")).toBe("ws://127.0.0.1:4193/v1/ws")
    expect(normalizeServerUrl("https://agent.example.com/")).toBe("wss://agent.example.com/v1/ws")
    expect(normalizeServerUrl("ws://127.0.0.1:4193")).toBe("ws://127.0.0.1:4193/v1/ws")
    expect(normalizeServerUrl("wss://agent.example.com/custom/ws")).toBe("wss://agent.example.com/custom/ws")
  })

  test("rejects malformed URLs and non-http/ws schemes", () => {
    expect(() => normalizeServerUrl("not a url")).toThrow(UsageError)
    expect(() => normalizeServerUrl("ftp://127.0.0.1:21/v1/ws")).toThrow(UsageError)
  })
})

describe("parseGlobalArgv", () => {
  test("accepts global options before and after the subcommand and respects --", () => {
    const parsed = parseGlobalArgv([
      "--home=/tmp/aa-home",
      "--server",
      "http://127.0.0.1:4193",
      "send",
      "s1",
      "--json",
      "--mode",
      "steer",
      "--",
      "--json",
      "--home",
      "literal",
    ])
    expect(parsed.global).toEqual({
      home: "/tmp/aa-home",
      server: "http://127.0.0.1:4193",
      json: true,
    })
    expect(parsed.command).toBe("send")
    expect(parsed.args).toEqual(["s1", "--mode", "steer", "--", "--json", "--home", "literal"])
    expect(parsed.help).toBe(false)
    expect(parsed.version).toBe(false)
  })

  test("recognizes version and help forms", () => {
    expect(parseGlobalArgv(["--version"]).version).toBe(true)
    expect(parseGlobalArgv(["version"]).version).toBe(true)
    expect(parseGlobalArgv(["--help"]).help).toBe(true)
    expect(parseGlobalArgv(["help", "exec"])).toMatchObject({ help: true, command: "exec" })
    expect(parseGlobalArgv([])).toMatchObject({ command: null, help: false, version: false })
  })

  test("rejects global value flags missing an argument", () => {
    expect(() => parseGlobalArgv(["--home"])).toThrow(UsageError)
    expect(() => parseGlobalArgv(["--token-file"])).toThrow(UsageError)
  })
})

describe("parseCommandFlags and typed flag parsers", () => {
  test("parses repeatable value flags, booleans, equals syntax, and -- passthrough", () => {
    const f = parseCommandFlags(
      ["s1", "--attach", "/a.png", "--attach=/b.txt", "--wait", "--", "--not-a-flag"],
      { valueFlags: ["--attach"], boolFlags: ["--wait"] },
    )
    expect(f.positionals).toEqual(["s1", "--not-a-flag"])
    expect(f.values.get("--attach")).toEqual(["/a.png", "/b.txt"])
    expect(f.booleans.has("--wait")).toBe(true)
  })

  test("rejects unknown options and missing values", () => {
    expect(() => parseCommandFlags(["--bogus"], {})).toThrow(UsageError)
    expect(() => parseCommandFlags(["--model"], { valueFlags: ["--model"] })).toThrow(UsageError)
  })

  test("validates integer and numeric boundaries", () => {
    const f = parseCommandFlags(["--limit", "50", "--temp", "0.25", "--bad-int", "1.5", "--bad-num", "NaN"], {
      valueFlags: ["--limit", "--temp", "--bad-int", "--bad-num"],
    })
    expect(parseIntFlag(f, "--limit", { min: 1, max: 200 })).toBe(50)
    expect(parseNumberFlag(f, "--temp")).toBe(0.25)
    expect(() => parseIntFlag(f, "--limit", { max: 10 })).toThrow(UsageError)
    expect(() => parseIntFlag(f, "--bad-int")).toThrow(UsageError)
    expect(() => parseNumberFlag(f, "--bad-num")).toThrow(UsageError)
  })
})

describe("buildSelectionPatch", () => {
  test("merges CLI flags over defaults and omits empty patch", () => {
    const empty = parseCommandFlags([], { valueFlags: ["--model", "--title", "--effort", "--temperature", "--max-window"] })
    expect(buildSelectionPatch(empty)).toBeUndefined()
    expect(
      buildSelectionPatch(empty, { model: "openai/gpt-5", title: "coder", maxCheckpointWindowSize: 120_000 }),
    ).toEqual({
      title: "coder",
      model: { id: "openai/gpt-5" },
      maxCheckpointWindowSize: 120_000,
    })

    const override = parseCommandFlags(
      ["--model", "null", "--effort", "high", "--temperature", "0.1", "--max-window", "64000"],
      { valueFlags: ["--model", "--title", "--effort", "--temperature", "--max-window"] },
    )
    expect(buildSelectionPatch(override, { model: "openai/gpt-5", title: "coder" })).toEqual({
      title: "coder",
      model: { id: null, reasoningEffort: "high", temperature: 0.1 },
      maxCheckpointWindowSize: 64_000,
    })
  })
})

describe("parseQuestionResult", () => {
  const spec = {
    valueFlags: ["--answers-json", "--answer", "--note", "--skip"],
    boolFlags: ["--reply-by-message"],
  }

  test("parses --reply-by-message", () => {
    const f = parseCommandFlags(["--reply-by-message"], spec)
    expect(parseQuestionResult(f)).toEqual({ kind: "repliedByMessage" })
  })

  test("parses --answer, --note, and --skip into protocol QuestionAnswer entries", () => {
    const f = parseCommandFlags(
      ["--answer", "q1=Option A", "--note", "q1=prefer A", "--note", "q2=custom", "--skip", "q3"],
      spec,
    )
    expect(parseQuestionResult(f)).toEqual({
      kind: "answered",
      answers: [
        { id: "q1", selection: "Option A", note: "prefer A" },
        { id: "q2", note: "custom" },
        { id: "q3" },
      ],
    })
  })

  test("accepts array, { answers }, and full QuestionsActionResult in --answers-json", () => {
    expect(parseQuestionResult(parseCommandFlags(["--answers-json", '[{"id":"q1","selection":"Left"}]'], spec))).toEqual({
      kind: "answered",
      answers: [{ id: "q1", selection: "Left" }],
    })
    expect(
      parseQuestionResult(parseCommandFlags(["--answers-json", '{"answers":[{"id":"q1","note":"ok"}]}'], spec)),
    ).toEqual({
      kind: "answered",
      answers: [{ id: "q1", note: "ok" }],
    })
    expect(
      parseQuestionResult(parseCommandFlags(["--answers-json", '{"kind":"repliedByMessage"}'], spec)),
    ).toEqual({ kind: "repliedByMessage" })
  })

  test("rejects malformed JSON, invalid schema, empty input, and conflicting flags", () => {
    expect(() => parseQuestionResult(parseCommandFlags([], spec))).toThrow(UsageError)
    expect(() => parseQuestionResult(parseCommandFlags(["--reply-by-message", "--skip", "q1"], spec))).toThrow(UsageError)
    expect(() => parseQuestionResult(parseCommandFlags(["--answers-json", "{not-json"], spec))).toThrow(UsageError)
    expect(() => parseQuestionResult(parseCommandFlags(["--answers-json", '{"kind":"unknown"}'], spec))).toThrow(UsageError)
    expect(() => parseQuestionResult(parseCommandFlags(["--answers-json", '[{"selection":"no-id"}]'], spec))).toThrow(UsageError)
    expect(() => parseQuestionResult(parseCommandFlags(["--answer", "missing-equals"], spec))).toThrow(UsageError)
    expect(() => parseQuestionResult(parseCommandFlags(["--answer", "q1=A", "--skip", "q1"], spec))).toThrow(UsageError)
  })
})
