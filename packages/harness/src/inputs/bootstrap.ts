import {
  loadInputsOrExitWith,
  platformDirs,
  processSources,
  readDiskFile,
  type Profile,
  type Sources,
} from "@ashe-agent/platform/inputs"
import type { Process } from "./catalog.ts"
import { resolveInputs, type Inputs } from "./resolve.ts"

export { platformDirs, processSources, readDiskFile }

/** Prefixes of process variables that the model libraries read as their own configuration. */
const dependencyVariable = /^(OPENAI|LANGCHAIN|LANGSMITH|LC)_/

/**
 * Removes from `env` every variable the model libraries would read
 * as configuration, such as `OPENAI_BASE_URL` or `LANGSMITH_TRACING`, so
 * only the declared inputs configure the server. Returns the removed names.
 */
export const removeDependencyVariables = (env: Record<string, string | undefined>): ReadonlyArray<string> => {
  const removed = Object.keys(env).filter((name) => dependencyVariable.test(name))
  for (const name of removed) delete env[name]
  return removed
}

export const loadInputsOrExit = <P extends Process>(
  name: P,
  sources: Sources = processSources(),
): { readonly profile: Profile; readonly inputs: Inputs<P> } =>
  loadInputsOrExitWith(resolveInputs, name, sources, "ashe-agent")
