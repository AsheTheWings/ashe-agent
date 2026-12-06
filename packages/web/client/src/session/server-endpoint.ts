/** Resolves the `/v1/ws` WebSocket endpoint against the page's own origin. */
export const serverEndpoint = (origin: string): string => {
  const url = new URL("/v1/ws", origin)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  return url.href
}
