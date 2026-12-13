import { Redacted, Result } from "effect"
import {
  createInputResolver,
  readProtectedFile,
  type FileRead,
  type InputIssue,
  type InputsOf,
  type ResolutionOf,
  type Sources,
} from "@ashe-agent/platform/inputs"
import { modelConfigIssues, type ModelConfig } from "../models/registry.ts"
import { catalog, type Catalog, type Process } from "./catalog.ts"

export { readProtectedFile, type FileRead, type InputIssue, type Sources }

export type Inputs<P extends Process> = InputsOf<Catalog, P>
export type Resolution<P extends Process> = ResolutionOf<Catalog, P>

const resolver = createInputResolver<Process, Catalog>(catalog, {
  configFileKey: "configFile",
  validate: ({ values, issues }) => {
    const related: ReadonlyArray<keyof ModelConfig> = [
      "providers",
      "defaultModel",
      "titles",
      "defaultTitle",
      "auxiliaryModels",
    ]
    if (related.every((key) => Object.hasOwn(values, key))) {
      for (const issue of modelConfigIssues(values as unknown as ModelConfig)) {
        issues.push({ input: catalog[issue.key].env, problem: issue.problem })
      }
    }
  },
})

export const resolveInputs = resolver.resolveInputs

/**
 * Reads each provider's protected API key file: the keys by provider id,
 * redacted, or one problem per refused file, naming the provider and the
 * file, never a value.
 */
export const readProviderKeys = (
  providers: Readonly<Record<string, { readonly apiKeyFile: string }>>,
  readFile: Sources["readFile"],
): Result.Result<ReadonlyMap<string, Redacted.Redacted<string>>, ReadonlyArray<InputIssue>> => {
  const keys = new Map<string, Redacted.Redacted<string>>()
  const issues: Array<InputIssue> = []
  for (const [provider, { apiKeyFile }] of Object.entries(providers)) {
    const read = readProtectedFile(apiKeyFile, readFile)
    if (Result.isFailure(read)) {
      issues.push({
        input: catalog.providers.env,
        problem: `the provider ${provider}'s apiKeyFile ${apiKeyFile} ${read.failure}`,
      })
    } else {
      keys.set(provider, read.success)
    }
  }
  return issues.length === 0 ? Result.succeed(keys) : Result.fail(issues)
}
