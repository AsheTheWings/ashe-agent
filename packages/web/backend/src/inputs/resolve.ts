import { createInputResolver, type InputsOf, type ResolutionOf } from "@ashe-agent/platform/inputs"
import { webCatalog, type WebCatalog, type WebProcess } from "./catalog.ts"

const resolver = createInputResolver<WebProcess, WebCatalog>(webCatalog, {
  configFileKey: "webConfigFile",
})

export type WebInputs<P extends WebProcess> = InputsOf<WebCatalog, P>
export type WebResolution<P extends WebProcess> = ResolutionOf<WebCatalog, P>

export const resolveWebInputs = resolver.resolveInputs
