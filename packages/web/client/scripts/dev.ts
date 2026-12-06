import type { ViteDevServer } from "vite"

export interface DevelopmentWebOptions {
  readonly backendUrl: string
  readonly allowedHosts: ReadonlyArray<string>
  readonly root?: string
}

/** Creates the Vite development server proxying all `/v1` HTTP and WebSocket traffic to `web/backend`. */
export const createDevelopmentWebServer = async (options: DevelopmentWebOptions): Promise<ViteDevServer> => {
  const { createServer } = await import("vite")
  return await createServer({
    root: options.root ?? new URL("..", import.meta.url).pathname,
    server: {
      host: "127.0.0.1",
      allowedHosts: [...options.allowedHosts],
      strictPort: true,
      proxy: {
        "/v1": { target: options.backendUrl, ws: true },
      },
    },
  })
}
