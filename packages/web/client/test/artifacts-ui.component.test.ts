import { describe, expect, test } from "bun:test"
import { act, createElement, useState } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { Window } from "happy-dom"
import {
  PERMISSION_ACTION,
  QUESTIONS_ACTION,
  type MethodName,
} from "@ashe-agent/protocol"
import type { ArtifactSummary, SessionWindowState, SessionWindowTarget } from "@ashe-agent/web-shared/artifacts"
import { ClientProvider, useClientState } from "../src/app/client-context.tsx"
import { TooltipProvider } from "../src/components/ui/tooltip.tsx"
import { ArtifactAppViewer } from "../src/client/artifacts/ArtifactAppViewer.tsx"
import { BuiltinAppHost, BuiltinAppRegistry, defaultBuiltinAppRegistry } from "../src/client/artifacts/builtin-registry.tsx"
import { clearCuratedRuntimeCache } from "../src/client/artifacts/runtime-loader.ts"
import { useSyncedSessionWindow } from "../src/client/artifacts/window-sync.ts"
import {
  ArtifactsTab,
  ArtifactViewerHeader,
  artifactItemFromSummary,
  builtinArtifactItemFromTarget,
  type ArtifactItem,
} from "../src/client/ArtifactsPanel.tsx"
import { RetainedMedia } from "../src/client/blocks.tsx"
import { safeMarkdownUrlTransform } from "../src/client/markdown.tsx"
import { SessionClient } from "../src/session/client.ts"
import type { SessionClientPorts, Socket, SocketHandlers } from "../src/session/ports.ts"

const sampleAppSummary = (overrides: Partial<ArtifactSummary> = {}): ArtifactSummary => ({
  id: "art_weather",
  kind: "app",
  title: "Rabat Weather Dashboard Widget",
  description: "Live forecast card",
  currentRevision: 1,
  stateVersion: 0,
  commands: [{ name: "refresh", description: "Refresh weather" }],
  networkAllowlist: ["https://api.open-meteo.com"],
  createdAt: 1000,
  updatedAt: 2000,
  ...overrides,
})

const waitForCondition = async (
  what: string,
  check: () => boolean,
  timeoutMs = 2_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

const withHappyDom = async (run: (dom: Window) => Promise<void>) => {
  const dom = new Window({ url: "https://ashe.example" })
  const prior = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    HTMLElement: globalThis.HTMLElement,
    MutationObserver: globalThis.MutationObserver,
    getComputedStyle: globalThis.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.document,
    navigator: dom.navigator,
    HTMLElement: dom.HTMLElement,
    MutationObserver: dom.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  try {
    await run(dom)
  } finally {
    Object.assign(globalThis, prior)
    await dom.happyDOM.close()
  }
}

const createFakeClient = () => {
  const requests: Array<{ readonly method: string; readonly params: unknown }> = []
  let activeSocket: {
    onMessage?: (data: string) => void
    onOpen?: () => void
    onClose?: () => void
  } | null = null

  const storageData = new Map<string, string>([["ashe-agent.refreshToken:ws://127.0.0.1:9999/v1/ws", "refresh-tok"]])

  const ports: SessionClientPorts = {
    serverUrl: "ws://127.0.0.1:9999/v1/ws",
    now: () => 10_000,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
    withLock: async (_name, fn) => await fn(),
    storage: {
      getItem: (k) => storageData.get(k) ?? null,
      setItem: (k, v) => { storageData.set(k, v) },
      removeItem: (k) => { storageData.delete(k) },
    },
    signIn: {
      origin: "http://127.0.0.1:3000",
      fragment: () => "",
      clearFragment: () => {},
      navigate: () => {},
      randomBytes: () => new Uint8Array(32).fill(7),
      storage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      },
    },
    openSocket: (_url: string, handlers: SocketHandlers): Socket => {
      activeSocket = {
        onMessage: (data) => handlers.onMessage(data),
        onOpen: () => handlers.onOpen(),
        onClose: () => handlers.onClose(1000, "closed"),
      }
      queueMicrotask(() => handlers.onOpen())
      return {
        send: (raw: string) => {
          const msg = JSON.parse(raw) as { id?: number; method: MethodName; params: unknown }
          requests.push({ method: msg.method, params: msg.params })
          const reply = (result: unknown) => {
            queueMicrotask(() => handlers.onMessage(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })))
          }
          if (msg.method === "auth.refresh") {
            reply({
              accessToken: "acc-1",
              accessTokenExpiresAt: 1_000_000,
              refreshToken: "refresh-2",
              refreshTokenExpiresAt: 2_000_000,
              principal: { kind: "login", loginId: "owner" },
            })
          } else if (msg.method === "models.list") {
            reply({ models: [], defaultModel: "alpha" })
          } else if (msg.method === "titles.list") {
            reply({ titles: [], defaultTitle: null })
          } else if (msg.method === "session.list") {
            reply({ sessions: [] })
          } else if (msg.method === "actions.list") {
            reply({
              actions: [QUESTIONS_ACTION, PERMISSION_ACTION].map((name) => ({
                name,
                description: name,
                input: { type: "object" },
                output: { type: "object" },
              })),
            })
          } else if (msg.method === "client.setActions") {
            reply({})
          } else if (msg.method === "action.complete") {
            reply({})
          } else {
            reply({})
          }
        },
        close: () => {
          handlers.onClose(1000, "closed")
        },
      }
    },
  }

  const client = new SessionClient(ports)
  return {
    client,
    requests,
    pushNotification: (method: string, params: unknown) => {
      activeSocket?.onMessage?.(JSON.stringify({ jsonrpc: "2.0", method, params }))
    },
  }
}

