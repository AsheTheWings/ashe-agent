import { describe, expect, test } from "bun:test"
import { act, createElement, useState } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
import type {
  PathCompletionResult,
  SemanticPageEntry,
  SessionObservation,
  StagePathResult,
} from "@ashe-agent/protocol"
import { ClientProvider } from "../src/app/client-context.tsx"
import { TooltipProvider } from "../src/components/ui/tooltip.tsx"
import { ChatView } from "../src/client/ChatView.tsx"
import { InputComposer } from "../src/client/InputComposer.tsx"
import { SessionView } from "../src/client/SessionView.tsx"
import { DraftStore, type Draft } from "../src/client/drafts.ts"
import { SessionClient } from "../src/session/client.ts"
import { emptyProjection, type SessionProjection } from "../src/session/projection.ts"

const makeClient = () => {
  const client = new SessionClient({
    serverUrl: "ws://server.test/v1/ws",
    openSocket: () => ({ send: () => {}, close: () => {} }),
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    signIn: {
      storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      origin: "http://test",
      fragment: () => "",
      clearFragment: () => {},
      navigate: () => {},
      randomBytes: () => new Uint8Array(),
    },
    withLock: async (_name, task) => await task(),
    now: () => 1,
    setTimer: () => 1,
    clearTimer: () => {},
  })
  client.store.setState({
    status: "connected",
    models: [
      {
        id: "m1",
        name: "Model One",
        contextLimit: 100_000,
        maxCheckpointWindowSize: 50_000,
        imageInput: true,
        pdfInput: true,
        temperatureCapable: false,
        temperature: null,
        reasoningEfforts: [],
        reasoningEffort: null,
      },
    ],
    defaultModel: "m1",
    titles: [
      {
        key: "untitled",
        title: "Untitled",
        description: null,
        preferredSettings: null,
        titleFile: { state: "absent" },
      },
    ],
    defaultTitle: "untitled",
  })
  return client
}

const makeObservation = (sessionId: string): SessionObservation => ({
  sessionId,
  revision: "rev-1",
  cursor: 1,
  selection: {
    title: "untitled",
    model: { id: "m1", temperature: null, reasoningEffort: null },
    maxCheckpointWindowSize: null,
  },
  activeSelection: {
    title: "untitled",
    model: { id: "m1", temperature: null, reasoningEffort: null },
    maxCheckpointWindowSize: null,
  },
  titleSettings: {},
  pending: [],
  execution: {
    activeTurnId: null,
    activity: "idle",
    canRetry: false,
    retryReason: null,
    canRewind: false,
    canFork: false,
    activeWorkflow: "none",
    restorePending: false,
  },
  userTurnIds: [],
  checkpointWindow: {
    position: 1,
    checkpointWindowSize: 10,
    maxCheckpointWindowSize: 50_000,
    reserve: 5_000,
    latestSnapshotId: null,
  },
  providerUsage: {
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    cachedTokens: null,
  },
  attention: [],
})

