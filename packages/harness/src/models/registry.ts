import {
  CHECKPOINT_WINDOW_CAP,
  RESERVE,
  SEED_ALLOWANCE,
  TOOL_DEFINITIONS_ALLOWANCE,
  WORKING_MARGIN,
} from "../context/constants.ts"
import type { AuxiliaryModels, ModelDefaults, Providers, Titles } from "../inputs/shapes.ts"

/** A configured model: its id, where it is served, its capabilities, and its defaults. */
export interface ConfiguredModel {
  /** `<provider>/<model>`. */
  readonly id: string
  readonly provider: string
  /** The provider's own id of the model, sent in each call. */
  readonly upstream: string
  /** The display name, the id when the entry sets none. */
  readonly name: string
  readonly contextLimit: number
  readonly imageInput: boolean
  /** Whether the model accepts native PDF input. */
  readonly pdfInput: boolean
  /** Whether the model accepts a temperature. */
  readonly temperatureCapable: boolean
  /** The reasoning efforts the model lists; empty for a model without reasoning. */
  readonly efforts: ReadonlyArray<string>
  readonly settings: ModelDefaults
}

/** Every model the providers register, in the order the config lists them. */
export const configuredModels = (providers: Providers): ReadonlyArray<ConfiguredModel> =>
  Object.entries(providers).flatMap(([provider, entry]) =>
    Object.entries(entry.models).map(([upstream, model]) => {
      const { maxCheckpointWindowSize, temperature, reasoningEffort } = model
      return {
        id: `${provider}/${upstream}`,
        provider,
        upstream,
        name: model.name ?? `${provider}/${upstream}`,
        contextLimit: model.limit.context,
        imageInput: model.capabilities.input.includes("image"),
        pdfInput: model.capabilities.input.includes("pdf"),
        temperatureCapable: model.capabilities.temperature === true,
        efforts: model.capabilities.reasoning?.efforts ?? [],
        settings: {
          ...(maxCheckpointWindowSize === undefined ? {} : { maxCheckpointWindowSize }),
          ...(temperature === undefined ? {} : { temperature }),
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        },
      }
    }),
  )

/**
 * A model's maximum checkpoint window size: an explicit selection when set,
 * else the model entry's default, else its context limit capped at 480,000.
 */
export const maxCheckpointWindowSize = (model: ConfiguredModel, selected: number | null | undefined = null): number =>
  selected ?? model.settings.maxCheckpointWindowSize ?? Math.min(model.contextLimit, CHECKPOINT_WINDOW_CAP)

/** What a maximum checkpoint window size leaves after the seed, the tool definitions, and the reserve. */
export const workingMargin = (size: number) => size - SEED_ALLOWANCE - TOOL_DEFINITIONS_ALLOWANCE - RESERVE

/** The reasoning and temperature a model call sends. */
export interface CallSettings {
  readonly temperature?: number
  readonly reasoning?: { readonly effort?: string; readonly summary: "auto" }
}

const EFFORT_RANK: Readonly<Record<string, number>> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
}

/** The highest listed reasoning effort, ranked by standard intensity and falling back to the last entry. */
export const highestEffort = (efforts: ReadonlyArray<string>): string | undefined => {
  if (efforts.length === 0) return undefined
  let best: string | undefined
  let bestRank = -1
  for (const effort of efforts) {
    const rank = EFFORT_RANK[effort.toLowerCase()]
    if (rank !== undefined && rank >= bestRank) {
      best = effort
      bestRank = rank
    }
  }
  return best ?? efforts.at(-1)
}

/**
 * The default reasoning effort for auxiliary tasks: `"low"` when listed,
 * else the lowest ranked effort above `"none"`, else the lowest ranked effort,
 * falling back to the first listed entry.
 */
export const lowestAuxiliaryEffort = (efforts: ReadonlyArray<string>): string | undefined => {
  if (efforts.length === 0) return undefined
  const low = efforts.find((effort) => effort.toLowerCase() === "low")
  if (low !== undefined) return low
  let bestPositive: string | undefined
  let bestPositiveRank = Number.POSITIVE_INFINITY
  let bestAny: string | undefined
  let bestAnyRank = Number.POSITIVE_INFINITY
  for (const effort of efforts) {
    const rank = EFFORT_RANK[effort.toLowerCase()]
    if (rank === undefined) continue
    if (rank > 0 && rank < bestPositiveRank) {
      bestPositive = effort
      bestPositiveRank = rank
    }
    if (rank < bestAnyRank) {
      bestAny = effort
      bestAnyRank = rank
    }
  }
  return bestPositive ?? bestAny ?? efforts[0]
}

/** A model's resolved default reasoning effort: its configured entry setting, else its highest listed effort, else null. */
export const defaultReasoningEffort = (model: ConfiguredModel): string | null =>
  model.efforts.length === 0
    ? null
    : model.settings.reasoningEffort !== undefined && model.efforts.includes(model.settings.reasoningEffort)
      ? model.settings.reasoningEffort
      : (highestEffort(model.efforts) ?? null)

/** The effective reasoning effort a call to `model` runs with, or null when the model has no reasoning efforts. */
export const effectiveReasoningEffort = (model: ConfiguredModel, selected: string | null): string | null => {
  if (model.efforts.length === 0) return null
  if (selected !== null && model.efforts.includes(selected)) return selected
  return defaultReasoningEffort(model)
}

/** The effective temperature a call to `model` sends, or null when unconfigured or unsupported. */
export const effectiveTemperature = (model: ConfiguredModel, selected: number | null): number | null => {
  if (!model.temperatureCapable) return null
  return selected ?? model.settings.temperature ?? null
}

