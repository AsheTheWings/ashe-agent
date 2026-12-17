import { Schema } from "effect"
import type { ConfigurationInput, Dirs, Input, InputCatalog } from "./types.ts"

/** Path defaults shown by the variables they come from, so no machine's paths are written. */
const symbolicDirs: Dirs = {
  home: "$HOME",
  configHome: "$XDG_CONFIG_HOME/ashe-agent",
  stateHome: "$XDG_STATE_HOME/ashe-agent",
  cacheHome: "$XDG_CACHE_HOME/ashe-agent",
  asheAgentHome: null,
}

const symbolicScopedDirs: Dirs = {
  ...symbolicDirs,
  asheAgentHome: "$ASHE_AGENT_HOME",
}

const encodeForProcessInput = (input: ConfigurationInput<Schema.Top>, value: unknown) =>
  input.codec === "string" && typeof value === "string" ? value : JSON.stringify(value)

const serializedSchema = (schema: Schema.Top): string =>
  JSON.stringify(Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" }))

const sameDefault = (
  left: ((dirs: Dirs) => unknown) | undefined,
  right: ((dirs: Dirs) => unknown) | undefined,
): boolean => {
  if (left === undefined || right === undefined) return left === right
  return (
    JSON.stringify(left(symbolicDirs)) === JSON.stringify(right(symbolicDirs)) &&
    JSON.stringify(left(symbolicScopedDirs)) === JSON.stringify(right(symbolicScopedDirs))
  )
}

const sameInputContract = (left: Input, right: Input): boolean => {
  if (left.class !== right.class || left.description !== right.description) return false
  if (left.class === "protected" && right.class === "protected") {
    return left.file === right.file
  }
  if (left.class === "configuration" && right.class === "configuration") {
    return (
      left.env === right.env &&
      left.codec === right.codec &&
      left.configFile === right.configFile &&
      serializedSchema(left.schema) === serializedSchema(right.schema) &&
      sameDefault(left.defaults.development, right.defaults.development) &&
      sameDefault(left.defaults.production, right.defaults.production)
    )
  }
  return false
}

/**
 * Composes package-owned input catalog slices into one repository-wide catalog,
 * unioning process lists for identical shared platform inputs and failing closed
 * on any conflicting key or duplicate environment variable name.
 */
export const composeInputCatalogs = (slices: ReadonlyArray<InputCatalog>): InputCatalog => {
  const merged: Record<string, Input> = {}
  const envOwners = new Map<string, string>()

  for (const slice of slices) {
    for (const [key, input] of Object.entries(slice)) {
      const existing = merged[key]
      if (existing !== undefined) {
        if (!sameInputContract(existing, input)) {
          throw new Error(`conflicting input definition for key ${JSON.stringify(key)}`)
        }
        const processes = [...new Set([...existing.processes, ...input.processes])]
        merged[key] = { ...existing, processes }
        continue
      }
      if (input.class === "configuration") {
        const prevKey = envOwners.get(input.env)
        if (prevKey !== undefined && prevKey !== key) {
          throw new Error(`duplicate environment variable ${input.env} claimed by ${prevKey} and ${key}`)
        }
        envOwners.set(input.env, key)
      }
      merged[key] = { ...input, processes: [...input.processes] }
    }
  }

  for (const [key, input] of Object.entries(merged)) {
    if (input.class === "protected") {
      const pathInput = merged[input.file]
      if (pathInput === undefined || pathInput.class !== "configuration") {
        throw new Error(`protected input ${key} references unknown configuration file key ${input.file}`)
      }
    }
  }

  return merged
}

const configurationInputsOf = (catalog: InputCatalog): ReadonlyArray<[string, ConfigurationInput<Schema.Top>]> =>
  Object.entries(catalog).filter(
    (entry): entry is [string, ConfigurationInput<Schema.Top>] => entry[1].class === "configuration",
  )

/**
 * Renders the tracked `.env`: every process input with its development default,
 * for reading only. No process or tool loads it.
 */
export const renderDotEnv = (catalog: InputCatalog): string => {
  const lines = [
    "# Generated from package input catalogs by `bun run generate`; do not edit.",
    "# Development defaults of every process input, for reading only: no process or tool loads this file.",
    "# An input shown as `# NAME=` has no development default and is required where its process uses it.",
    "# An input shown as `# NAME= (optional)` is unset by default and may stay unset.",
  ]
  for (const [, input] of configurationInputsOf(catalog)) {
    lines.push("")
    lines.push(`# ${input.description} Used by: ${input.processes.join(", ")}.`)
    const fallback = input.defaults.development
    if (fallback === undefined) lines.push(`# ${input.env}=`)
    else {
      const value = fallback(symbolicDirs)
      lines.push(value === null ? `# ${input.env}= (optional)` : `${input.env}=${encodeForProcessInput(input, value)}`)
    }
  }
  const protectedInputs = Object.values(catalog).filter((input) => input.class === "protected")
  lines.push("")
  lines.push("# Protected inputs are read only from the files their path inputs name:")
  for (const input of protectedInputs) {
    if (input.class !== "protected") continue
    const pathInput = catalog[input.file] as ConfigurationInput<Schema.Top>
    lines.push(`#   ${input.description} File: ${pathInput.env}.`)
  }
  return `${lines.join("\n")}\n`
}

/** Renders the tracked JSON Schema of the config file(s) from the composed input catalog. */
export const renderConfigJsonSchema = (catalog: InputCatalog): string => {
  const configFileInputs = configurationInputsOf(catalog).filter(([, input]) => input.configFile)
  const configFileSchema = Schema.Struct(
    Object.fromEntries(
      configFileInputs.map(([key, input]) => [key, Schema.optionalKey(input.schema)]),
    ) as Record<string, Schema.optionalKey<Schema.Top>>,
  )
  const document = Schema.toJsonSchemaDocument(configFileSchema, { onExcessProperty: "error" })
  const properties = (document.schema as { properties?: Record<string, Record<string, unknown>> }).properties ?? {}
  for (const [key, input] of configFileInputs) {
    const property = properties[key]
    if (property !== undefined) property.description = input.description
  }
  const schema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "ashe-agent config file",
    ...document.schema,
    ...(Object.keys(document.definitions).length > 0 ? { $defs: document.definitions } : {}),
  }
  return `${JSON.stringify(schema, null, 2)}\n`
}
