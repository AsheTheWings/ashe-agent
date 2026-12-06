import { loadInputsOrExit, processSources } from "../packages/harness/src/inputs/bootstrap.ts"
import { createDevelopmentWebServer } from "../packages/web/client/scripts/dev.ts"

/** Loads `devWeb` inputs, strips non-platform environment overrides, and starts the Vite dev server. */
export const startDevelopmentWebServer = async (root?: string) => {
  const sources = processSources()
  const { inputs } = loadInputsOrExit("devWeb", { ...sources, env: { ...sources.env, ASHE_AGENT_PROFILE: "development" } })
  const platform = new Set(["PATH", "HOME", "TMPDIR", "LANG", "TZ", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"])
  for (const name of Object.keys(process.env)) if (!platform.has(name)) delete process.env[name]
  return await createDevelopmentWebServer({
    backendUrl: inputs.devWebBackendUrl,
    allowedHosts: inputs.devWebAllowedHosts,
    ...(root === undefined ? {} : { root }),
  })
}

if (import.meta.main) {
  const server = await startDevelopmentWebServer()
  await server.listen()
  server.printUrls()
}