const withDom = async (url: string, body: (domWindow: Window) => Promise<void>) => {
  const globals = globalThis as Record<string, unknown>
  const priorKeys = [
    "window",
    "document",
    "Element",
    "HTMLElement",
    "HTMLTextAreaElement",
    "Node",
    "Event",
    "KeyboardEvent",
    "MouseEvent",
    "ClipboardEvent",
    "DataTransfer",
    "File",
    "Blob",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const
  const saved = new Map<string, { present: boolean; value: unknown }>()
  for (const key of priorKeys) saved.set(key, { present: key in globals, value: globals[key] })

  const domWindow = new Window({ url })
  globals.window = domWindow
  globals.document = domWindow.document
  globals.Element = domWindow.Element
  globals.HTMLElement = domWindow.HTMLElement
  globals.HTMLTextAreaElement = domWindow.HTMLTextAreaElement
  globals.Node = domWindow.Node
  globals.Event = domWindow.Event
  globals.KeyboardEvent = domWindow.KeyboardEvent
  globals.MouseEvent = domWindow.MouseEvent
  globals.ClipboardEvent = domWindow.ClipboardEvent
  globals.DataTransfer = domWindow.DataTransfer
  globals.requestAnimationFrame = (cb: FrameRequestCallback) => {
    cb(0)
    return 0
  }
  globals.cancelAnimationFrame = () => {}
  globals.IS_REACT_ACT_ENVIRONMENT = true
  try {
    await body(domWindow)
  } finally {
    for (const [key, entry] of saved) {
      if (entry.present) globals[key] = entry.value
      else delete globals[key]
    }
    await domWindow.happyDOM.close()
  }
}

const flush = async (ms = 20) => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

const setTextareaValue = (
  domWindow: Window,
  textarea: HTMLTextAreaElement,
  value: string,
  cursor = value.length,
) => {
  textarea.focus()
  const descriptor = Object.getOwnPropertyDescriptor(domWindow.HTMLTextAreaElement.prototype, "value")
  descriptor?.set?.call(textarea, value)
  textarea.selectionStart = cursor
  textarea.selectionEnd = cursor
  textarea.dispatchEvent(new domWindow.Event("input", { bubbles: true }) as unknown as Event)
  textarea.dispatchEvent(new domWindow.KeyboardEvent("keyup", { bubbles: true }) as unknown as Event)
}

describe("InputComposer @ path autocomplete and host-path paste", () => {
  test("@ autocomplete drills directories with Tab, accepts with Enter keeping @, never attaches, and closes on Esc", async () => {
    await withDom("https://example.test/sessions/s-at", async (domWindow) => {
      const client = makeClient()
      const queries: Array<string> = []
      const sentMessages: Array<string> = []

      client.completePaths = async (_sessionId, query): Promise<PathCompletionResult> => {
        queries.push(query)
        if (query === "") {
          return {
            query,
            truncated: false,
            items: [
              { path: "scratch/", name: "scratch", kind: "directory", indices: [] },
              { path: "notes.md", name: "notes.md", kind: "file", indices: [] },
            ],
          }
        }
        if (query === "scratch/") {
          return {
            query,
            truncated: false,
            items: [
              { path: "scratch/chart.png", name: "chart.png", kind: "file", indices: [8, 9] },
              { path: "scratch/report.pdf", name: "report.pdf", kind: "file", indices: [] },
            ],
          }
        }
        return { query, truncated: false, items: [] }
      }
      client.submit = async (_sessionId, payload) => {
        sentMessages.push(payload.text)
        return { inputId: "i1", submissionId: "sub-1", disposition: "admitted" } as never
      }

      const store = new DraftStore(domWindow.localStorage, domWindow.sessionStorage)
      const initialDraft = store.load("ws://server.test/v1/ws", "s-at").active!
      let latestDraft: Draft | null = initialDraft

      const Harness = () => {
        const [draft, setDraft] = useState<Draft | null>(initialDraft)
        latestDraft = draft
        return createElement(ClientProvider, {
          client,
          children: createElement(TooltipProvider, {
            children: createElement(InputComposer, {
              sessionId: "s-at",
              draftStore: store,
              authority: "ws://server.test/v1/ws",
              draft,
              onDraft: setDraft,
              projection: emptyProjection("s-at"),
              observation: makeObservation("s-at"),
              pending: [],
            }),
          }),
        })
      }

      const host = domWindow.document.createElement("div")
      domWindow.document.body.appendChild(host)
      const root = createRoot(host as unknown as Element)
      await act(async () => {
        root.render(createElement(Harness))
      })

      const liveTextarea = () => host.querySelector("textarea") as unknown as HTMLTextAreaElement
      expect(liveTextarea()).not.toBeNull()

      // Typing `@` opens the popup immediately and lists directory + file items.
      await act(async () => {
        setTextareaValue(domWindow, liveTextarea(), "@", 1)
      })
      await flush(30)

      expect(queries).toContain("")
      const popup = host.querySelector('[data-slot="path-autocomplete-popup"]')
      expect(popup).not.toBeNull()
      const options = popup!.querySelectorAll('[data-slot="path-autocomplete-item"]')
      expect(options).toHaveLength(2)
      expect(options[0]?.getAttribute("data-kind")).toBe("directory")

      // Tab on selected directory `scratch/` drills in (keeps popup open, no trailing space).
      await act(async () => {
        liveTextarea().dispatchEvent(
          new domWindow.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }) as unknown as Event,
        )
      })
      await flush(30)

      expect(latestDraft?.text).toBe("@scratch/")
      expect(queries).toContain("scratch/")
      expect(host.querySelector('[data-slot="path-autocomplete-popup"]')).not.toBeNull()

      // ArrowDown selects `scratch/report.pdf`, then ArrowUp returns to `scratch/chart.png`, then Enter accepts.
      await act(async () => {
        liveTextarea().dispatchEvent(
          new domWindow.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }) as unknown as Event,
        )
      })
      await act(async () => {
        liveTextarea().dispatchEvent(
          new domWindow.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }) as unknown as Event,
        )
      })
      await act(async () => {
        liveTextarea().dispatchEvent(
          new domWindow.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }) as unknown as Event,
        )
      })
      await flush(20)

      // Accepted path keeps leading `@`, stays text (no attachments), and does not submit the message.
      expect(latestDraft?.text).toBe("@scratch/chart.png ")
      expect(latestDraft?.attachments).toHaveLength(0)
      expect(sentMessages).toHaveLength(0)
      expect(host.querySelector('[data-slot="path-autocomplete-popup"]')).toBeNull()

      // Re-open with `@` and dismiss with Escape.
      await act(async () => {
        setTextareaValue(domWindow, liveTextarea(), "@scratch/chart.png @", 20)
      })
      await flush(30)
      expect(host.querySelector('[data-slot="path-autocomplete-popup"]')).not.toBeNull()

      await act(async () => {
        liveTextarea().dispatchEvent(
          new domWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event,
        )
      })
      await flush(20)
      expect(host.querySelector('[data-slot="path-autocomplete-popup"]')).toBeNull()

      await act(async () => {
        root.unmount()
      })
    })
  })

  test("pasting non-@ host paths stages previews and consumes text, while @-prefixed and non-attachable paths stay text", async () => {
    await withDom("https://example.test/sessions/s-paste", async (domWindow) => {
      const client = makeClient()
      const stagedPaths: Array<string> = []
      const pngBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], {
        type: "image/png",
      })

      client.stagePath = async (draftId, _sessionId, path): Promise<StagePathResult> => {
        stagedPaths.push(path)
        if (path === "/tmp/shot.png") {
          return {
            kind: "staged",
            upload: {
              uploadId: "up-1",
              draftId,
              filename: "shot.png",
              mediaType: "image/png",
              offset: pngBlob.size,
              size: pngBlob.size,
              digest: "abc123",
              createdAt: 1,
              expiresAt: Date.now() + 60_000,
              claimed: false,
              attachmentId: "att-1",
              contentId: "abc123",
            },
            attachment: {
              attachmentId: "att-1",
              contentId: "abc123",
              representationId: "abc123",
              name: "shot.png",
              mediaType: "image/png",
              digest: "abc123",
              sourcePath: "/tmp/shot.png",
            },
          }
        }
        if (path === "/tmp/huge.png") {
          return { kind: "rejected", message: "Image exceeds limit." }
        }
        return { kind: "not_attachable", reason: "unsupported_type" }
      }
      client.downloadUploadContent = async () => pngBlob

      const store = new DraftStore(domWindow.localStorage, domWindow.sessionStorage)
      const initialDraft = store.load("ws://server.test/v1/ws", "s-paste").active!
      let latestDraft: Draft | null = initialDraft

      const Harness = () => {
        const [draft, setDraft] = useState<Draft | null>(initialDraft)
        latestDraft = draft
        return createElement(ClientProvider, {
          client,
          children: createElement(TooltipProvider, {
            children: createElement(InputComposer, {
              sessionId: "s-paste",
              draftStore: store,
              authority: "ws://server.test/v1/ws",
              draft,
              onDraft: setDraft,
              projection: emptyProjection("s-paste"),
              observation: makeObservation("s-paste"),
              pending: [],
            }),
          }),
        })
      }

      const host = domWindow.document.createElement("div")
      domWindow.document.body.appendChild(host)
      const root = createRoot(host as unknown as Element)
      await act(async () => {
        root.render(createElement(Harness))
      })

      const liveTextarea = () => host.querySelector("textarea") as unknown as HTMLTextAreaElement
      const firePaste = (plainText: string) => {
        const event = new domWindow.Event("paste", { bubbles: true, cancelable: true }) as unknown as Event & {
          clipboardData: {
            readonly files: ReadonlyArray<File>
            readonly getData: (type: string) => string
          }
        }
        Object.defineProperty(event, "clipboardData", {
          value: {
            files: [],
            getData: (type: string) => (type === "text/plain" ? plainText : ""),
          },
        })
        liveTextarea().dispatchEvent(event)
        return event
      }

      // 1. Pasting `@/tmp/shot.png` is NOT intercepted (stays a text reference).
      let atEvent!: Event
      await act(async () => {
        atEvent = firePaste("@/tmp/shot.png")
      })
      expect(atEvent.defaultPrevented).toBe(false)
      expect(stagedPaths).toEqual([])

      // 2. Pasting `/tmp/shot.png` stages the image attachment and consumes the standalone path text.
      let imgEvent!: Event
      await act(async () => {
        imgEvent = firePaste("/tmp/shot.png")
      })
      await flush(30)
      expect(imgEvent.defaultPrevented).toBe(true)
      expect(stagedPaths).toEqual(["/tmp/shot.png"])
      expect(latestDraft?.text).toBe("")
      expect(latestDraft?.attachments).toHaveLength(1)
      expect(latestDraft?.attachments[0]?.attachment?.sourcePath).toBe("/tmp/shot.png")
      const tile = host.querySelector('[data-slot="attachment-tile"][data-kind="image"]')
      expect(tile).not.toBeNull()

      // 3. Pasting a non-attachable file (`/tmp/notes.ts`) falls back to inserting the path as text.
      await act(async () => {
        firePaste("/tmp/notes.ts")
      })
      await flush(30)
      expect(latestDraft?.text).toBe("/tmp/notes.ts")
      expect(latestDraft?.attachments).toHaveLength(1)

      // 4. Pasting a rejected oversized file preserves its text without adding an attachment.
      await act(async () => {
        setTextareaValue(domWindow, liveTextarea(), "", 0)
      })
      await act(async () => {
        firePaste("/tmp/huge.png")
      })
      await flush(30)
      expect(latestDraft?.text).toBe("/tmp/huge.png")
      expect(latestDraft?.attachments).toHaveLength(1)

      await act(async () => {
        root.unmount()
      })
    })
  })
})

