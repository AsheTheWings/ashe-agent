import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { TitleRegistry } from "../src/titles/registry.ts"
import { fileSetup } from "../src/titles/setup.ts"

const title = (description: string, body: string) => `---\ndescription: ${description}\n---\n${body}`

/** A run-owned config directory holding the global instructions and a titles directory. */
const withConfig = (body: (config: string) => void) => {
  const config = mkdtempSync(join(tmpdir(), "ashe-agent-titles-"))
  mkdirSync(join(config, "titles"))
  writeFileSync(join(config, "AGENTS.md"), "GLOBAL")
  try {
    body(config)
  } finally {
    rmSync(config, { recursive: true, force: true })
  }
}

describe("title files", () => {
  test("titles.list reports present, absent, and refused title files, ignoring unconfigured files", () => {
    withConfig((config) => {
      const titlesDir = join(config, "titles")
      writeFileSync(join(titlesDir, "reviewer.md"), title("Reviews code", "REVIEW"))
      writeFileSync(join(titlesDir, "extra.md"), "---\ndescription: Extra\nmodel: test/alpha\n---\nEXTRA")
      writeFileSync(join(config, "target.md"), title("Linked", "LINKED"))
      symlinkSync(join(config, "target.md"), join(titlesDir, "linked.md"))
      writeFileSync(join(titlesDir, "stray.md"), title("No title", "STRAY"))
      const configured = {
        reviewer: { preferredSettings: { model: { id: "test/alpha" } } },
        plain: {},
        extra: {},
        linked: {},
      }
      const setup = fileSetup({
        titles: new TitleRegistry(configured, "reviewer", titlesDir),
        instructionsFile: join(config, "AGENTS.md"),
        skillRoots: [],
      })

      const listed = setup.titles()
      expect(listed.defaultTitle).toBe("reviewer")
      expect(listed.titles).toEqual([
        {
          key: "reviewer",
          title: "Reviewer",
          description: "Reviews code",
          preferredSettings: { model: { id: "test/alpha" } },
          titleFile: { state: "present" },
          builtin: true,
          providerId: null,
          toolsets: [],
        },
        {
          key: "plain",
          title: "Plain",
          description: null,
          preferredSettings: null,
          titleFile: { state: "absent" },
          builtin: true,
          providerId: null,
          toolsets: [],
        },
        {
          key: "extra",
          title: "Extra",
          description: null,
          preferredSettings: null,
          titleFile: { state: "refused", reason: 'its frontmatter holds "model", not only description' },
          builtin: true,
          providerId: null,
          toolsets: [],
        },
        {
          key: "linked",
          title: "Linked",
          description: null,
          preferredSettings: null,
          titleFile: { state: "refused", reason: "it is a symlink" },
          builtin: true,
          providerId: null,
          toolsets: [],
        },
      ])
      expect(listed.titles.map((item) => item.key)).not.toContain("stray")

      expect(setup.userInstructions(setup.resolve("reviewer"))).toMatchObject({ source: "title", path: join(titlesDir, "reviewer.md"), text: "REVIEW" })
      expect(setup.userInstructions(setup.resolve("plain"))).toMatchObject({ source: "global", path: join(config, "AGENTS.md"), text: "GLOBAL" })
      expect(() => setup.userInstructions(setup.resolve("linked"))).toThrow("it is a symlink")
      expect(() => setup.userInstructions(setup.resolve("extra"))).toThrow('its frontmatter holds "model"')
    })
  })

  test("a FIFO at a title file's path is refused without blocking", () => {
    withConfig((config) => {
      const titlesDir = join(config, "titles")
      const made = Bun.spawnSync(["mkfifo", join(titlesDir, "piped.md")])
      expect(made.exitCode).toBe(0)
      const setup = fileSetup({ titles: new TitleRegistry({ piped: {} }, null, titlesDir), instructionsFile: join(config, "AGENTS.md"), skillRoots: [] })
      expect(setup.titles().titles).toEqual([
        {
          key: "piped",
          title: "Piped",
          description: null,
          preferredSettings: null,
          titleFile: { state: "refused", reason: "it is not a regular file" },
          builtin: true,
          providerId: null,
          toolsets: [],
        },
      ])
      expect(() => setup.userInstructions(setup.resolve("piped"))).toThrow("it is not a regular file")
    })
  })
})
