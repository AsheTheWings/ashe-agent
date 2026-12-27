import { Redacted, Result } from "effect"
import {
  createInputResolver,
  readProtectedFile,
  validateTelemetryInputs,
  type FileRead,
  type InputIssue,
  type InputsOf,
  type ResolutionOf,
  type Sources,
} from "@ashe-agent/platform/inputs"
import { modelConfigIssues, type ModelConfig } from "../models/registry.ts"
import { validateRemoteWebSocketUrl } from "../remote/url.ts"
import { catalog, type Catalog, type Process } from "./catalog.ts"

export { readProtectedFile, type FileRead, type InputIssue, type Sources }

export type Inputs<P extends Process> = InputsOf<Catalog, P>
export type Resolution<P extends Process> = ResolutionOf<Catalog, P>

const resolver = createInputResolver<Process, Catalog>(catalog, {
  configFileKey: "configFile",
  validate: ({ process, values, explicitKeys, issues }) => {
    if (process === "serve" || process === "telemetry") {
      validateTelemetryInputs({ explicitKeys, values, issues })
    }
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
    if (process === "serve" && Object.hasOwn(values, "connections")) {
      const connections = values.connections as Readonly<
        Record<string, { readonly url: string; readonly tokenFile: string; readonly enabled?: boolean }>
      >
      for (const [name, entry] of Object.entries(connections)) {
        const checked = validateRemoteWebSocketUrl(entry.url)
        if (Result.isFailure(checked)) {
          issues.push({
            input: catalog.connections.env,
            problem: `connection ${name}'s url ${checked.failure}`,
          })
        }
      }
    }
    if (process === "serve") {
      const apiKeyFile = values.imageGenApiKeyFile as string | null | undefined
      if (apiKeyFile !== null && apiKeyFile !== undefined) {
        const model = (values.imageGenModel as string | null | undefined) ?? null
        const models = (values.imageGenModels as Readonly<Record<string, unknown>> | null | undefined) ?? {}
        const modelIds = Object.keys(models)
        if (modelIds.length > 0 && model !== null) {
          if (!Object.hasOwn(models, model)) {
            issues.push({
              input: catalog.imageGenModel.env,
              problem: `imageGenModel ${JSON.stringify(model)} must be a key in imageGenModels (${modelIds.join(", ")})`,
            })
          }
        } else if (modelIds.length === 0 && model === null) {
          issues.push({
            input: catalog.imageGenModel.env,
            problem: "at least one image generation model must be configured via imageGenModel or imageGenModels when imageGenApiKeyFile is set",
          })
        }
      }
      const provider = values.webSearchProvider
      if (provider === "vertex" && !values.vertexApiKeyFile) {
        issues.push({
          input: catalog.vertexApiKeyFile.env,
          problem: 'must be set when webSearchProvider is "vertex"',
        })
      } else if (provider === "exa" && !values.exaApiKeyFile) {
        issues.push({
          input: catalog.exaApiKeyFile.env,
          problem: 'must be set when webSearchProvider is "exa"',
        })
      }
      const browserctlUrl = values.browserctlUrl as string | null | undefined
      const browserctlTokenFile = values.browserctlTokenFile as string | null | undefined
      if ((browserctlUrl !== null && browserctlUrl !== undefined) !== (browserctlTokenFile !== null && browserctlTokenFile !== undefined)) {
        issues.push({
          input: browserctlUrl ? catalog.browserctlTokenFile.env : catalog.browserctlUrl.env,
          problem: "must be set when the other browserctl setting is configured",
        })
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

/**
 * Reads every enabled remote connection's protected connector token file,
 * validating non-empty single-line content without printing secret values.
 */
export const readConnectionTokens = (
  connections: Readonly<
    Record<string, { readonly url: string; readonly tokenFile: string; readonly enabled?: boolean }>
  >,
  readFile: Sources["readFile"],
): Result.Result<ReadonlyMap<string, Redacted.Redacted<string>>, ReadonlyArray<InputIssue>> => {
  const tokens = new Map<string, Redacted.Redacted<string>>()
  const issues: Array<InputIssue> = []
  for (const [name, entry] of Object.entries(connections)) {
    if (entry.enabled === false) continue
    const read = readProtectedFile(entry.tokenFile, readFile)
    if (Result.isFailure(read)) {
      issues.push({
        input: catalog.connections.env,
        problem: `connection ${name}'s tokenFile ${entry.tokenFile} ${read.failure}`,
      })
      continue
    }
    const raw = Redacted.value(read.success)
    if (raw.length === 0 || /[\r\n]/.test(raw)) {
      issues.push({
        input: catalog.connections.env,
        problem: `connection ${name}'s tokenFile ${entry.tokenFile} must hold a non-empty single-line connector token`,
      })
      continue
    }
    tokens.set(name, read.success)
  }
  return issues.length === 0 ? Result.succeed(tokens) : Result.fail(issues)
}
