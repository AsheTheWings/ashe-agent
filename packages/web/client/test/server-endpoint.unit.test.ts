import { expect, test } from "bun:test"
import { serverEndpoint } from "../src/session/server-endpoint.ts"

test("web client connects unconditionally to /v1/ws on the page's own origin", () => {
  expect(serverEndpoint("https://agent.example")).toBe("wss://agent.example/v1/ws")
  expect(serverEndpoint("http://127.0.0.1:8080")).toBe("ws://127.0.0.1:8080/v1/ws")
  expect(serverEndpoint("http://127.0.0.1:5173")).toBe("ws://127.0.0.1:5173/v1/ws")
  expect(serverEndpoint("https://[::1]:8443")).toBe("wss://[::1]:8443/v1/ws")
})