describe("Artifacts UI and SessionClient dynamic artifact.interact capability", () => {
  test("renders linked custom apps alongside PDF documents in picker grid and full-bleed app viewer header", () => {
    const { client } = createFakeClient()
    const app = artifactItemFromSummary(sampleAppSummary())
    const doc: ArtifactItem = {
      id: "doc_pdf_1",
      kind: "document",
      title: "quarterly-report.pdf",
      mediaType: "application/pdf",
      source: { kind: "retained", sessionId: "s1", contentId: "sha1", referenceId: "att1" },
    }

    const pickerHtml = renderToStaticMarkup(
      createElement(ClientProvider, {
        client,
        children: createElement(
          TooltipProvider,
          null,
          createElement(ArtifactsTab, {
            sessionId: "s1",
            activeArtifact: null,
            sessionArtifacts: [app, doc],
            onSelectArtifact: () => {},
            onUnlinkArtifact: () => {},
            onDeleteArtifact: () => {},
          }),
        ),
      }),
    )
    expect(pickerHtml).toContain("Rabat Weather Dashboard Widget")
    expect(pickerHtml).toContain("quarterly-report.pdf")
    expect(pickerHtml).toContain('data-artifact-kind="app"')
    expect(pickerHtml).toContain("App")
    expect(pickerHtml).toContain("PDF")
    expect(pickerHtml).toContain('data-slot="artifact-card-actions"')

    const headerHtml = renderToStaticMarkup(
      createElement(ClientProvider, {
        client,
        children: createElement(
          TooltipProvider,
          null,
          createElement(ArtifactViewerHeader, {
            artifact: app,
            zoomMode: "fit",
            effectiveScale: 1,
            onSelectZoom: () => {},
            downloading: false,
            onDownload: () => {},
            onReloadArtifact: () => {},
            onCloseArtifact: () => {},
            onExpandArtifact: () => {},
          }),
        ),
      }),
    )
    expect(headerHtml).toContain('data-slot="artifact-network-badge"')
    expect(headerHtml).toContain("Approved network origins: https://api.open-meteo.com")
    expect(headerHtml).toContain('data-slot="artifact-reload"')
    expect(headerHtml).toContain('data-slot="artifact-close"')
    expect(headerHtml).toContain('data-slot="artifact-expand"')
    expect(headerHtml).not.toContain('data-slot="artifact-zoom-control"')
  })

  test("advertises only questions/permissions to Harness, delegates artifact mounts to web-state bridge, and applies live web-state artifact/window messages", async () => {
    const { client, requests } = createFakeClient()
    const setActionCalls = () =>
      requests.filter((r) => r.method === "client.setActions").map((r) => (r.params as { actions: string[] }).actions)

    client.resume()
    await waitForCondition("initial client.setActions", () => setActionCalls().length >= 1)
    expect(setActionCalls()).toEqual([[QUESTIONS_ACTION, PERMISSION_ACTION]])

    const mounted: Array<{ readonly sessionId: string; readonly artifactId: string }> = []
    const unmounted: Array<{ readonly sessionId: string; readonly artifactId: string }> = []
    const executors = new Map<string, (command: string, args: unknown) => Promise<unknown>>()
    client.setMountedArtifactHostBridge((sessionId, artifactId, execute) => {
      mounted.push({ sessionId, artifactId })
      executors.set(`${sessionId}:${artifactId}`, execute)
      return () => {
        unmounted.push({ sessionId, artifactId })
        executors.delete(`${sessionId}:${artifactId}`)
      }
    })

    // Mounting a ready custom app host registers with the web-state bridge without changing Harness client.setActions.
    const receivedCommands: Array<{ command: string; args: unknown }> = []
    const unregisterPrimary = client.registerMountedArtifactHost("s1", "art_weather", async (command, args) => {
      receivedCommands.push({ command, args })
      return { ok: true, value: { refreshed: true } }
    })
    expect(mounted).toEqual([{ sessionId: "s1", artifactId: "art_weather" }])
    expect(setActionCalls()).toEqual([[QUESTIONS_ACTION, PERMISSION_ACTION]])

    const commandResult = await executors.get("s1:art_weather")!("refresh", { unit: "C" })
    expect(receivedCommands).toEqual([{ command: "refresh", args: { unit: "C" } }])
    expect(commandResult).toEqual({ ok: true, value: { refreshed: true } })

    unregisterPrimary()
    expect(unmounted).toEqual([{ sessionId: "s1", artifactId: "art_weather" }])

    // Live /v1/web-state broadcasts update artifactsBySession, artifactStatesById, and windowStates monotonically.
    const summary = sampleAppSummary()
    client.applyWebArtifactMessage({ type: "web.artifact.linked", sessionId: "s1", artifact: summary })
    client.applyWebArtifactMessage({
      type: "web.window.updated",
      window: {
        sessionId: "s1",
        isOpen: true,
        activeTarget: { kind: "app", artifactId: summary.id },
        revision: 2,
        updatedAt: 2001,
      },
    })
    // Stale revision 1 must be ignored.
    client.applyWebArtifactMessage({
      type: "web.window.updated",
      window: {
        sessionId: "s1",
        isOpen: false,
        activeTarget: null,
        revision: 1,
        updatedAt: 1999,
      },
    })
    client.applyWebArtifactMessage({
      type: "web.artifact.state",
      sessionIds: ["s1"],
      artifactId: summary.id,
      state: { city: "Rabat", tempC: 24 },
      stateVersion: 1,
      updatedAt: 2003,
    })

    const state = client.store.getState()
    expect(state.artifactsBySession["s1"]?.map((a) => a.id)).toEqual(["art_weather"])
    expect(state.artifactStatesById["art_weather"]?.state).toEqual({ city: "Rabat", tempC: 24 })
    expect(state.windowStates["s1"]).toEqual<SessionWindowState>({
      sessionId: "s1",
      isOpen: true,
      activeTarget: { kind: "app", artifactId: "art_weather" },
      revision: 2,
      updatedAt: 2001,
    })

    client.signOut()
  })

  test("ArtifactAppViewer finishes loading and mounts the sandboxed iframe even when getArtifactDetail emits fresh allowlist array references", async () => {
    await withHappyDom(async (dom) => {
      const { client } = createFakeClient()
      let bundleCalls = 0
      let detailCalls = 0
      const baseSummary = sampleAppSummary()
      client.downloadArtifactBundle = async () => {
        bundleCalls += 1
        return new TextEncoder().encode("export default function App() { return null }")
      }
      client.getArtifactDetail = async () => {
        detailCalls += 1
        const freshSummary = { ...baseSummary, networkAllowlist: [...baseSummary.networkAllowlist] }
        client.store.setState({
          ...client.store.getState(),
          artifactsById: { ...client.store.getState().artifactsById, [freshSummary.id]: freshSummary },
          artifactStatesById: {
            ...client.store.getState().artifactStatesById,
            [freshSummary.id]: { state: { city: "Paris" }, stateVersion: 1, updatedAt: 2000 },
          },
        })
        return { ...freshSummary, state: { city: "Paris" } }
      }

      const Host = () => {
        const live = useClientState((s) => s.artifactsById[baseSummary.id]) ?? baseSummary
        const item = artifactItemFromSummary(live)
        return createElement(ArtifactAppViewer, { sessionId: "s1", artifact: item })
      }

      const container = dom.document.createElement("div")
      dom.document.body.appendChild(container)
      const root = createRoot(container as unknown as Element)
      try {
        await act(async () => {
          root.render(createElement(ClientProvider, { client, children: createElement(Host) }))
        })
        await waitForCondition("sandbox iframe mounted", () =>
          container.querySelector('[data-slot="artifact-app-iframe"]') !== null,
        )
        const iframe = container.querySelector('[data-slot="artifact-app-iframe"]')
        expect(iframe).not.toBeNull()
        expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts")
        expect(iframe?.getAttribute("src")).toMatch(/^\/v1\/web\/artifact-sandbox\?.*#channel=[0-9a-f]{32}$/)
        expect(container.querySelector('[data-slot="artifact-app-loading"]')).toBeNull()
        expect(bundleCalls).toBe(1)
        expect(detailCalls).toBe(1)
      } finally {
        await act(async () => {
          root.unmount()
        })
      }
    })
  })

  test("useSyncedSessionWindow activates synced app artifact even when session.window.get resolves before artifact.list hydrates artifactsById", async () => {
    await withHappyDom(async (dom) => {
      const { client } = createFakeClient()
      const summary = sampleAppSummary()
      let resolveDetail!: (value: ArtifactSummary & { readonly state: unknown }) => void
      const detailPromise = new Promise<ArtifactSummary & { readonly state: unknown }>((resolve) => {
        resolveDetail = resolve
      })
      client.getArtifactDetail = async () => {
        const detail = await detailPromise
        const { state, ...sum } = detail
        client.store.setState({
          ...client.store.getState(),
          artifactsById: { ...client.store.getState().artifactsById, [sum.id]: sum },
          artifactStatesById: {
            ...client.store.getState().artifactStatesById,
            [sum.id]: { state, stateVersion: sum.stateVersion, updatedAt: sum.updatedAt },
          },
        })
        return detail
      }

      const observed: {
        open: boolean
        openedArtifactsTab: number
        active: ArtifactItem | null
      } = {
        open: false,
        openedArtifactsTab: 0,
        active: null,
      }

      const Probe = () => {
        const artifactsById = useClientState((s) => s.artifactsById)
        const syncedWindow = useClientState((s) => s.windowStates["s1"])
        const [activeArt, setActiveArt] = useState<ArtifactItem | null>(null)
        observed.active = activeArt
        useSyncedSessionWindow({
          activeSessionId: "s1",
          syncedWindow,
          artifactsById,
          client,
          onSetWindowOpen: (open) => {
            observed.open = open
          },
          onOpenArtifactsTab: () => {
            observed.openedArtifactsTab += 1
          },
          onSetActiveArtifact: (_sessionId, artifact) => {
            setActiveArt(artifact)
          },
        })
        return createElement("div", { "data-active-artifact": activeArt?.id ?? "" })
      }

      const container = dom.document.createElement("div")
      dom.document.body.appendChild(container)
      const root = createRoot(container as unknown as Element)
      try {
        await act(async () => {
          root.render(createElement(ClientProvider, { client, children: createElement(Probe) }))
        })

        // 1. session.window.get resolves FIRST while artifactsById is still empty.
        await act(async () => {
          client.store.setState({
            ...client.store.getState(),
            windowStates: {
              s1: {
                sessionId: "s1",
                isOpen: true,
                activeTarget: { kind: "app", artifactId: summary.id },
                revision: 4,
                updatedAt: 4000,
              },
            },
          })
        })
        expect(observed.open).toBe(true)
        expect(observed.openedArtifactsTab).toBe(1)
        expect(observed.active).toBeNull()

        // 2. Now artifact.get / artifact.list resolves later and populates artifactsById.
        await act(async () => {
          resolveDetail({ ...summary, state: { city: "Lyon" } })
          await detailPromise
        })
        await waitForCondition("synced app artifact activated", () =>
          container.querySelector(`[data-active-artifact="${summary.id}"]`) !== null,
        )
        expect(observed.active?.kind).toBe("app")
        expect(observed.active?.id).toBe(summary.id)
      } finally {
        await act(async () => {
          root.unmount()
        })
      }
    })
  })

  test("refreshSessionArtifacts and refreshSessionWindow hydrate via /v1/web/* HTTP endpoints and rehydrate stale state", async () => {
    const summaryV1 = sampleAppSummary({ stateVersion: 1 })
    const summaryV3 = sampleAppSummary({ stateVersion: 3, updatedAt: 5000 })
    const { client } = createFakeClient()
    const fetchedUrls: Array<string> = []
    let listSummary = summaryV1

    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      fetchedUrls.push(url)
      if (url.includes("/v1/web/artifacts?sessionId=s1&scope=session")) {
        return Response.json({ artifacts: [listSummary] })
      }
      if (url.includes(`/v1/web/artifacts/${summaryV1.id}`)) {
        return Response.json({ artifact: { ...summaryV3, state: { city: "Marseille", clicks: 5 } } })
      }
      if (url.includes("/v1/web/sessions/s1/window")) {
        return Response.json({
          window: {
            sessionId: "s1",
            isOpen: true,
            activeTarget: { kind: "app", artifactId: summaryV1.id },
            revision: 1,
            updatedAt: 3000,
          },
        })
      }
      return new Response("not found", { status: 404 })
    }) as unknown as typeof fetch

    try {
      client.resume()
      await waitForCondition("connected", () => client.store.getState().status === "connected")
      client.store.setState({
        ...client.store.getState(),
        artifactsById: { [summaryV1.id]: summaryV1 },
        artifactStatesById: { [summaryV1.id]: { state: { city: "Paris", clicks: 1 }, stateVersion: 1, updatedAt: 2000 } },
      })

      await client.refreshSessionWindow("s1")
      expect(client.store.getState().windowStates["s1"]?.activeTarget).toEqual({
        kind: "app",
        artifactId: summaryV1.id,
      })

      // Live /v1/web-state update advances state to v2.
      client.applyWebArtifactMessage({
        type: "web.artifact.state",
        sessionIds: ["s1"],
        artifactId: summaryV1.id,
        state: { city: "Lyon", clicks: 2 },
        stateVersion: 2,
        updatedAt: 3000,
      })
      expect(client.store.getState().artifactStatesById[summaryV1.id]?.state).toEqual({ city: "Lyon", clicks: 2 })

      // Refresh reporting newer stateVersion 3 triggers GET /v1/web/artifacts/:id hydration.
      listSummary = summaryV3
      await client.refreshSessionArtifacts("s1")
      await waitForCondition("rehydrated state v3", () =>
        client.store.getState().artifactStatesById[summaryV1.id]?.stateVersion === 3,
      )
      expect(client.store.getState().artifactStatesById[summaryV1.id]?.state).toEqual({ city: "Marseille", clicks: 5 })
      expect(fetchedUrls.some((url) => url.includes("/v1/web/artifacts?sessionId=s1&scope=session"))).toBe(true)
      expect(fetchedUrls.some((url) => url.includes("/v1/web/sessions/s1/window"))).toBe(true)
    } finally {
      globalThis.fetch = origFetch
      client.signOut()
    }
  })

  test("ArtifactAppViewer isolates state across artifact switches and ignores stale detail over live updates", async () => {
    await withHappyDom(async (dom) => {
      const { client } = createFakeClient()
      const appA = sampleAppSummary({ id: "art_a", title: "App A", stateVersion: 2 })
      const appB = sampleAppSummary({ id: "art_b", title: "App B", stateVersion: 0 })

      client.store.setState({
        ...client.store.getState(),
        artifactsById: { [appA.id]: appA, [appB.id]: appB },
        artifactStatesById: {
          [appA.id]: { state: { secret: "from-A" }, stateVersion: 2, updatedAt: 2000 },
        },
      })

      let resolveBDetail!: (value: ArtifactSummary & { readonly state: unknown }) => void
      let failBDetail = true
      client.downloadArtifactBundle = async () => new TextEncoder().encode("export default function App() { return null }")
      client.getArtifactDetail = async (id: string) => {
        if (id === appA.id) return { ...appA, state: { secret: "from-A" } }
        if (failBDetail) throw new Error("temporary network failure")
        return await new Promise<ArtifactSummary & { readonly state: unknown }>((resolve) => {
          resolveBDetail = resolve
        })
      }

      const container = dom.document.createElement("div")
      dom.document.body.appendChild(container)
      const root = createRoot(container as unknown as Element)
      try {
        // 1. Mount App A (hydrated), then switch to unhydrated App B with failing getArtifactDetail.
        await act(async () => {
          root.render(
            createElement(ClientProvider, {
              client,
              children: createElement(ArtifactAppViewer, {
                sessionId: "s1",
                artifact: artifactItemFromSummary(appA),
              }),
            }),
          )
        })
        await waitForCondition("App A iframe mounted", () =>
          container.querySelector('[data-slot="artifact-app-host"]')?.getAttribute("data-artifact-id") === appA.id,
        )

        // Capture posted runtime_init messages from App B's bridge.
        const postedToB: Array<Record<string, unknown>> = []
        await act(async () => {
          root.render(
            createElement(ClientProvider, {
              client,
              children: createElement(ArtifactAppViewer, {
                sessionId: "s1",
                artifact: artifactItemFromSummary(appB),
              }),
            }),
          )
        })
        await waitForCondition("App B iframe mounted", () =>
          container.querySelector('[data-slot="artifact-app-host"]')?.getAttribute("data-artifact-id") === appB.id,
        )

        const iframeB = container.querySelector('[data-slot="artifact-app-iframe"]')!
        const channelMatch = /#channel=([0-9a-f]{32})$/.exec(iframeB.getAttribute("src") ?? "")
        expect(channelMatch).not.toBeNull()
        const channelId = channelMatch![1]!
        const fakeWin = {
          postMessage: (msg: Record<string, unknown>) => postedToB.push(msg),
        }
        Object.defineProperty(iframeB, "contentWindow", { value: fakeWin, configurable: true })

        // Verify App B's initial state is empty ({}), NOT leaked from App A ("from-A").
        clearCuratedRuntimeCache()
        const origFetch = globalThis.fetch
        globalThis.fetch = (async () => new Response("export default {};", { status: 200 })) as unknown as typeof fetch
        try {
          dom.window.dispatchEvent(
            new dom.window.MessageEvent("message", {
              source: fakeWin as unknown as typeof dom.window,
              origin: "null",
              data: { channelId, type: "bootstrap_ready" },
            }),
          )
          await waitForCondition("App B runtime_init posted", () =>
            postedToB.some((m) => m.type === "runtime_init"),
          )
          const initB = postedToB.find((m) => m.type === "runtime_init")!
          expect(initB.initialState).toEqual({})
          expect(initB.stateVersion).toBe(0)

          // 2. Out-of-order getArtifactDetail (v1) must not overwrite newer live state (v3).
          failBDetail = false
          const postedToB2: Array<Record<string, unknown>> = []
          await act(async () => {
            root.render(
              createElement(ClientProvider, {
                client,
                children: createElement(ArtifactAppViewer, {
                  sessionId: "s1",
                  artifact: artifactItemFromSummary(appB),
                  reloadSeq: 1,
                }),
              }),
            )
          })
          // Live ARTIFACT_STATE_UPDATED advances App B to v3 before detail (v1) resolves.
          await act(async () => {
            client.store.setState({
              ...client.store.getState(),
              artifactStatesById: {
                ...client.store.getState().artifactStatesById,
                [appB.id]: { state: { fresh: true }, stateVersion: 3, updatedAt: 5000 },
              },
            })
            resolveBDetail({ ...appB, stateVersion: 1, state: { stale: true } })
          })
          await waitForCondition("App B reloaded iframe mounted", () =>
            container.querySelector('[data-slot="artifact-app-iframe"]') !== null,
          )
          const iframeB2 = container.querySelector('[data-slot="artifact-app-iframe"]')!
          const channelId2 = /#channel=([0-9a-f]{32})$/.exec(iframeB2.getAttribute("src") ?? "")![1]!
          const fakeWin2 = {
            postMessage: (msg: Record<string, unknown>) => postedToB2.push(msg),
          }
          Object.defineProperty(iframeB2, "contentWindow", { value: fakeWin2, configurable: true })
          dom.window.dispatchEvent(
            new dom.window.MessageEvent("message", {
              source: fakeWin2 as unknown as typeof dom.window,
              origin: "null",
              data: { channelId: channelId2, type: "bootstrap_ready" },
            }),
          )
          await waitForCondition("App B2 runtime_init posted", () =>
            postedToB2.some((m) => m.type === "runtime_init"),
          )
          const initB2 = postedToB2.find((m) => m.type === "runtime_init")!
          expect(initB2.initialState).toEqual({ fresh: true })
          expect(initB2.stateVersion).toBe(3)
        } finally {
          globalThis.fetch = origFetch
          clearCuratedRuntimeCache()
        }
      } finally {
        await act(async () => {
          root.unmount()
        })
      }
    })
  })

  test("BuiltinAppRegistry renders registered builtin targets without an iframe and shows fallback for unknown apps", () => {
    const registry = new BuiltinAppRegistry()
    const unregister = registry.register("chess", ({ sessionId, target }) =>
      createElement("div", { "data-chess-board": target.ref, "data-session": sessionId }, target.title),
    )
    const rendered = renderToStaticMarkup(
      createElement(BuiltinAppHost, {
        registry,
        sessionId: "s1",
        target: { kind: "builtin", app: "chess", ref: "game-42", title: "Board 42", focus: { move: 5 } },
      }),
    )
    expect(rendered).toContain('data-slot="builtin-app-host"')
    expect(rendered).toContain('data-chess-board="game-42"')
    expect(rendered).toContain("Board 42")
    expect(rendered).not.toContain("<iframe")

    const fallback = renderToStaticMarkup(
      createElement(BuiltinAppHost, {
        registry,
        sessionId: "s1",
        target: { kind: "builtin", app: "unknown-app", ref: "x", title: "Missing App" },
      }),
    )
    expect(fallback).toContain('data-slot="builtin-app-unregistered"')
    expect(fallback).toContain("unknown-app")
    unregister()

    // Also confirm ArtifactsTab renders defaultBuiltinAppRegistry targets directly.
    const { client } = createFakeClient()
    const cleanup = defaultBuiltinAppRegistry.register("demo-app", ({ target }) =>
      createElement("section", { "data-demo-ref": target.ref }, target.title),
    )
    try {
      const tabHtml = renderToStaticMarkup(
        createElement(ClientProvider, {
          client,
          children: createElement(
            TooltipProvider,
            null,
            createElement(ArtifactsTab, {
              sessionId: "s1",
              activeArtifact: builtinArtifactItemFromTarget({
                kind: "builtin",
                app: "demo-app",
                ref: "r1",
                title: "Demo Builtin",
              }),
              sessionArtifacts: [],
              onSelectArtifact: () => {},
            }),
          ),
        }),
      )
      expect(tabHtml).toContain('data-demo-ref="r1"')
      expect(tabHtml).not.toContain("<iframe")
    } finally {
      cleanup()
    }
  })

  test("safeMarkdownUrlTransform allows content:// strictly on img src, and RetainedMedia supports primary window-target click plus secondary zoom", async () => {
    expect(safeMarkdownUrlTransform("content://stored_abc123", "src")).toBe("content://stored_abc123")
    expect(safeMarkdownUrlTransform("content://stored_abc123", "href")).toBe("")
    expect(safeMarkdownUrlTransform("https://example.com/a", "href")).toBe("https://example.com/a")
    expect(safeMarkdownUrlTransform("javascript:alert(1)", "src")).toBe("")

    await withHappyDom(async (dom) => {
      const { client } = createFakeClient()
      client.store.setState({ ...client.store.getState(), activeSessionId: "s1" })
      client.cachedMediaUrl = () => "blob:chess-board"
      const openedTargets: Array<SessionWindowTarget> = []
      const target: SessionWindowTarget = { kind: "builtin", app: "chess", ref: "g1", title: "Game 1" }

      const container = dom.document.createElement("div")
      dom.document.body.appendChild(container)
      const root = createRoot(container as unknown as Element)
      try {
        await act(async () => {
          root.render(
            createElement(ClientProvider, {
              client,
              children: createElement(RetainedMedia, {
                entry: {
                  content: { contentId: "sha_img", representationId: "rep_img", mediaType: "image/png" },
                  name: "Board Snapshot",
                },
                referenceId: "stored_1",
                onPrimaryClick: () => openedTargets.push(target),
                primaryActionLabel: "Open Board Snapshot in Secondary Window",
              }),
            }),
          )
        })
        const primaryBtn = container.querySelector('[data-slot="media-image-single"]') as HTMLButtonElement | null
        const zoomBtn = container.querySelector('[data-slot="media-image-zoom"]') as HTMLButtonElement | null
        expect(primaryBtn).not.toBeNull()
        expect(zoomBtn).not.toBeNull()
        expect(primaryBtn?.getAttribute("data-window-target")).toBe("true")

        await act(async () => {
          primaryBtn?.click()
        })
        expect(openedTargets).toEqual([target])

        await act(async () => {
          zoomBtn?.click()
        })
        expect(dom.document.body.querySelector('[role="dialog"]')).not.toBeNull()
      } finally {
        await act(async () => {
          root.unmount()
        })
      }
    })
  })
})
