import { composeInputCatalogs, renderConfigJsonSchema, renderDotEnv } from "../packages/platform/src/inputs/index.ts"
import { renderSignalCatalog } from "../packages/platform/src/telemetry/signals.ts"
import { renderProtocolJsonSchema } from "../packages/protocol/src/json-schema.ts"
import { catalog as harnessInputs } from "../packages/harness/src/inputs/catalog.ts"
import { harnessSignalSlice } from "../packages/harness/src/telemetry/signals.ts"
import { webCatalog } from "../packages/web/backend/src/inputs/catalog.ts"
import { webSignalSlice } from "../packages/web/backend/src/telemetry/signals.ts"
import { chessSignalSlice } from "../packages/web/chess/src/server/signals.ts"
import { cliCatalog } from "../packages/cli/src/inputs/catalog.ts"

/** Repository-wide signal catalog version; bump whenever any composed signal, attribute, unit, or error class changes. */
export const SIGNAL_CATALOG_VERSION = 19

export const composedInputCatalog = () =>
  composeInputCatalogs([harnessInputs, webCatalog, cliCatalog])

export const composedSignalSlices = () => [harnessSignalSlice, webSignalSlice, chessSignalSlice] as const

/** Every tracked file generated from package-owned sources, with the content those sources give. */
export const generatedFiles = (): ReadonlyArray<{ readonly path: string; readonly content: string }> => {
  const inputs = composedInputCatalog()
  return [
    { path: ".env", content: renderDotEnv(inputs) },
    { path: "schemas/config.schema.json", content: renderConfigJsonSchema(inputs) },
    { path: "schemas/protocol.schema.json", content: renderProtocolJsonSchema() },
    { path: "schemas/signals.json", content: renderSignalCatalog(SIGNAL_CATALOG_VERSION, composedSignalSlices()) },
  ]
}
