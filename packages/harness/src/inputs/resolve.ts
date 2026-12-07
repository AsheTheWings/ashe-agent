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
  validate: ({ profile, values, issues }) => {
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

    if (profile !== undefined && Object.hasOwn(values, "devPasswordFile")) {
      const githubKeys = ["githubClientId", "githubClientSecretFile", "githubCallbackUrl"] as const
      const githubMissing = githubKeys.filter((key) => (values[key] ?? null) === null)
      const passwordFile = values.devPasswordFile as string | null
      const apiTokenOnly = values.apiTokenOnly === true
      const ownerId = (values.githubOwnerId ?? null) as number | null
      if (profile === "production") {
        if (passwordFile !== null) {
          issues.push({ input: catalog.devPasswordFile.env, problem: "only applies to development" })
        }
        if (apiTokenOnly) {
          issues.push({ input: catalog.apiTokenOnly.env, problem: "only applies to development" })
        }
        if (Object.hasOwn(values, "githubOwnerId") && ownerId === null) {
          issues.push({ input: catalog.githubOwnerId.env, problem: "is required in the production profile" })
        }
        for (const key of githubMissing) {
          if (Object.hasOwn(values, key)) {
            issues.push({ input: catalog[key].env, problem: "is required in the production profile" })
          }
        }
      }
      if (profile === "development") {
        if (passwordFile !== null && Object.hasOwn(values, "devPassword")) {
          const password = values.devPassword as Redacted.Redacted<string> | null
          if (password !== null) {
            const text = Redacted.value(password)
            if (text.length < 15 || text.length > 256 || /[\r\n]/.test(text)) {
              issues.push({
                input: catalog.devPasswordFile.env,
                problem: "want a single-line password of 15 to 256 characters",
              })
            }
          }
        }
        if (apiTokenOnly) {
          const listenHost = values.listenHost
          if (typeof listenHost === "string" && listenHost !== "127.0.0.1" && listenHost !== "::1") {
            issues.push({
              input: catalog.listenHost.env,
              problem: "must be a loopback address (127.0.0.1 or ::1) when apiTokenOnly is enabled",
            })
          }
        } else {
          if (Object.hasOwn(values, "githubOwnerId") && ownerId === null) {
            issues.push({ input: catalog.githubOwnerId.env, problem: "is required in the development profile" })
          }
          if (githubMissing.length > 0 && githubMissing.length < githubKeys.length) {
            for (const key of githubMissing) {
              issues.push({ input: catalog[key].env, problem: "is required when configuring a GitHub OAuth app" })
            }
          }
          if (passwordFile === null && githubMissing.length === githubKeys.length) {
            issues.push({
              input: catalog.devPasswordFile.env,
              problem: "development needs a password file or a GitHub OAuth app",
            })
          }
        }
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