/**
 * The settings of a call to `model`. Its reasoning effort is `selected.reasoningEffort`
 * when listed, else the model entry's setting, else its highest listed effort; a model
 * listing efforts always gets a reasoning summary. Its temperature is `selected.temperature`,
 * else the model entry's setting, and only a model that accepts one gets it.
 */
export const callSettings = (
  model: ConfiguredModel,
  selected: { readonly temperature: number | null; readonly reasoningEffort: string | null } = {
    temperature: null,
    reasoningEffort: null,
  },
): CallSettings => {
  const effort = effectiveReasoningEffort(model, selected.reasoningEffort)
  const temperature = effectiveTemperature(model, selected.temperature)
  return {
    ...(temperature !== null ? { temperature } : {}),
    ...(model.efforts.length === 0 ? {} : { reasoning: { ...(effort === null ? {} : { effort }), summary: "auto" as const } }),
  }
}

/** The configuration the model and title checks need. */
export interface ModelConfig {
  readonly providers: Providers
  readonly defaultModel: string
  readonly titles: Titles
  readonly defaultTitle: string | null
  readonly auxiliaryModels: AuxiliaryModels
  readonly memoryCoherenceModel?: string | null
}

/** A problem with one input, named by its key. */
export interface ConfigIssue {
  readonly key: keyof ModelConfig
  readonly problem: string
}

/** The problems of one set of settings for `model`: a setting its capabilities refuse, or a size over its context limit. */
const settingProblems = (model: ConfiguredModel, settings: ModelDefaults): ReadonlyArray<string> => [
  ...(settings.temperature !== undefined && !model.temperatureCapable ? [`sets a temperature, which ${model.id} does not accept`] : []),
  ...(settings.reasoningEffort !== undefined && !model.efforts.includes(settings.reasoningEffort)
    ? [`sets the reasoning effort ${JSON.stringify(settings.reasoningEffort)}, which ${model.id} does not list`]
    : []),
  ...(settings.maxCheckpointWindowSize !== undefined && settings.maxCheckpointWindowSize > model.contextLimit
    ? [`sets a maxCheckpointWindowSize of ${settings.maxCheckpointWindowSize}, above the ${model.contextLimit} tokens of ${model.id}'s limit.context`]
    : []),
]

/**
 * The relations between the model and title inputs that their shapes
 * cannot check: every named model is configured, every setting has its
 * capability, and every configured model and preferred checkpoint window size
 * leaves the working margin.
 */
export const modelConfigIssues = (config: ModelConfig): ReadonlyArray<ConfigIssue> => {
  const issues: Array<ConfigIssue> = []
  const models = configuredModels(config.providers)
  const byId = new Map(models.map((model) => [model.id, model]))
  if (models.length === 0) issues.push({ key: "providers", problem: "must register at least one model" })
  for (const model of models) {
    for (const problem of settingProblems(model, model.settings)) {
      issues.push({ key: "providers", problem: `the model ${model.id} ${problem}` })
    }
    const margin = workingMargin(maxCheckpointWindowSize(model, null))
    if (margin < WORKING_MARGIN) {
      issues.push({
        key: "providers",
        problem: `the model ${model.id} leaves a working margin of ${margin} tokens, below ${WORKING_MARGIN}`,
      })
    }
  }
  if (models.length > 0 && !byId.has(config.defaultModel)) {
    issues.push({ key: "defaultModel", problem: `names ${JSON.stringify(config.defaultModel)}, which no provider registers` })
  }
  for (const [task, id] of Object.entries(config.auxiliaryModels)) {
    if (id !== undefined && !byId.has(id)) {
      issues.push({ key: "auxiliaryModels", problem: `${task} names ${JSON.stringify(id)}, which no provider registers` })
    }
  }
  if (config.memoryCoherenceModel !== undefined && config.memoryCoherenceModel !== null && !byId.has(config.memoryCoherenceModel)) {
    issues.push({
      key: "memoryCoherenceModel",
      problem: `names ${JSON.stringify(config.memoryCoherenceModel)}, which no provider registers`,
    })
  }
  if (config.defaultTitle !== null && !Object.hasOwn(config.titles, config.defaultTitle)) {
    issues.push({ key: "defaultTitle", problem: `names ${JSON.stringify(config.defaultTitle)}, which is no title` })
  }
  for (const [key, title] of Object.entries(config.titles)) {
    const label = `the title ${key}`
    const preferred = title.preferredSettings
    if (preferred === undefined) continue
    if (preferred.maxCheckpointWindowSize !== undefined) {
      const margin = workingMargin(preferred.maxCheckpointWindowSize)
      if (margin < WORKING_MARGIN) {
        issues.push({
          key: "titles",
          problem: `${label} sets a maxCheckpointWindowSize that leaves a working margin of ${margin} tokens, below ${WORKING_MARGIN}`,
        })
      }
    }
    if (preferred.model !== undefined) {
      const model = byId.get(preferred.model.id)
      if (model === undefined) {
        issues.push({
          key: "titles",
          problem: `${label} prefers ${JSON.stringify(preferred.model.id)}, which no provider registers`,
        })
      } else {
        const preferredCheck: ModelDefaults = {
          ...(preferred.model.temperature === undefined ? {} : { temperature: preferred.model.temperature }),
          ...(preferred.model.reasoningEffort === undefined ? {} : { reasoningEffort: preferred.model.reasoningEffort }),
          ...(preferred.maxCheckpointWindowSize === undefined ? {} : { maxCheckpointWindowSize: preferred.maxCheckpointWindowSize }),
        }
        for (const problem of settingProblems(model, preferredCheck)) {
          issues.push({ key: "titles", problem: `${label} ${problem}` })
        }
      }
    }
  }
  return issues
}
