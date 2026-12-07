import { Redacted } from "effect"
import { createInputResolver, type InputsOf, type ResolutionOf } from "@ashe-agent/platform/inputs"
import { cliCatalog, type CliCatalog, type CliProcess } from "./catalog.ts"

const resolver = createInputResolver<CliProcess, CliCatalog>(cliCatalog, {
  configFileKey: "cliConfigFile",
  validate: ({ values, issues }) => {
    if (Object.hasOwn(values, "cliToken")) {
      const token = values.cliToken as Redacted.Redacted<string> | null
      if (token !== null && Redacted.value(token).length === 0) {
        issues.push({ input: cliCatalog.cliTokenFile.env, problem: "must not be empty" })
      }
    }
  },
})

export type CliInputs = InputsOf<CliCatalog, "cli">
export type CliResolution = ResolutionOf<CliCatalog, "cli">

export const resolveCliProcessInputs = resolver.resolveInputs
