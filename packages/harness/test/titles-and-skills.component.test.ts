import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SessionEvent } from "@ashe-agent/protocol"
import { TitleRegistry } from "../src/titles/registry.ts"
import { skillTool } from "../src/titles/skill-tool.ts"
import { fileSetup } from "../src/titles/setup.ts"
import type { Permission, Titles } from "../src/inputs/shapes.ts"
import type { ConfiguredModel } from "../src/models/registry.ts"
import { AgentHarness, agentModels, callTools, configuredModel, messageText, say, testTools } from "./support/agent.ts"

const skillText = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\nallowed-tools: touch\n---\nHow to ${name}.\n`

/** A harness whose setup reads a config directory of its own, outside the session's working directory. */
const withConfig = async (
  files: Record<string, string>,
  body: (h: AgentHarness, config: string) => Promise<void>,
  permission?: Permission,
  configOptions: { readonly titles?: Titles; readonly defaultTitle?: string; readonly models?: ReadonlyArray<ConfiguredModel> } = {},
) => {
  const config = mkdtempSync(join(tmpdir(), "ashe-agent-config-"))
  const write = (path: string, text: string) => {
    mkdirSync(join(config, path, ".."), { recursive: true })
    writeFileSync(join(config, path), text)
  }
  for (const [path, text] of Object.entries(files)) write(path, text)
  const skills = join(config, "skills")
  const h = new AgentHarness({
    tools: [...testTools(), skillTool([skills])],
    setup: fileSetup({
      titles: new TitleRegistry(configOptions.titles ?? {}, configOptions.defaultTitle ?? null, join(config, "titles")),
      instructionsFile: join(config, "AGENTS.md"),
      skillRoots: [skills],
    }),
    ...(configOptions.models === undefined ? {} : { models: configOptions.models }),
    ...(permission === undefined ? {} : { permission }),
  })
  try {
    await body(h, config)
  } finally {
    await h.cleanup()
    rmSync(config, { recursive: true, force: true })
  }
}

const bodies = (events: ReadonlyArray<SessionEvent>) => events.map((event) => event.event as Record<string, any>)
const ofType = (events: ReadonlyArray<SessionEvent>, type: string) => bodies(events).filter((event) => event.type === type)
const firstText = (h: AgentHarness, index = -1) => messageText(h.model.calls.at(index)!.call.messages[0]!)

describe("instructions and skills", () => {
  test("a session gets the global instructions and user skills, never its directory's AGENTS.md or skills", async () => {
    await withConfig({ "AGENTS.md": "Global rule: be brief.", "skills/brew-tea/SKILL.md": skillText("brew-tea", "Brews tea") }, async (h, config) => {
      const id = h.create()
      const dir = h.sessionDir(id)
      writeFileSync(join(dir, "AGENTS.md"), "PROJECT RULE")
      mkdirSync(join(dir, ".agents", "skills", "project-skill"), { recursive: true })
      writeFileSync(join(dir, ".agents", "skills", "project-skill", "SKILL.md"), skillText("project-skill", "PROJECT SKILL"))
      h.model.next(say("ok"))
      h.input(id, "hello")
      await h.turnsEnded(id, 1)
      const all = h.model.last().messages.map(messageText).join("\n")
      expect(firstText(h)).toContain("Global rule: be brief.")
      expect(firstText(h)).toContain(`- brew-tea: Brews tea (${join(config, "skills", "brew-tea")})`)
      expect(firstText(h)).not.toContain("How to brew-tea.")
      expect(all).not.toContain("PROJECT RULE")
      expect(all).not.toContain("PROJECT SKILL")
    })
  })

  test("the skill tool returns a skill's body and directory under the skill permission, and allowed-tools grants nothing", async () => {
    await withConfig(
      { "skills/brew-tea/SKILL.md": skillText("brew-tea", "Brews tea"), "skills/secret/SKILL.md": skillText("secret", "Hidden") },
      async (h, config) => {
        const id = h.create()
        h.model.next(
          callTools([
            { name: "skill", args: { name: "brew-tea" } },
            { name: "skill", args: { name: "nope" } },
            { name: "skill", args: { name: "secret" } },
            { name: "touch", args: { paths: ["x"] } },
          ]),
          say("done"),
        )
        h.input(id, "use skills")
        await h.turnsEnded(id, 1)
        const results = ofType(h.events(id), "TOOL_CALL_RESULT")
        expect(results[0]).toMatchObject({ outcome: "success", content: `Skill directory: ${join(config, "skills", "brew-tea")}\n\nHow to brew-tea.\n` })
        expect(results[1]).toMatchObject({ outcome: "failed", content: "There is no skill named nope." })
        expect(results[2]).toMatchObject({ outcome: "failed", content: expect.stringContaining("denied by configuration") })
        // The rules wholly deny edit, so the skill's allowed-tools cannot bring touch back.
        expect(results[3]).toMatchObject({ outcome: "failed", content: expect.stringMatching(/^`touch` is not offered in this request, so the call did not run\.\nOffered tools: .*skill/) })
      },
      { skill: { "*": "allow", secret: "deny" }, edit: "deny" },
    )
  })
})

describe("titles", () => {
  const warm = configuredModel("test/warm", { contextLimit: 200_000, temperatureCapable: true, settings: { temperature: 1 } })
  const title = (description: string, body: string) => `---\ndescription: ${description}\n---\n${body}`

  test("a title file replaces the global instructions, and its preferred settings and permission apply", async () => {
    await withConfig(
      { "AGENTS.md": "GLOBAL", "titles/helper.md": title("Helps", "HELPER BODY") },
      async (h, config) => {
        const id = h.create({ title: "helper" })
        expect(h.hub.summary(id)).toMatchObject({
          agent: { title: "helper", model: { id: warm.id, temperature: 0.25, reasoningEffort: null } },
        })
        writeFileSync(join(config, "titles", "helper.md"), title("Helps", "EDITED BODY"))
        h.model.next(callTools([{ name: "touch", args: { paths: ["x"] } }]), say("done"))
        h.input(id, "go")
        await h.turnsEnded(id, 1)
        expect(h.model.calls.map((entry) => entry.call.temperature)).toEqual([0.25, 0.25])
        expect(firstText(h)).toContain("HELPER BODY")
        expect(firstText(h)).not.toContain("GLOBAL")
        // The edit before the first input reaches the model as a diff after the seed's version.
        expect(firstText(h)).toContain("-HELPER BODY\n\\ No newline at end of file\n+EDITED BODY")
        expect(ofType(h.events(id), "TOOL_CALL_RESULT")[0]).toMatchObject({ outcome: "failed", content: expect.stringContaining("denied by configuration") })
        expect(() => h.create({ title: "missing" })).toThrow("no title missing")
      },
      undefined,
      {
        titles: {
          helper: {
            preferredSettings: { model: { id: warm.id, temperature: 0.25 } },
            permission: { edit: { "*": "deny", kept: "allow" } },
          },
        },
        models: [agentModels[0]!, warm],
      },
    )
  })

  test("title selection applies preferredSettings on first visit, remembers settings per title across switches, and resets settings on model change", async () => {
    const fast = configuredModel("test/fast", {
      temperatureCapable: true,
      efforts: ["low", "high"],
      settings: { temperature: 0.1, reasoningEffort: "low" },
    })
    const deep = configuredModel("test/deep", {
      temperatureCapable: true,
      efforts: ["low", "medium"],
      settings: { temperature: 0.6 },
    })
    await withConfig(
      {},
      async (h) => {
        const id = h.create({ title: "planner" })
        expect(h.hub.summary(id)).toMatchObject({
          selection: {
            title: "planner",
            model: { id: fast.id, temperature: 0.25, reasoningEffort: "high" },
            maxCheckpointWindowSize: null,
          },
        })
        h.model.next(say("one"))
        h.input(id, "one")
        await h.turnsEnded(id, 1)
        expect(h.model.last()).toMatchObject({ model: fast.id, temperature: 0.25, reasoning: { effort: "high" } })

        // Manually switching model under planner resets temperature/effort to null (deep's defaults).
        h.model.next(say("two"))
        h.hub.input(id, "two", "steer", h.sender, {
          selection: { model: { id: deep.id } },
        })
        await h.turnsEnded(id, 2)
        expect(h.model.last()).toMatchObject({ model: deep.id, temperature: 0.6, reasoning: { effort: "medium" } })

        // Explicitly setting effort to low is remembered for planner.
        h.model.next(say("three"))
        h.hub.input(id, "three", "steer", h.sender, {
          selection: { model: { reasoningEffort: "low" } },
        })
        await h.turnsEnded(id, 3)
        expect(h.model.last().reasoning).toEqual({ effort: "low", summary: "auto" })

        // Switching to an unvisited title with preferredSettings applies writer's preferred settings.
        h.model.next(say("four"))
        h.hub.input(id, "four", "steer", h.sender, {
          selection: { title: "writer" },
        })
        await h.turnsEnded(id, 4)
        expect(h.model.last()).toMatchObject({ model: fast.id, temperature: 0.4, reasoning: { effort: "low" } })

        // Switching back to planner restores its remembered settings (deep.id, low effort).
        h.model.next(say("five"))
        h.hub.input(id, "five", "steer", h.sender, {
          selection: { title: "planner" },
        })
        await h.turnsEnded(id, 5)
        expect(h.model.last()).toMatchObject({ model: deep.id, temperature: 0.6, reasoning: { effort: "low" } })

        // Switching to unvisited untitled (no preferredSettings) keeps current session model settings.
        h.model.next(say("six"))
        h.hub.input(id, "six", "steer", h.sender, {
          selection: { title: "untitled" },
        })
        await h.turnsEnded(id, 6)
        expect(h.model.last()).toMatchObject({ model: deep.id, reasoning: { effort: "low" } })

        // Fork preserves remembered per-title settings.
        const fork = h.hub.fork(id, undefined)
        expect(fork.titleSettings.planner).toEqual({
          model: { id: deep.id, temperature: null, reasoningEffort: "low" },
          maxCheckpointWindowSize: null,
        })
        expect(fork.titleSettings.writer).toEqual({
          model: { id: fast.id, temperature: 0.4, reasoningEffort: "low" },
          maxCheckpointWindowSize: null,
        })
      },
      undefined,
      {
        titles: {
          planner: {
            preferredSettings: {
              model: { id: fast.id, temperature: 0.25, reasoningEffort: "high" },
            },
          },
          writer: {
            preferredSettings: {
              model: { id: fast.id, temperature: 0.4, reasoningEffort: "low" },
            },
          },
        },
        models: [fast, deep],
      },
    )
  })

  test("sessions without a title run as the default title, else as untitled with the global instructions", async () => {
    await withConfig(
      { "AGENTS.md": "GLOBAL", "titles/writer.md": title("Writes", "WRITER BODY") },
      async (h) => {
        const id = h.create()
        expect(h.hub.summary(id).agent.title).toBe("writer")
        h.model.next(say("ok"))
        h.input(id, "hi")
        await h.turnsEnded(id, 1)
        expect(firstText(h)).toContain("WRITER BODY")
      },
      undefined,
      { titles: { writer: {} }, defaultTitle: "writer" },
    )
    await withConfig({ "AGENTS.md": "GLOBAL" }, async (h) => {
      const id = h.create()
      expect(h.hub.summary(id)).toMatchObject({
        agent: { title: "untitled", model: { id: agentModels[0]!.id, temperature: null, reasoningEffort: null } },
      })
      h.model.next(say("ok"))
      h.input(id, "hi")
      await h.turnsEnded(id, 1)
      expect(firstText(h)).toContain("GLOBAL")
      expect(h.model.last().temperature).toBeUndefined()
    }, undefined, { titles: { writer: {} } })
  })

  test("a title without a title file has the global instructions, and a refused title file fails creation", async () => {
    await withConfig(
      { "AGENTS.md": "GLOBAL", "titles/broken.md": "---\nmode: primary\n---\nBROKEN" },
      async (h) => {
        const id = h.create({ title: "plain" })
        h.model.next(say("ok"))
        h.input(id, "hi")
        await h.turnsEnded(id, 1)
        expect(firstText(h)).toContain("GLOBAL")
        expect(() => h.create({ title: "broken" })).toThrow('its frontmatter holds "mode", not only description')
      },
      undefined,
      { titles: { plain: {}, broken: {} } },
    )
  })

  test("title-only ownership renders foreign work with its source and drops an earlier title's seed instructions", async () => {
    const only = configuredModel("test/title", { contextLimit: 200_000 })
    await withConfig(
      { "titles/alpha.md": title("Alpha", "ALPHA BODY"), "titles/beta.md": title("Beta", "BETA BODY") },
      async (h) => {
        const id = h.create({ title: "alpha" })
        h.model.next(say("alpha reply"), say("beta reply"), say("alpha again"))
        h.input(id, "first")
        await h.turnsEnded(id, 1)
        h.hub.input(id, "second", "steer", h.sender, { selection: { title: "beta" } })
        await h.turnsEnded(id, 2)
        const beta = h.model.last().messages.map(messageText).join("\n")
        expect(beta).toContain(`Source session: \`${id}\`; title: \`alpha\`; model: \`test/title\``)
        expect(beta).toContain('<agent model_id="test/title">\nalpha reply\n</agent>')
        expect(beta).toContain("BETA BODY")
        expect(beta).not.toContain("ALPHA BODY")

        h.hub.input(id, "third", "steer", h.sender, { selection: { title: "alpha" } })
        await h.turnsEnded(id, 3)
        const alpha = h.model.last().messages.map(messageText).join("\n")
        expect(alpha).toContain(`Source session: \`${id}\`; title: \`beta\`; model: \`test/title\``)
        expect(alpha).toContain('<agent model_id="test/title">\nbeta reply\n</agent>')
        expect(alpha).toContain("ALPHA BODY")
      },
      undefined,
      { titles: { alpha: {}, beta: {} }, models: [only] },
    )
  })

  test("a title file created, edited, and deleted mid-session gives the full title text, a diff, then the global text", async () => {
    await withConfig(
      { "AGENTS.md": "GLOBAL RULE" },
      async (h, config) => {
        const file = join(config, "titles", "code-helper.md")
        const lastInput = () => messageText(h.model.last().messages.at(-1)!)
        const id = h.create({ title: "code-helper" })
        h.model.next(say("one"))
        h.input(id, "t1")
        await h.turnsEnded(id, 1)
        expect(firstText(h)).toContain("# User Instructions\n\nThe user's standing instructions for this session.\n\nGLOBAL RULE")
        expect(firstText(h)).toContain("- Your title: Code Helper")

        mkdirSync(join(config, "titles"), { recursive: true })
        writeFileSync(file, title("Helps with code", "Use tabs.\n"))
        h.model.next(say("two"))
        h.input(id, "t2")
        await h.turnsEnded(id, 2)
        expect(lastInput()).toContain(
          "# User Instructions Changed\n\nThe user instructions are now the instructions for your title, Code Helper, in place of the global user instructions. Follow these instead of the earlier ones:\n\nUse tabs.",
        )

        writeFileSync(file, title("Helps with code", "Use tabs.\nWrap at 100 columns.\n"))
        h.model.next(say("three"))
        h.input(id, "t3")
        await h.turnsEnded(id, 3)
        expect(lastInput()).toContain(`\`\`\`diff\n--- ${file}\n+++ ${file}\n`)
        expect(lastInput()).toContain(" Use tabs.\n+Wrap at 100 columns.")

        h.model.next(say("same"))
        h.input(id, "t4")
        await h.turnsEnded(id, 4)
        expect(lastInput()).toBe("<user>\nt4\n</user>")

        unlinkSync(file)
        h.model.next(say("four"))
        h.input(id, "t5")
        await h.turnsEnded(id, 5)
        expect(lastInput()).toContain(
          "The user instructions are now the global user instructions, in place of the instructions for your title, Code Helper. Follow these instead of the earlier ones:\n\nGLOBAL RULE",
        )

        // A directory in the global file's place is a present source that cannot be read.
        unlinkSync(join(config, "AGENTS.md"))
        mkdirSync(join(config, "AGENTS.md"))
        h.model.next(say("five"))
        h.input(id, "t6")
        await h.turnsEnded(id, 6)
        const error = ofType(h.events(id), "SESSION_ERROR")[0]!
        expect(error).toMatchObject({ code: "user_instructions_unreadable" })
        expect(error.message).toContain(join(config, "AGENTS.md"))
        expect(lastInput()).toBe("<user>\nt6\n</user>")
        expect(ofType(h.events(id), "RUN_FINISHED")).toHaveLength(6)
        rmSync(join(config, "AGENTS.md"), { recursive: true })
        writeFileSync(join(config, "AGENTS.md"), "GLOBAL RULE, LONGER NOW")

        const implicit = h.create()
        expect(h.hub.summary(implicit).agent.title).toBe("untitled")
        h.model.next(say("plain"))
        h.input(implicit, "hi")
        await h.turnsEnded(implicit, 1)
        expect(firstText(h)).toContain("GLOBAL RULE, LONGER NOW")
        expect(firstText(h)).not.toContain("Your title")
      },
      undefined,
      { titles: { "code-helper": {} } },
    )
  })
})
