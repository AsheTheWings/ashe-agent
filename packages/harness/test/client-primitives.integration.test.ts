import { describe, expect, test } from "bun:test"
import { ErrorCode, PROTOCOL_VERSION, RETAINED_CONTENT_PATH } from "@ashe-agent/protocol"
import { agentRunner } from "../src/agent/runner.ts"
import { callTools, FakeModel, say } from "./support/agent.ts"
import { Client, waitFor } from "./support/cli.ts"
import { models, SessionView, TestServer } from "./support/server.ts"

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
)

const connect = async (url: string, token: string) => {
  const client = await Client.connect(url)
  const auth = await client.request("auth.authenticate", { token, protocolVersion: PROTOCOL_VERSION })
  if (auth.error !== undefined) throw new Error(auth.error.message)
  return client
}

describe("Harness-Client primitives over WebSocket and HTTP", () => {
  test("end-to-end client.registerTitles, client.registerTools, session.notify, and content.store with strict HTTP isolation", async () => {
    const model = new FakeModel()
    const server = new TestServer(
      { shell: "ask" },
      {
        runner: agentRunner({ port: model, models }),
        modelPort: model,
      },
    )
    const clients: Array<Client> = []
    try {
      const token = server.token("client-primitives")
      await server.start()

      const provider = await connect(server.url, token)
      clients.push(provider)
      const otherClient = await connect(server.url, token)
      clients.push(otherClient)

      // 1. Register title + tool from provider over WebSocket
      const regTitle = await provider.request("client.registerTitles", {
        providerId: "demo-app",
        titles: [
          {
            key: "demo-title",
            title: "Demo App",
            description: "Demo assistant",
            instructions: "Use demo tools.",
            toolsets: ["demo"],
          },
        ],
      })
      expect(regTitle.error).toBeUndefined()
      expect(regTitle.result.registered).toEqual(["demo-title"])

      const regTool = await provider.request("client.registerTools", {
        providerId: "demo-app",
        namespace: "demo",
        permission: "demo",
        toolset: "demo",
        tools: [
          {
            name: "echo",
            description: "Echo message",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
              additionalProperties: false,
            },
          },
        ],
      })
      expect(regTool.error).toBeUndefined()
      expect(regTool.result.registered).toEqual(["demo_echo"])

      // titles.list shows the dynamically registered title
      const titlesResp = await otherClient.request("titles.list")
      expect(titlesResp.result.titles.find((t: any) => t.key === "demo-title")).toMatchObject({
        key: "demo-title",
        title: "Demo App",
        builtin: false,
        providerId: "demo-app",
        toolsets: ["demo"],
      })

      // 2. Create sessions and store content scoped strictly to s1
      const s1 = (await otherClient.request("session.create", { selection: { title: "demo-title" } })).result.session.id as string
      const s2 = (await otherClient.request("session.create", {})).result.session.id as string
      const stored = await provider.request("content.store", {
        sessionId: s1,
        mediaType: "image/png",
        dataBase64: ONE_PIXEL_PNG.toString("base64"),
        name: "board.png",
        metadata: { tag: "turn-1" },
      })
      expect(stored.error).toBeUndefined()
      const { storedContentId, contentId } = stored.result

      const httpBase = server.url.replace(/^ws:/, "http:").replace(/\/v1\/ws$/, "")
      const okRes = await fetch(`${httpBase}${RETAINED_CONTENT_PATH}/${s1}/${contentId}/${storedContentId}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(okRes.status).toBe(200)
      expect(okRes.headers.get("content-type")).toBe("image/png")
      expect(Buffer.from(await okRes.arrayBuffer())).toEqual(ONE_PIXEL_PNG)

      // Different session cannot fetch s1's stored content
      const forbiddenRes = await fetch(`${httpBase}${RETAINED_CONTENT_PATH}/${s2}/${contentId}/${storedContentId}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(forbiddenRes.status).toBe(404)

      // 3. Trigger tool execution over WebSocket via session.notify waking idle session
      const invoked: Array<any> = []
      provider.onClientToolInvoke = (params) => invoked.push(params)

      const view = await SessionView.open(server.url, token, s1)
      clients.push(view.client)

      model.next(
        callTools([{ name: "demo_echo", args: { text: "ping" } }]),
        say(`Echo done ![Board](content://${storedContentId})`),
      )
      const notified = await provider.request("session.notify", {
        sessionId: s1,
        notificationId: "wake-1",
        heading: "Demo Event",
        body: "Please run demo_echo.",
        source: "demo-app",
      })
      expect(notified.error).toBeUndefined()
      expect(notified.result.deduplicated).toBe(false)

      const call = await waitFor("client.tool.invoke", () => invoked[0])
      expect(call).toMatchObject({ sessionId: s1, tool: "demo_echo", arguments: { text: "ping" } })

      // Wrong connection cannot settle invocation
      const wrongResp = await otherClient.request("client.tool.respond", {
        invocationId: call.invocationId,
        outcome: "success",
        content: "spoof",
      })
      expect(wrongResp.error.code).toBe(ErrorCode.conflict)

      // Owning provider settles invocation
      const okToolResp = await provider.request("client.tool.respond", {
        invocationId: call.invocationId,
        outcome: "success",
        content: "pong",
      })
      expect(okToolResp.error).toBeUndefined()

      await view.waitFor("TURN_FINISHED", (v) => v.types().includes("TURN_FINISHED"))

      // Session items carry the resolved content:// image with metadata
      const items = await otherClient.request("session.items.list", { sessionId: s1 })
      const assistant = items.result.items.filter((e: any) => e.kind === "assistant").at(-1)
      expect(assistant.parts).toContainEqual(
        expect.objectContaining({
          kind: "media",
          name: "board.png",
          source: `content://${storedContentId}`,
          referenceId: storedContentId,
          metadata: { tag: "turn-1" },
        }),
      )

      // 4. Closing provider socket unregisters live titles and tools
      provider.close()
      await provider.waitClosed()
      await waitFor("demo-title unregistered", async () => {
        const resp = await otherClient.request("titles.list")
        return resp.result.titles.some((t: any) => t.key === "demo-title") ? undefined : true
      })
    } finally {
      for (const client of clients) client.close()
      await server.cleanup()
    }
  })
})
