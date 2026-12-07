import { describe, expect, test } from "bun:test"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { Window } from "happy-dom"
import {
  DEFAULT_CHESS_FEN,
  type ChessGameDetail,
  type ChessGameSummary,
} from "@ashe-agent/web-chess/shared"
import {
  ChessApp,
  type ChessBuiltinTarget,
  type ChessHostAdapter,
  type ChessUpdateEvent,
} from "@ashe-agent/web-chess/client"
import { defaultBuiltinAppRegistry } from "../src/client/artifacts/builtin-registry.tsx"
import "../src/client/artifacts/chess-builtin.tsx"
import { ArtifactViewerHeader, ArtifactsTab } from "../src/client/ArtifactsPanel.tsx"
import { WebStateClient } from "../src/client/web-state-client.ts"

const waitFor = async (what: string, check: () => boolean, timeoutMs = 2_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 5))
  }
}

const withHappyDom = async (run: (dom: Window) => Promise<void>) => {
  const dom = new Window({ url: "https://ashe.example" })
  const prior = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    PointerEvent: globalThis.PointerEvent,
    localStorage: globalThis.localStorage,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, {
    window: dom,
    document: dom.document,
    navigator: dom.navigator,
    HTMLElement: dom.HTMLElement,
    HTMLInputElement: dom.HTMLInputElement,
    HTMLTextAreaElement: dom.HTMLTextAreaElement,
    Node: dom.Node,
    Event: dom.Event,
    PointerEvent: dom.PointerEvent,
    localStorage: dom.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  try {
    await run(dom)
  } finally {
    Object.assign(globalThis, prior)
    await dom.happyDOM.close()
  }
}

const makeGameDetail = (overrides: Partial<ChessGameDetail> = {}): ChessGameDetail => ({
  id: "chess_test_1",
  title: "Test Match",
  sessionId: "sess-1",
  mode: "human_vs_engine",
  seats: { white: { kind: "human", label: "You" }, black: { kind: "engine", label: "Stockfish" } },
  initialFen: DEFAULT_CHESS_FEN,
  currentFen: "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
  pgn: "1. e4 e5",
  turn: "w",
  ply: 2,
  inCheck: false,
  status: "active",
  result: "*",
  termination: null,
  opening: "King's Pawn Game",
  eco: "C20",
  autoBudget: 20,
  autoPliesUsed: 0,
  autoPaused: false,
  autoPausedReason: null,
  stepSeq: 0,
  revision: 3,
  createdAt: 1000,
  updatedAt: 2000,
  engineThinking: false,
  moves: [
    {
      id: 1,
      gameId: "chess_test_1",
      ply: 1,
      san: "e4",
      uci: "e2e4",
      fromSquare: "e2",
      toSquare: "e4",
      promotion: null,
      fenAfter: "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
      actorKind: "human",
      actorSessionId: null,
      evalCp: 25,
      evalMate: null,
      classification: null,
      bestMoveUci: null,
      createdAt: 1100,
    },
    {
      id: 2,
      gameId: "chess_test_1",
      ply: 2,
      san: "e5",
      uci: "e7e5",
      fromSquare: "e7",
      toSquare: "e5",
      promotion: null,
      fenAfter: "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
      actorKind: "engine",
      actorSessionId: null,
      evalCp: 20,
      evalMate: null,
      classification: null,
      bestMoveUci: null,
      createdAt: 1200,
    },
  ],
  annotations: [],
  ...overrides,
})

describe("Chess client UI and builtin app registration (component)", () => {
  test("registers chess in defaultBuiltinAppRegistry and renders Chess launcher in ArtifactsTab", () => {
    expect(defaultBuiltinAppRegistry.has("chess")).toBe(true)
    const html = renderToStaticMarkup(
      createElement(ArtifactsTab, {
        sessionId: "sess-1",
        activeArtifact: null,
        sessionArtifacts: [],
        onSelectArtifact: () => {},
      }),
    )
    expect(html).toContain('data-slot="builtin-app-launcher"')
    expect(html).toContain('data-builtin-app="chess"')
    expect(html).toContain("Chess")
  })

  test("renders game, hides eval bar by default in human_vs_engine, shows graceful engine_unavailable Hint, scrubs plies, and syncs live updates", async () => {
    await withHappyDom(async (dom) => {
      let currentGame = makeGameDetail()
      const listeners = new Set<(event: ChessUpdateEvent) => void>()
      const opened: Array<ChessBuiltinTarget> = []
      const postedMoves: Array<string> = []

      const host: ChessHostAdapter = {
        fetchAuthed: async (path, init) => {
          if (path.startsWith("/v1/web/chess/assets/catalog.json")) {
            return new Response(
              JSON.stringify({
                pieceCodes: ["wk", "wq", "wr", "wb", "wn", "wp", "bk", "bq", "br", "bb", "bn", "bp"],
                boards: [{ slug: "green", name: "Green", light: "#ebecd0", dark: "#739552", coordLight: "#739552", coordDark: "#ebecd0", preview: null, texture: null }],
                pieces: [],
                sounds: [{ slug: "synth", name: "Built-in Synth", dir: null, files: [] }],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            )
          }
          if (path.startsWith("/v1/web/chess/games?")) {
            const summary: ChessGameSummary = { ...currentGame }
            return new Response(JSON.stringify({ games: [summary] }), { status: 200 })
          }
          if (path === `/v1/web/chess/games/${currentGame.id}` && (!init?.method || init.method === "GET")) {
            return new Response(JSON.stringify({ game: currentGame }), { status: 200 })
          }
          if (path === `/v1/web/chess/games/${currentGame.id}/hint`) {
            return new Response(
              JSON.stringify({ code: "engine_unavailable", message: "stockfish executable not found" }),
              { status: 503 },
            )
          }
          if (path === `/v1/web/chess/games/${currentGame.id}/moves`) {
            const body = JSON.parse(String(init?.body ?? "{}")) as { move: string }
            postedMoves.push(body.move)
            currentGame = makeGameDetail({
              ply: 3,
              revision: 4,
              turn: "b",
              currentFen: "rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2",
              moves: [
                ...currentGame.moves,
                {
                  id: 3,
                  gameId: "chess_test_1",
                  ply: 3,
                  san: "Nf3",
                  uci: "g1f3",
                  fromSquare: "g1",
                  toSquare: "f3",
                  promotion: null,
                  fenAfter: "rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2",
                  actorKind: "human",
                  actorSessionId: null,
                  evalCp: null,
                  evalMate: null,
                  classification: null,
                  bestMoveUci: null,
                  createdAt: 1300,
                },
              ],
            })
            return new Response(JSON.stringify({ game: currentGame }), { status: 200 })
          }
          return new Response(JSON.stringify({ code: "not_found", message: "not found" }), { status: 404 })
        },
        subscribeChessUpdates: (fn) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        onOpenTarget: (t) => opened.push(t),
      }

      const container = dom.document.createElement("div")
      dom.document.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      await act(async () => {
        root.render(
          createElement(ChessApp, {
            sessionId: "sess-1",
            target: { kind: "builtin", app: "chess", ref: currentGame.id, title: currentGame.title },
            host,
          }),
        )
      })

      await waitFor("board loaded", () => container.querySelector('[data-slot="chess-board"]') !== null)

      // Eval bar is hidden by default during human_vs_engine
      expect(container.querySelector('[data-slot="chess-eval-bar"]')).toBeNull()

      // Clicking Hint shows graceful engine_unavailable message
      const hintBtn = container.querySelector('[data-slot="chess-hint-btn"]') as unknown as HTMLButtonElement
      await act(async () => {
        hintBtn.click()
      })
      await waitFor("hint error shown", () => container.querySelector('[data-slot="chess-hint-error"]') !== null)
      expect(container.querySelector('[data-slot="chess-hint-error"]')?.textContent).toContain("Stockfish is not installed")

      // Ply scrubbing via move list shows "Back to live" banner
      const ply1Cell = container.querySelector('[data-slot="chess-move-cell"][data-ply="1"]') as unknown as HTMLButtonElement
      await act(async () => {
        ply1Cell.click()
      })
      expect(container.querySelector('[data-slot="chess-history-banner"]')?.textContent).toContain("Inspecting ply 1 of 2")

      // Clicking "Back to live" returns to ply 2
      const backBtn = container.querySelector('[data-slot="chess-history-banner"] button') as unknown as HTMLButtonElement
      await act(async () => {
        backBtn.click()
      })
      expect(container.querySelector('[data-slot="chess-history-banner"]')).toBeNull()

      // Focus jump via target.focus.ply (simulating Chat board snapshot click)
      await act(async () => {
        root.render(
          createElement(ChessApp, {
            sessionId: "sess-1",
            target: { kind: "builtin", app: "chess", ref: currentGame.id, title: currentGame.title, focus: { ply: 1 } },
            host,
          }),
        )
      })
      expect(container.querySelector('[data-slot="chess-app"]')?.getAttribute("data-view-ply")).toBe("1")

      // Live web.chess.updated event refetches the game
      currentGame = makeGameDetail({ ply: 2, title: "Updated Title", revision: 5 })
      await act(async () => {
        for (const fn of listeners) {
          fn({ gameId: currentGame.id, sessionId: "sess-1", revision: 5, updatedAt: 5000, reason: "move" })
        }
      })
      await waitFor("updated title", () => (container.textContent ?? "").includes("Updated Title"))

      await act(async () => {
        root.unmount()
      })
    })
  })

  test("WebStateClient dispatches web.chess.updated to subscribeChessUpdates listeners", () => {
    const client = new WebStateClient(
      "ws://127.0.0.1:7430/v1/web-state",
      () => null,
      async () => {},
    )
    const received: Array<string> = []
    const unsub = client.subscribeChessUpdates((event) => {
      received.push(`${event.gameId}:${event.revision}:${event.reason}`)
    })
    ;(client as unknown as { receive: (m: unknown) => void }).receive({
      type: "web.chess.updated",
      gameId: "chess_abc",
      sessionId: "sess-1",
      revision: 7,
      updatedAt: 9999,
      reason: "engine_move",
    })
    expect(received).toEqual(["chess_abc:7:engine_move"])
    unsub()
    ;(client as unknown as { receive: (m: unknown) => void }).receive({
      type: "web.chess.updated",
      gameId: "chess_abc",
      sessionId: "sess-1",
      revision: 8,
      updatedAt: 10000,
      reason: "takeback",
    })
    expect(received).toEqual(["chess_abc:7:engine_move"])
  })

  test("preserves trailing spaces across MiddleTruncatedFilename split and keeps default Engine ELO valid under HTML5 step", async () => {
    const headerHtml = renderToStaticMarkup(
      createElement(ArtifactViewerHeader, {
        artifact: {
          kind: "builtin",
          id: "builtin:chess:chess_1",
          app: "chess",
          ref: "chess_1",
          title: "Chess: White vs Black",
        },
        zoomMode: "fit",
        effectiveScale: 1,
        onSelectZoom: () => {},
        downloading: false,
        onDownload: () => {},
        onCloseArtifact: () => {},
        onExpandArtifact: () => {},
      }),
    )
    expect(headerHtml).toContain("whitespace-pre")
    expect(headerHtml).toContain("Chess: White </span>")

    await withHappyDom(async (dom) => {
      const host: ChessHostAdapter = {
        fetchAuthed: async (path) => {
          if (path.startsWith("/v1/web/chess/assets/catalog.json")) {
            return new Response(
              JSON.stringify({ pieceCodes: [], boards: [], pieces: [], sounds: [] }),
              { status: 200 },
            )
          }
          return new Response(JSON.stringify({ games: [] }), { status: 200 })
        },
        subscribeChessUpdates: () => () => {},
      }
      const container = dom.document.createElement("div")
      dom.document.body.appendChild(container)
      const root = createRoot(container as unknown as Element)
      await act(async () => {
        root.render(
          createElement(ChessApp, {
            sessionId: "sess-1",
            target: { kind: "builtin", app: "chess", ref: "lobby", title: "Chess" },
            host,
          }),
        )
      })
      await waitFor("new game form rendered", () => container.querySelector('input[type="number"]') !== null)
      const eloInput = container.querySelector('input[type="number"]') as unknown as HTMLInputElement
      const min = Number(eloInput.getAttribute("min"))
      const step = Number(eloInput.getAttribute("step"))
      const val = Number(eloInput.value)
      expect((val - min) % step).toBe(0)
      await act(async () => {
        root.unmount()
      })
    })
  })

  test("keeps WS subscription stable across ply scrub/mute, ignores older revisions, gates stale analysis lines, and preserves import text on error", async () => {
    await withHappyDom(async (dom) => {
      let currentGame = makeGameDetail({ mode: "human_vs_human", revision: 5 })
      let gameFetchCount = 0
      let subscribeCount = 0
      const listeners = new Set<(event: ChessUpdateEvent) => void>()

      const host: ChessHostAdapter = {
        fetchAuthed: async (path, init) => {
          if (path.startsWith("/v1/web/chess/assets/catalog.json")) {
            return new Response(
              JSON.stringify({ pieceCodes: [], boards: [], pieces: [], sounds: [] }),
              { status: 200 },
            )
          }
          if (path.startsWith("/v1/web/chess/games?")) {
            return new Response(JSON.stringify({ games: [{ ...currentGame }] }), { status: 200 })
          }
          if (path === `/v1/web/chess/games/${currentGame.id}` && (!init?.method || init.method === "GET")) {
            gameFetchCount++
            return new Response(JSON.stringify({ game: currentGame }), { status: 200 })
          }
          if (path === `/v1/web/chess/games/${currentGame.id}/analyze`) {
            return new Response(
              JSON.stringify({
                analysis: {
                  fen: currentGame.currentFen,
                  bestMoveUci: "g1f3",
                  bestMoveSan: "Nf3",
                  depth: 12,
                  lines: [
                    { multipv: 1, depth: 12, score: { type: "cp", value: 30 }, pvUci: ["g1f3"], pvSan: ["Nf3"] },
                  ],
                },
              }),
              { status: 200 },
            )
          }
          if (path === `/v1/web/chess/games/${currentGame.id}/import-fen`) {
            return new Response(JSON.stringify({ code: "invalid_input", message: "Invalid FEN" }), { status: 400 })
          }
          return new Response(JSON.stringify({ code: "not_found", message: "not found" }), { status: 404 })
        },
        subscribeChessUpdates: (fn) => {
          subscribeCount++
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      }

      const container = dom.document.createElement("div")
      dom.document.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      await act(async () => {
        root.render(
          createElement(ChessApp, {
            sessionId: "sess-1",
            target: { kind: "builtin", app: "chess", ref: currentGame.id, title: currentGame.title },
            host,
          }),
        )
      })
      await waitFor("board loaded", () => container.querySelector('[data-slot="chess-board"]') !== null)
      const initialFetchCount = gameFetchCount
      expect(subscribeCount).toBe(1)

      // Run analysis on ply 2 -> Engine Lines drawer renders Nf3
      const analyzeBtn = Array.from(container.querySelectorAll("button")).find((b) =>
        (b.textContent ?? "").includes("Analyze"),
      ) as unknown as HTMLButtonElement
      await act(async () => {
        analyzeBtn.click()
      })
      await waitFor("analysis rendered", () =>
        (container.querySelector('[data-slot="chess-analysis-drawer"]')?.textContent ?? "").includes("Nf3"),
      )

      // Scrub to ply 1 -> stale ply 2 analysis hides, and no extra game fetch or WS resubscribe occurs
      const ply1Cell = container.querySelector('[data-slot="chess-move-cell"][data-ply="1"]') as unknown as HTMLButtonElement
      await act(async () => {
        ply1Cell.click()
      })
      expect(container.querySelector('[data-slot="chess-analysis-drawer"]')?.textContent ?? "").not.toContain("Nf3")
      expect(gameFetchCount).toBe(initialFetchCount)
      expect(subscribeCount).toBe(1)

      // Older revision broadcast must not roll back game state
      currentGame = makeGameDetail({ mode: "human_vs_human", revision: 3, title: "Stale Revision Title" })
      await act(async () => {
        for (const fn of listeners) {
          fn({ gameId: currentGame.id, sessionId: "sess-1", revision: 3, updatedAt: 4000, reason: "stale" })
        }
      })
      await waitFor("stale fetch completed", () => gameFetchCount > initialFetchCount)
      expect(container.textContent ?? "").not.toContain("Stale Revision Title")

      // Failed Import FEN preserves input text and keeps drawer open
      const importToggle = container.querySelector('[data-slot="chess-import-export-btn"]') as unknown as HTMLButtonElement
      await act(async () => {
        importToggle.click()
      })
      const textarea = container.querySelector("textarea") as unknown as HTMLTextAreaElement
      expect(textarea).not.toBeNull()
      await act(async () => {
        textarea.focus()
        const setter = Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")?.set
        setter?.call(textarea, "not-a-valid-fen")
        textarea.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event)
        textarea.dispatchEvent(new dom.KeyboardEvent("keyup", { bubbles: true }) as unknown as Event)
      })
      const importFenBtn = Array.from(container.querySelectorAll("button")).find(
        (b) => (b.textContent ?? "").trim() === "Import FEN",
      ) as unknown as HTMLButtonElement
      expect(importFenBtn.disabled).toBe(false)
      await act(async () => {
        importFenBtn.click()
      })
      await waitFor("import error shown", () => (container.textContent ?? "").includes("Invalid FEN"))
      const textareaAfter = container.querySelector("textarea") as unknown as HTMLTextAreaElement | null
      expect(textareaAfter).not.toBeNull()
      expect(textareaAfter?.value).toBe("not-a-valid-fen")

      await act(async () => {
        root.unmount()
      })
    })
  })

  test("completes initial load and applies Black orientation when a WS update supersedes the in-flight initial GET", async () => {
    await withHappyDom(async (dom) => {
      const blackGame = makeGameDetail({
        id: "chess_black_race",
        seats: { white: { kind: "engine", label: "Stockfish" }, black: { kind: "human", label: "You" } },
        revision: 2,
      })
      const updatedBlackGame = makeGameDetail({
        id: "chess_black_race",
        seats: { white: { kind: "engine", label: "Stockfish" }, black: { kind: "human", label: "You" } },
        revision: 3,
      })
      let getCall = 0
      let resolveFirstGet!: (res: Response) => void
      const listeners = new Set<(event: ChessUpdateEvent) => void>()

      const host: ChessHostAdapter = {
        fetchAuthed: async (path, init) => {
          if (path.startsWith("/v1/web/chess/assets/catalog.json")) {
            return new Response(
              JSON.stringify({ pieceCodes: [], boards: [], pieces: [], sounds: [] }),
              { status: 200 },
            )
          }
          if (path.startsWith("/v1/web/chess/games?")) {
            return new Response(JSON.stringify({ games: [{ ...updatedBlackGame }] }), { status: 200 })
          }
          if (path === `/v1/web/chess/games/${blackGame.id}` && (!init?.method || init.method === "GET")) {
            getCall++
            if (getCall === 1) {
              return await new Promise<Response>((resolve) => {
                resolveFirstGet = resolve
              })
            }
            return new Response(JSON.stringify({ game: updatedBlackGame }), { status: 200 })
          }
          return new Response(JSON.stringify({ code: "not_found", message: "not found" }), { status: 404 })
        },
        subscribeChessUpdates: (fn) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      }

      const container = dom.document.createElement("div")
      dom.document.body.appendChild(container)
      const root = createRoot(container as unknown as Element)

      await act(async () => {
        root.render(
          createElement(ChessApp, {
            sessionId: "sess-1",
            target: { kind: "builtin", app: "chess", ref: blackGame.id, title: blackGame.title, focus: { ply: 1 } },
            host,
          }),
        )
      })
      await waitFor("first GET started", () => getCall === 1)

      // Fire WS update BEFORE the initial GET resolves
      await act(async () => {
        for (const fn of listeners) {
          fn({ gameId: blackGame.id, sessionId: "sess-1", revision: 3, updatedAt: 3000, reason: "engine_move" })
        }
      })

      // Now let the superseded first GET finish as well
      resolveFirstGet(new Response(JSON.stringify({ game: blackGame }), { status: 200 }))

      await waitFor("board loaded despite WS race", () => container.querySelector('[data-slot="chess-board"]') !== null)
      expect(container.querySelector('[data-slot="chess-board"]')?.getAttribute("data-orientation")).toBe("black")
      expect(container.querySelector('[data-slot="chess-app"]')?.getAttribute("data-view-ply")).toBe("1")

      // Keyboard shortcuts are scoped to [data-slot="chess-app"] and respect event.defaultPrevented
      const chessRoot = container.querySelector('[data-slot="chess-app"]') as unknown as HTMLElement
      expect(chessRoot).not.toBeNull()

      // Window-level keydown outside chessRoot does not flip board or scrub plies
      await act(async () => {
        dom.window.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "f", bubbles: true, cancelable: true }))
      })
      expect(container.querySelector('[data-slot="chess-board"]')?.getAttribute("data-orientation")).toBe("black")

      // defaultPrevented keydown inside chessRoot does not flip board
      await act(async () => {
        const prevented = new dom.KeyboardEvent("keydown", { key: "f", bubbles: true, cancelable: true })
        prevented.preventDefault()
        chessRoot.dispatchEvent(prevented as unknown as Event)
      })
      expect(container.querySelector('[data-slot="chess-board"]')?.getAttribute("data-orientation")).toBe("black")

      // Non-prevented keydown inside chessRoot flips board and scrubs plies
      await act(async () => {
        chessRoot.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "f", bubbles: true, cancelable: true }) as unknown as Event)
        chessRoot.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }) as unknown as Event)
      })
      expect(container.querySelector('[data-slot="chess-board"]')?.getAttribute("data-orientation")).toBe("white")
      expect(container.querySelector('[data-slot="chess-app"]')?.getAttribute("data-view-ply")).toBe("2")

      await act(async () => {
        root.unmount()
      })
    })
  })
})
