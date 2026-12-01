import type { SelectionPatch, Title } from "@ashe-agent/protocol"

/** The title key a control shows: a requested key, else the applied key or untitled. */
export const titleControlValue = (patch: SelectionPatch | undefined, applied: string | null): string =>
  patch !== undefined && Object.hasOwn(patch, "title") ? patch.title! : (applied ?? "untitled")

/** Title choices submit configured keys and show display titles only as labels. */
export const titleOptions = (titles: ReadonlyArray<Title>) => {
  const choices = new Map(titles.map((title) => [title.key, title.title]))
  if (!choices.has("untitled")) choices.set("untitled", "Untitled")
  return [...choices].map(([value, label]) => ({ value, label }))
}

/** The model a control shows: an explicitly requested value, else the applied value. */
export const modelControlValue = (patch: SelectionPatch | undefined, applied: string | null): string | null => {
  const model = patch?.model
  return model !== undefined && Object.hasOwn(model, "id") ? (model.id ?? null) : applied
}

/** The effort a control shows, with an explicit null represented by the model's default effort. */
export const effortControlValue = (
  patch: SelectionPatch | undefined,
  applied: string | null,
  fallback: string,
): string => {
  const model = patch?.model
  return model !== undefined && Object.hasOwn(model, "reasoningEffort")
    ? (model.reasoningEffort ?? fallback)
    : (applied ?? fallback)
}

/** Maps the control's default choice back to the protocol's explicit model-default effort. */
export const effortRequestValue = (value: string, fallback: string): string | null =>
  value === fallback ? null : value
