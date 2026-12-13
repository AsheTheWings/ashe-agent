import {
  exportedText,
  memoryTelemetry,
  offCatalogFor,
  type MemoryTelemetry,
} from "../../src/telemetry/testing.ts"
import { harnessSignalSlice } from "../../src/telemetry/signals.ts"

export { exportedText, memoryTelemetry, type MemoryTelemetry }

export const offCatalog = (telemetry: MemoryTelemetry) => offCatalogFor(telemetry, harnessSignalSlice)
