import type { SelectionPatch, SessionSelection } from "@ashe-agent/protocol"
import { createElement } from "react"

/** A complete selection as visible text, including an unconfigured model and default effort. */
export const selectionText = (selection: SessionSelection): string =>
  `${selection.title} · ${selection.model.id ?? "no model"} · ${
    selection.model.reasoningEffort ?? "default effort"
  }`

/** The selection a requested patch would apply, filling omitted fields from the applied selection. */
export const requestedSelection = (applied: SessionSelection, patch: SelectionPatch | undefined): SessionSelection => ({
  title: patch !== undefined && Object.hasOwn(patch, "title") ? patch.title! : applied.title,
  model: {
    id: patch?.model !== undefined && Object.hasOwn(patch.model, "id") ? patch.model.id! : applied.model.id,
    temperature:
      patch?.model !== undefined && Object.hasOwn(patch.model, "temperature")
        ? patch.model.temperature!
        : applied.model.temperature,
    reasoningEffort:
      patch?.model !== undefined && Object.hasOwn(patch.model, "reasoningEffort")
        ? patch.model.reasoningEffort!
        : applied.model.reasoningEffort,
  },
  maxCheckpointWindowSize:
    patch !== undefined && Object.hasOwn(patch, "maxCheckpointWindowSize")
      ? patch.maxCheckpointWindowSize!
      : applied.maxCheckpointWindowSize,
})

const readout = (label: string, selection: SessionSelection) =>
  createElement(
    "span",
    { className: "text-muted-foreground text-xs", "aria-label": `${label} selection` },
    `${label}: ${selectionText(selection)}`,
  )

/** Applied, requested, and active selections shown side by side as distinct states. */
export const SelectionReadouts = ({
  applied,
  requested,
  active,
}: {
  readonly applied: SessionSelection
  readonly requested: SelectionPatch | undefined
  readonly active: SessionSelection | null
}) =>
  createElement(
    "span",
    { className: "flex items-center gap-3" },
    readout("applied", applied),
    requested === undefined ? null : readout("requested", requestedSelection(applied, requested)),
    active === null ? null : readout("active", active),
  )
