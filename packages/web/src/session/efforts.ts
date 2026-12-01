import type { Model, Title } from "@ashe-agent/protocol"

/** The reasoning effort a model runs with when no explicit override is selected: the model's configured default. */
export const defaultEffort = (model: Model): string | null => model.reasoningEffort

/** The title a session runs under, found by the key or display title its events name. */
export const titleNamed = (titles: ReadonlyArray<Title>, name: string | null): Title | undefined =>
  name === null ? undefined : titles.find((title) => title.key === name || title.title === name)
