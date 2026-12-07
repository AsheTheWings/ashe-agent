import { describe, expect, test } from "bun:test"
import { act, createElement, useState } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { Window } from "happy-dom"
import {
  ARTIFACT_INTERACT_ACTION,
  PERMISSION_ACTION,
  QUESTIONS_ACTION,
  type ArtifactSummary,
  type MethodName,
  type SessionWindowState,
} from "@ashe-agent/protocol"
import { ClientProvider, useClientState } from "../src/app/client-context.tsx"
import { TooltipProvider } from "../src/components/ui/tooltip.tsx"
import { ArtifactAppViewer } from "../src/client/artifacts/ArtifactAppViewer.tsx"
import { clearCuratedRuntimeCache } from "../src/client/artifacts/runtime-loader.ts"
import { useSyncedSessionWindow } from "../src/client/artifacts/window-sync.ts"
import {
  ArtifactsTab,
  ArtifactViewerHeader,
  artifactItemFromSummary,
  type ArtifactItem,
} from "../src/client/ArtifactsPanel.tsx"
import { SessionClient } from "../src/session/client.ts"
import type { SessionClientPorts, Socket, SocketHandlers } from "../src/session/ports.ts"

const sampleAppSummary = (overrides: Partial<ArtifactSummary> = {}): ArtifactSummary => ({
  id: "art_weather",
  kind: "app",
  source: "custom",
  builtinType: null,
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
              actions: [QUESTIONS_ACTION, PERMISSION_ACTION, ARTIFACT_INTERACT_ACTION].map((name) => ({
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

  test("dynamically advertises artifact.interact ONLY while a custom app host is mounted and applies live artifact/window events", async () => {
    const { client, requests, pushNotification } = createFakeClient()
    const setActionCalls = () =>
      requests.filter((r) => r.method === "client.setActions").map((r) => (r.params as { actions: string[] }).actions)

    client.resume()
    await waitForCondition("initial client.setActions", () => setActionCalls().length >= 1)
    expect(setActionCalls()).toEqual([[QUESTIONS_ACTION, PERMISSION_ACTION]])

    // Mounting a ready custom app host advertises artifact.interact.
    const receivedCommands: Array<{ command: string; args: unknown }> = []
    const unregisterPrimary = client.registerMountedArtifactHost("s1", "art_weather", async (command, args) => {
      receivedCommands.push({ command, args })
      return { ok: true, value: { refreshed: true } }
    })
    await waitForCondition("artifact.interact advertised", () =>
      Boolean(setActionCalls().at(-1)?.includes(ARTIFACT_INTERACT_ACTION)),
    )
    expect(setActionCalls().at(-1)).toEqual([QUESTIONS_ACTION, PERMISSION_ACTION, ARTIFACT_INTERACT_ACTION])

    // Stacking a modal mount and closing it keeps artifact.interact advertised via the primary host.
    const unregisterModal = client.registerMountedArtifactHost("s1", "art_weather", async (command, args) => {
      receivedCommands.push({ command: `modal:${command}`, args })
      return { ok: true, value: { fromModal: true } }
    })
    unregisterModal()
    await Promise.resolve()
    expect(setActionCalls().at(-1)).toEqual([QUESTIONS_ACTION, PERMISSION_ACTION, ARTIFACT_INTERACT_ACTION])

    // Incoming action.execute routes to the mounted host and settles via action.complete.
    pushNotification("action.execute", {
      actionId: "act_1",
      sessionId: "s1",
      name: ARTIFACT_INTERACT_ACTION,
      arguments: { artifactId: "art_weather", command: "refresh", args: { unit: "C" } },
    })
    await waitForCondition("action.complete sent", () => requests.some((r) => r.method === "action.complete"))
    expect(receivedCommands).toEqual([{ command: "refresh", args: { unit: "C" } }])
    const completed = requests.find((r) => r.method === "action.complete")
    expect(completed?.params).toEqual({
      sessionId: "s1",
      actionId: "act_1",
      result: { ok: true, value: { refreshed: true } },
    })

    // Unmounting withdraws artifact.interact immediately.
    unregisterPrimary()
    await waitForCondition("artifact.interact withdrawn", () =>
      !setActionCalls().at(-1)?.includes(ARTIFACT_INTERACT_ACTION),
    )
    expect(setActionCalls().at(-1)).toEqual([QUESTIONS_ACTION, PERMISSION_ACTION])

    // Live events update artifactsBySession, artifactStatesById, and windowStates monotonically.
    const summary = sampleAppSummary()
    pushNotification("session.event", {
      sessionId: "s1",
      seq: 1,
      timestamp: 2000,
      event: { type: "ARTIFACT_LINKED", artifact: summary },
    })
    pushNotification("session.event", {
      sessionId: "s1",
      seq: 2,
      timestamp: 2001,
      event: {
        type: "SESSION_WINDOW_UPDATED",
        isOpen: true,
        activeTarget: { kind: "app", artifactId: summary.id },
        revision: 2,
        updatedAt: 2001,
      },
    })
    // Stale revision 1 must be ignored.
    pushNotification("session.event", {
      sessionId: "s1",
      seq: 3,
      timestamp: 2002,
      event: {
        type: "SESSION_WINDOW_UPDATED",
        isOpen: false,
        activeTarget: null,
        revision: 1,
        updatedAt: 1999,
      },
    })
    pushNotification("session.event", {
      sessionId: "s1",
      seq: 4,
      timestamp: 2003,
      event: {
        type: "ARTIFACT_STATE_UPDATED",
        artifactId: summary.id,
        state: { city: "Rabat", tempC: 24 },
        stateVersion: 1,
        updatedAt: 2003,
      },
    })
    await waitForCondition("artifact state hydrated", () =>
      client.store.getState().artifactStatesById["art_weather"]?.stateVersion === 1,
    )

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

  test("reconnect applies inline-replayed ARTIFACT_STATE_UPDATED and rehydrates stale artifactStatesById via artifact.get", async () => {
    const requests: Array<{ readonly method: string; readonly params: unknown }> = []
    const summaryV1 = sampleAppSummary({ stateVersion: 1 })
    const summaryV3 = sampleAppSummary({ stateVersion: 3, updatedAt: 5000 })
    let subscribeMode: "inline" | "compacted" = "inline"
    const storageData = new Map<string, string>([["ashe-agent.refreshToken:ws://127.0.0.1:9999/v1/ws", "refresh-tok"]])
    let socketHandlers: SocketHandlers | null = null

    const client = new SessionClient({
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
        storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      },
      openSocket: (_url: string, handlers: SocketHandlers): Socket => {
        socketHandlers = handlers
        queueMicrotask(() => handlers.onOpen())
        return {
          send: (raw: string) => {
            const msg = JSON.parse(raw) as { id?: number; method: MethodName; params: Record<string, unknown> }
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
              reply({ actions: [] })
            } else if (msg.method === "client.setActions") {
              reply({})
            } else if (msg.method === "session.subscribe") {
              const sessionSummary = {
                id: "s1",
                sessionDir: "/tmp/s1",
                title: "Weather",
                titleSource: "auto",
                agent: { sessionId: "s1", title: "untitled", model: { id: "alpha", temperature: null, reasoningEffort: null } },
                selection: { title: "untitled", model: { id: "alpha", temperature: null, reasoningEffort: null }, maxCheckpointWindowSize: null },
                activeSelection: null,
                titleSettings: {},
                activity: "idle",
                createdAt: 1000,
                lastSeq: subscribeMode === "inline" ? 2 : 5,
              }
              if (subscribeMode === "inline") {
                reply({
                  session: sessionSummary,
                  events: [
                    {
                      sessionId: "s1",
                      seq: 2,
                      timestamp: 3000,
                      event: {
                        type: "ARTIFACT_STATE_UPDATED",
                        artifactId: summaryV1.id,
                        state: { city: "Lyon", clicks: 2 },
                        stateVersion: 2,
                        updatedAt: 3000,
                      },
                    },
                  ],
                })
              } else {
                reply({ session: sessionSummary, events: [] })
              }
            } else if (msg.method === "artifact.list") {
              reply({ artifacts: [subscribeMode === "inline" ? summaryV1 : summaryV3] })
            } else if (msg.method === "artifact.get") {
              reply({ artifact: { ...summaryV3, state: { city: "Marseille", clicks: 5 } } })
            } else if (msg.method === "session.window.get") {
              reply({ window: { sessionId: "s1", isOpen: true, activeTarget: { kind: "app", artifactId: summaryV1.id }, revision: 1, updatedAt: 3000 } })
            } else if (msg.method === "session.observe") {
              reply({
                sessionId: "s1",
                revision: "r1",
                cursor: 1,
                selection: { title: "untitled", model: { id: "alpha", temperature: null, reasoningEffort: null }, maxCheckpointWindowSize: null },
                activeSelection: null,
                titleSettings: {},
                pending: [],
                execution: { activeTurnId: null, activity: "idle", canRetry: false, retryReason: null, canRewind: false, canFork: false, activeWorkflow: "none", restorePending: false },
                userTurnIds: [],
                checkpointWindow: { position: 1, checkpointWindowSize: 0, maxCheckpointWindowSize: null, reserve: 40_000, latestSnapshotId: null },
                providerUsage: { inputTokens: null, outputTokens: null, reasoningTokens: null, cachedTokens: null },
                attention: [],
              })
            } else if (msg.method === "session.semantics.page") {
              reply({ object: String(msg.params.object ?? "entries"), revision: "r1", items: [], nextCursor: null, latestCheckpointWindowSnapshotId: null })
            } else if (msg.method === "session.timelines.get") {
              reply({ currentCheckpointWindowPosition: 1, secondaryTimelines: [], primaryTimeline: [], trimmedOpenCount: 0 })
            } else if (msg.method === "session.title.get") {
              reply({ title: "untitled", displayTitle: "Untitled", description: null, preferredSettings: null, builtin: true, providerId: null, toolsets: [], instructions: { source: "none", text: null }, rules: [], grants: [], hasGrants: false })
            } else {
              reply({})
            }
          },
          close: () => {
            handlers.onClose(1000, "closed")
          },
        }
      },
    })

    try {
      client.resume()
      await waitForCondition("connected", () => client.store.getState().status === "connected")
      // Seed prior hydrated state at version 1.
      client.store.setState({
        ...client.store.getState(),
        artifactsById: { [summaryV1.id]: summaryV1 },
        artifactStatesById: { [summaryV1.id]: { state: { city: "Paris", clicks: 1 }, stateVersion: 1, updatedAt: 2000 } },
      })

      // Part 1: inline-replayed ARTIFACT_STATE_UPDATED on subscribe updates artifactStatesById to version 2.
      await client.open("s1")
      await waitForCondition("inline replayed artifact state v2", () =>
        client.store.getState().artifactStatesById[summaryV1.id]?.stateVersion === 2,
      )
      expect(client.store.getState().artifactStatesById[summaryV1.id]?.state).toEqual({ city: "Lyon", clicks: 2 })

      // Part 2: compacted reconnect (empty inline events) where artifact.list reports newer stateVersion 3 -> triggers artifact.get hydration.
      subscribeMode = "compacted"
      await client.refreshSessionArtifacts("s1")
      await waitForCondition("compacted reconnect rehydrated state v3", () =>
        client.store.getState().artifactStatesById[summaryV1.id]?.stateVersion === 3,
      )
      expect(client.store.getState().artifactStatesById[summaryV1.id]?.state).toEqual({ city: "Marseille", clicks: 5 })
      expect(socketHandlers).not.toBeNull()
    } finally {
      client.signOut()
    }
  })

  test("ArtifactAppViewer isolates state across artifact switches, ignores stale detail over live updates, and guards builtin sources", async () => {
    await withHappyDom(async (dom) => {
      const { client } = createFakeClient()
      const appA = sampleAppSummary({ id: "art_a", title: "App A", stateVersion: 2 })
      const appB = sampleAppSummary({ id: "art_b", title: "App B", stateVersion: 0 })
      const appBuiltin = sampleAppSummary({ id: "art_builtin", source: "builtin", builtinType: "demo", title: "Built-in Demo" })

      client.store.setState({
        ...client.store.getState(),
        artifactsById: { [appA.id]: appA, [appB.id]: appB, [appBuiltin.id]: appBuiltin },
        artifactStatesById: {
          [appA.id]: { state: { secret: "from-A" }, stateVersion: 2, updatedAt: 2000 },
        },
      })

      let resolveBDetail!: (value: ArtifactSummary & { readonly state: unknown }) => void
      let failBDetail = true
      let bundleRequests = 0
      client.downloadArtifactBundle = async () => {
        bundleRequests += 1
        return new TextEncoder().encode("export default function App() { return null }")
      }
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

        // 3. Built-in source is guarded cleanly without issuing a 404 bundle download.
        const beforeBuiltinDownloads = bundleRequests
        await act(async () => {
          root.render(
            createElement(ClientProvider, {
              client,
              children: createElement(ArtifactAppViewer, {
                sessionId: "s1",
                artifact: artifactItemFromSummary(appBuiltin),
              }),
            }),
          )
        })
        await waitForCondition("builtin error displayed", () =>
          container.querySelector('[data-slot="artifact-app-error"]') !== null,
        )
        expect(bundleRequests).toBe(beforeBuiltinDownloads)
      } finally {
        await act(async () => {
          root.unmount()
        })
      }
    })
  })
})
