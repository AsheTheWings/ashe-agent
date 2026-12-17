import { Redacted, Result, Schema } from "effect"
import { decodeProtectedSecret, type SecretStorageOptions } from "../secrets/storage.ts"
import type { Profile } from "./shapes.ts"
import type { ConfigurationInput, Dirs, Input, InputCatalog, ProtectedInput } from "./types.ts"

/** What reading a file found. `mode` is the file's permission bits. */
export type FileRead =
  | { readonly kind: "absent" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ok"; readonly text: string; readonly mode: number; readonly aclProtected?: boolean }

/** Everything the resolver reads, so it stays free of the filesystem and process state. */
export interface Sources {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly dirs: Dirs
  readonly readFile: (path: string) => FileRead
}

/** One problem with one input, named by its process input or config key; never its value. */
export interface InputIssue {
  readonly input: string
  readonly problem: string
}

type ValueOf<I> =
  I extends ProtectedInput<Schema.Top, string>
    ? Redacted.Redacted<string> | null
    : I extends ConfigurationInput<infer S, string>
      ? S["Type"]
      : never

export type UsedBy<C extends InputCatalog<string>, P extends string> = {
  [K in keyof C]: P extends C[K]["processes"][number] ? K : never
}[keyof C]

/** The typed inputs one process receives from catalog `C`. */
export type InputsOf<C extends InputCatalog<string>, P extends string> = {
  readonly [K in UsedBy<C, P>]: ValueOf<C[K]>
}

export type ResolutionOf<C extends InputCatalog<string>, P extends string> =
  | { readonly ok: true; readonly profile: Profile; readonly inputs: InputsOf<C, P> }
  | { readonly ok: false; readonly issues: ReadonlyArray<InputIssue> }

const decode = (schema: Schema.Top, value: unknown): Result.Result<unknown, string> => {
  const result = Schema.decodeUnknownResult(schema as Schema.Codec<unknown, unknown>)(value, {
    errors: "all",
    onExcessProperty: "error",
  })
  return Result.isSuccess(result) ? Result.succeed(result.success) : Result.fail(result.failure.message)
}

const fromProcessInput = (input: ConfigurationInput<Schema.Top, string>, raw: string): Result.Result<unknown, string> => {
  if (input.codec === "string") return Result.succeed(raw)
  try {
    return Result.succeed(JSON.parse(raw))
  } catch {
    return Result.fail("must be JSON")
  }
}

/**
 * Reads a protected file: its bytes, redacted, or the problem that refuses
 * it. On POSIX a file its group or others can access is refused; on Windows
 * a file without an owner-only NTFS DACL is refused. App-managed DPAPI
 * envelopes are decrypted transparently.
 */
export const readProtectedFile = (
  path: string,
  readFile: Sources["readFile"],
  options: SecretStorageOptions = {},
): Result.Result<Redacted.Redacted<string>, string> => {
  const read = readFile(path)
  if (read.kind === "absent") return Result.fail("names a file that does not exist")
  if (read.kind === "error") return Result.fail(`names an unreadable file: ${read.message}`)
  const platform = options.platform ?? process.platform
  if (platform === "win32" || read.aclProtected !== undefined) {
    if (read.aclProtected !== true) return Result.fail("names a file whose NTFS ACL allows non-owner access")
  } else if ((read.mode & 0o077) !== 0) {
    return Result.fail("names a file that its group or others can access")
  }
  try {
    const text = decodeProtectedSecret(read.text, options)
    return Result.succeed(Redacted.make(text))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return Result.fail(`holds an unreadable protected secret: ${message}`)
  }
}

/** The default every profile shares, used when no valid profile selects one. */
const sharedDefault = (input: ConfigurationInput<Schema.Top, string>, dirs: Dirs): Result.Result<unknown, undefined> => {
  const development = input.defaults.development
  const production = input.defaults.production
  if (development === undefined || production === undefined) return Result.fail(undefined)
  const value = development(dirs)
  return JSON.stringify(value) === JSON.stringify(production(dirs)) ? Result.succeed(value) : Result.fail(undefined)
}

export type InputValidator<P extends string> = (context: {
  readonly process: P
  readonly profile: Profile | undefined
  readonly values: Readonly<Record<string, unknown>>
  readonly explicitKeys: ReadonlySet<string>
  readonly issues: Array<InputIssue>
}) => void

/**
 * Creates a typed layered input resolver for one package-owned catalog slice.
 * Layers, lowest first: schema defaults < config file < protected files < process input.
 */
export const createInputResolver = <P extends string, C extends InputCatalog<P>>(
  catalog: C,
  options: {
    readonly configFileKey: keyof C & string
    readonly validate?: InputValidator<P>
  },
) => {
  const entries = Object.entries(catalog) as ReadonlyArray<[string, Input<P>]>
  const configFileInput = catalog[options.configFileKey] as ConfigurationInput<Schema.Top, P>
  const profileInput = catalog.profile as ConfigurationInput<Schema.Top, P> | undefined
  const homeInput = catalog.home as ConfigurationInput<Schema.Top, P> | undefined

  const configFileProblem = (key: string): string | undefined => {
    const input = catalog[key]
    if (input === undefined) return "is not an input"
    if (input.class === "protected") return "is protected and is read only from its file"
    if (!input.configFile) return "cannot be set by the config file"
    return undefined
  }

  const readConfigFile = (
    path: string,
    sources: Sources,
    issues: Array<InputIssue>,
  ): Readonly<Record<string, unknown>> => {
    const read = sources.readFile(path)
    if (read.kind === "absent") return {}
    if (read.kind === "error") {
      issues.push({ input: configFileInput.env, problem: `config file is unreadable: ${read.message}` })
      return {}
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(read.text)
    } catch {
      issues.push({ input: configFileInput.env, problem: "config file is not valid JSON" })
      return {}
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      issues.push({ input: configFileInput.env, problem: "config file must hold a JSON object" })
      return {}
    }
    const config = parsed as Record<string, unknown>
    for (const key of Object.keys(config)) {
      const problem = configFileProblem(key)
      if (problem !== undefined) issues.push({ input: `config file key ${JSON.stringify(key)}`, problem })
    }
    return config
  }

  const resolveInputs = <Pr extends P>(process: Pr, sources: Sources): ResolutionOf<C, Pr> => {
    const issues: Array<InputIssue> = []

    const needsProfile =
      profileInput !== undefined && (profileInput.processes as ReadonlyArray<string>).includes(process)
    let profile: Profile | undefined
    if (needsProfile && profileInput !== undefined) {
      const rawProfile = sources.env[profileInput.env]
      let profileResult: Result.Result<unknown, string>
      if (rawProfile !== undefined) {
        profileResult = decode(profileInput.schema, rawProfile)
      } else {
        const fallback = profileInput.defaults.production ?? profileInput.defaults.development
        profileResult =
          fallback === undefined
            ? Result.fail("is required")
            : decode(profileInput.schema, fallback(sources.dirs))
      }
      profile = Result.isSuccess(profileResult) ? (profileResult.success as Profile) : undefined
      if (Result.isFailure(profileResult)) issues.push({ input: profileInput.env, problem: profileResult.failure })
    } else {
      profile = "development"
    }

    let resolvedHome: string | null = sources.dirs.asheAgentHome ?? null
    let homeInvalid = false
    if (homeInput !== undefined) {
      const rawHome = sources.env[homeInput.env]
      if (rawHome !== undefined) {
        const homeDecoded = decode(homeInput.schema, rawHome)
        if (Result.isFailure(homeDecoded)) {
          homeInvalid = true
          issues.push({ input: homeInput.env, problem: homeDecoded.failure })
        } else {
          resolvedHome = homeDecoded.success as string | null
        }
      }
    }
    const effectiveDirs: Dirs = { ...sources.dirs, asheAgentHome: resolvedHome }

    const values: Record<string, unknown> = {
      ...(needsProfile ? { profile } : {}),
      ...(homeInput !== undefined ? { home: resolvedHome } : {}),
    }
    const explicitKeys = new Set<string>()

    const resolveConfig = (
      key: string,
      input: ConfigurationInput<Schema.Top, P>,
      config: Readonly<Record<string, unknown>>,
    ) => {
      const raw = sources.env[input.env]
      let candidate: Result.Result<unknown, string>
      if (raw !== undefined) {
        explicitKeys.add(key)
        candidate = fromProcessInput(input, raw)
      } else if (input.configFile && Object.hasOwn(config, key)) {
        explicitKeys.add(key)
        candidate = Result.succeed(config[key])
      } else if (profile === undefined) {
        const shared = sharedDefault(input, effectiveDirs)
        if (Result.isFailure(shared)) return
        candidate = Result.succeed(shared.success)
      } else {
        const fallback = input.defaults[profile]
        candidate =
          fallback === undefined
            ? Result.fail(`is required in the ${profile} profile`)
            : Result.succeed(fallback(effectiveDirs))
      }
      const decoded = Result.flatMap(candidate, (value) => decode(input.schema, value))
      if (Result.isFailure(decoded)) issues.push({ input: input.env, problem: decoded.failure })
      else values[key] = decoded.success
    }

    resolveConfig(options.configFileKey, configFileInput, {})
    const configPath = values[options.configFileKey]
    const skipDefaultConfig = homeInvalid && sources.env[configFileInput.env] === undefined
    const config =
      !skipDefaultConfig && typeof configPath === "string" ? readConfigFile(configPath, sources, issues) : {}

    for (const [key, input] of entries) {
      if (key === "profile" || key === "home" || key === options.configFileKey) continue
      if (input.class !== "configuration" || !input.processes.includes(process)) continue
      resolveConfig(key, input, config)
    }

    for (const [key, input] of entries) {
      if (input.class !== "protected" || !input.processes.includes(process)) continue
      const fileInput = catalog[input.file] as ConfigurationInput<Schema.Top, P>
      if (!Object.hasOwn(values, input.file)) continue
      const path = values[input.file]
      if (path === null) {
        values[key] = null
        continue
      }
      const read = readProtectedFile(path as string, sources.readFile)
      if (Result.isFailure(read)) issues.push({ input: fileInput.env, problem: read.failure })
      else values[key] = read.success
    }

    options.validate?.({ process, profile, values, explicitKeys, issues })

    if (issues.length > 0 || profile === undefined) return { ok: false, issues }
    return { ok: true, profile, inputs: values as unknown as InputsOf<C, Pr> }
  }

  return { resolveInputs }
}