describe("Agent inline Markdown local image rendering", () => {
  test("ChatView and SessionView render snapshotted local images inline and fall back cleanly for missing paths", async () => {
    await withDom("https://example.test/sessions/s-img", async (domWindow) => {
      const client = makeClient()
      client.store.setState({ activeSessionId: "s-img" })
      const pngBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], {
        type: "image/png",
      })
      client.seedMediaBlob("s-img", "content-chart", "entry-agent-1", pngBlob)

      const markdown = [
        "Inline chart: ![Revenue](scratch/chart.png)",
        "Missing file: ![Missing](scratch/missing.png)",
        "Remote image: ![Remote](https://example.com/remote.png)",
      ].join("\n\n")

      const projection: SessionProjection = {
        ...emptyProjection("s-img"),
        lastSeq: 2,
        items: [
          {
            kind: "agent",
            id: "r1:1",
            seq: 2,
            runId: "r1",
            status: "finished",
            error: null,
            parts: [
              {
                type: "text",
                id: "entry-agent-1",
                modelCallId: "m1",
                text: markdown,
                embeddedImages: [
                  {
                    source: "scratch/chart.png",
                    referenceId: "entry-agent-1",
                    content: {
                      contentId: "content-chart",
                      representationId: "content-chart",
                      mediaType: "image/png",
                    },
                    name: "chart.png",
                  },
                ],
              },
            ],
          },
        ],
      }

      const sessionEntries: ReadonlyArray<SemanticPageEntry> = [
        {
          entry: {
            id: "entry-agent-1",
            contentId: "content-entry-1",
            position: 1,
            kind: "agent-message",
            turnId: "t1",
            createdAt: 100,
            modelCallId: "m1",
            ownership: { kind: "local" },
            authorship: {
              sessionId: "s-img",
              title: "untitled",
              model: { id: "m1", temperature: null, reasoningEffort: null },
            },
            parts: [
              { kind: "text", text: markdown },
              {
                kind: "media",
                content: {
                  contentId: "content-chart",
                  representationId: "content-chart",
                  mediaType: "image/png",
                  digest: "content-chart",
                  transformation: "embedded-image",
                },
                name: "chart.png",
                source: "scratch/chart.png",
              },
            ],
          },
          body: null,
        },
      ]

      const host = domWindow.document.createElement("div")
      domWindow.document.body.appendChild(host)
      const root = createRoot(host as unknown as Element)

      // Verify ChatView rendering.
      await act(async () => {
        root.render(
          createElement(ClientProvider, {
            client,
            children: createElement(TooltipProvider, {
              children: createElement(ChatView, {
                projection,
                observation: makeObservation("s-img"),
                onRewind: () => {},
                onFork: () => {},
              }),
            }),
          }),
        )
      })
      await flush(30)

      expect(host.querySelector('img[alt="Revenue"]')).not.toBeNull()
      expect(host.querySelector('[data-slot="local-image-unavailable"]')?.textContent).toContain("scratch/missing.png")
      expect(host.textContent).toContain("External image:")

      // Verify SessionView renders the inline image inside markdown without duplicating it in a media strip.
      await act(async () => {
        root.render(
          createElement(ClientProvider, {
            client,
            children: createElement(TooltipProvider, {
              children: createElement(SessionView, {
                sessionId: "s-img",
                entries: sessionEntries,
              }),
            }),
          }),
        )
      })
      await flush(30)

      const imgs = host.querySelectorAll('img[alt="Revenue"]')
      expect(imgs).toHaveLength(1)
      expect(host.querySelector('[data-slot="local-image-unavailable"]')?.textContent).toContain("scratch/missing.png")

      await act(async () => {
        root.unmount()
      })
    })
  })
})
