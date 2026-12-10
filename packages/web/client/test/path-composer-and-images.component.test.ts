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
        builtin: true,
        providerId: null,
        toolsets: [],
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
    cacheMeasuredInputTokens: null,
    modelCalls: 0,
    rewindCount: 0,
  },
  attention: [],
  pendingActions: [],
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

const waitFor = async (predicate: () => boolean, timeoutMs = 2_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  }
  if (!predicate()) throw new Error(`condition not met within ${timeoutMs}ms`)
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
      await waitFor(
        () => host.querySelectorAll('[data-slot="path-autocomplete-item"]').length === 2,
      )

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
      await waitFor(
        () =>
          latestDraft?.text === "@scratch/" &&
          queries.includes("scratch/") &&
          host.querySelector('[data-slot="path-autocomplete-item"]')?.textContent?.includes("chart.png") === true,
      )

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
      await waitFor(
        () =>
          latestDraft?.text === "@scratch/chart.png " &&
          host.querySelector('[data-slot="path-autocomplete-popup"]') === null,
      )

      // Accepted path keeps leading `@`, stays text (no attachments), and does not submit the message.
      expect(latestDraft?.text).toBe("@scratch/chart.png ")
      expect(latestDraft?.attachments).toHaveLength(0)
      expect(sentMessages).toHaveLength(0)
      expect(host.querySelector('[data-slot="path-autocomplete-popup"]')).toBeNull()

      // Re-open with `@` and dismiss with Escape.
      await act(async () => {
        setTextareaValue(domWindow, liveTextarea(), "@scratch/chart.png @", 20)
      })
      await waitFor(() => host.querySelector('[data-slot="path-autocomplete-popup"]') !== null)
      expect(host.querySelector('[data-slot="path-autocomplete-popup"]')).not.toBeNull()

      await act(async () => {
        liveTextarea().dispatchEvent(
          new domWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event,
        )
      })
      await waitFor(() => host.querySelector('[data-slot="path-autocomplete-popup"]') === null)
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
      const uploadDownloads: Array<string> = []
      let retainedMediaCalls = 0
      let retainedContentCalls = 0
      const pngBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], {
        type: "image/png",
      })
      const pdfBlob = new Blob([new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n")], {
        type: "application/pdf",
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
        if (path === "/tmp/report.pdf") {
          return {
            kind: "staged",
            upload: {
              uploadId: "up-pdf-1",
              draftId,
              filename: "report.pdf",
              mediaType: "application/pdf",
              offset: pdfBlob.size,
              size: pdfBlob.size,
              digest: "pdf123",
              createdAt: 1,
              expiresAt: Date.now() + 60_000,
              claimed: false,
              attachmentId: "att-pdf-1",
              contentId: "pdf123",
            },
            attachment: {
              attachmentId: "att-pdf-1",
              contentId: "pdf123",
              representationId: "pdf123",
              name: "report.pdf",
              mediaType: "application/pdf",
              digest: "pdf123",
              sourcePath: "/tmp/report.pdf",
            },
          }
        }
        if (path === "/tmp/huge.png") {
          return { kind: "rejected", message: "Image exceeds limit." }
        }
        return { kind: "not_attachable", reason: "unsupported_type" }
      }
      client.downloadUploadContent = async (uploadId) => {
        uploadDownloads.push(uploadId)
        return uploadId === "up-pdf-1" ? pdfBlob : pngBlob
      }
      client.loadMediaUrl = async () => {
        retainedMediaCalls += 1
        throw new Error("unexpected loadMediaUrl for unclaimed staged upload")
      }
      client.downloadContent = async () => {
        retainedContentCalls += 1
        throw new Error("unexpected downloadContent for unclaimed staged upload")
      }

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

      // 2. Pasting `/tmp/shot.png` stages the image attachment and consumes the standalone path text
      // without issuing retained `/v1/content/...` requests.
      let imgEvent!: Event
      await act(async () => {
        imgEvent = firePaste("/tmp/shot.png")
      })
      await waitFor(
        () =>
          latestDraft?.attachments.length === 1 &&
          host.querySelector('[data-slot="attachment-tile"][data-kind="image"] img') !== null,
      )
      expect(imgEvent.defaultPrevented).toBe(true)
      expect(stagedPaths).toEqual(["/tmp/shot.png"])
      expect(uploadDownloads).toEqual(["up-1"])
      expect(retainedMediaCalls).toBe(0)
      expect(retainedContentCalls).toBe(0)
      expect(latestDraft?.text).toBe("")
      expect(latestDraft?.attachments).toHaveLength(1)
      expect(latestDraft?.attachments[0]?.attachment?.sourcePath).toBe("/tmp/shot.png")

      // 2b. Pasting `/tmp/report.pdf` stages the PDF and downloads preview bytes via upload endpoint only.
      await act(async () => {
        firePaste("/tmp/report.pdf")
      })
      await waitFor(
        () => latestDraft?.attachments.length === 2 && uploadDownloads.includes("up-pdf-1"),
      )
      expect(retainedMediaCalls).toBe(0)
      expect(retainedContentCalls).toBe(0)

      // 3. Pasting a non-attachable file (`/tmp/notes.ts`) falls back to inserting the path as text.
      await act(async () => {
        firePaste("/tmp/notes.ts")
      })
      await waitFor(() => latestDraft?.text === "/tmp/notes.ts")
      expect(latestDraft?.text).toBe("/tmp/notes.ts")
      expect(latestDraft?.attachments).toHaveLength(2)

      // 4. Pasting a rejected oversized file preserves its text without adding an attachment.
      await act(async () => {
        setTextareaValue(domWindow, liveTextarea(), "", 0)
      })
      await act(async () => {
        firePaste("/tmp/huge.png")
      })
      await waitFor(() => latestDraft?.text === "/tmp/huge.png")
      expect(latestDraft?.text).toBe("/tmp/huge.png")
      expect(latestDraft?.attachments).toHaveLength(2)

      await act(async () => {
        root.unmount()
      })
    })
  })

  test("remounting or restoring a draft with staged host-path attachments rehydrates previews without /v1/content requests and ignores stale downloads", async () => {
    await withDom("https://example.test/", async (domWindow) => {
      const client = makeClient()
      const pngBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], {
        type: "image/png",
      })
      const uploadDownloads: Array<string> = []
      let retainedMediaCalls = 0
      let resolveDelayed!: (blob: Blob) => void

      client.downloadUploadContent = async (uploadId) => {
        uploadDownloads.push(uploadId)
        if (uploadId === "up-stale") {
          return await new Promise<Blob>((resolve) => {
            resolveDelayed = resolve
          })
        }
        return pngBlob
      }
      client.loadMediaUrl = async () => {
        retainedMediaCalls += 1
        throw new Error("unexpected loadMediaUrl for unclaimed staged upload")
      }

      const persistedDraft: Draft = {
        version: 1,
        id: "draft-restored",
        authority: "ws://server.test/v1/ws",
        sessionId: "new",
        writerId: "w-1",
        text: "",
        mode: "steer",
        selection: {},
        attachments: [
          {
            uploadId: "att-restored",
            stagingUploadId: "up-restored",
            name: "restored.png",
            mediaType: "image/png",
            size: pngBlob.size,
            sha256: "digest-restored",
            state: "ready",
            attachment: {
              attachmentId: "att-restored",
              contentId: "digest-restored",
              representationId: "digest-restored",
              name: "restored.png",
              mediaType: "image/png",
              digest: "digest-restored",
              sourcePath: "/tmp/restored.png",
            },
          },
          {
            uploadId: "att-stale",
            stagingUploadId: "up-stale",
            name: "stale.png",
            mediaType: "image/png",
            size: pngBlob.size,
            sha256: "digest-stale",
            state: "ready",
            attachment: {
              attachmentId: "att-stale",
              contentId: "digest-stale",
              representationId: "digest-stale",
              name: "stale.png",
              mediaType: "image/png",
              digest: "digest-stale",
              sourcePath: "/tmp/stale.png",
            },
          },
        ],
        updatedAt: 1,
        source: null,
      }

      const Harness = () => {
        const [draft, setDraft] = useState<Draft | null>(persistedDraft)
        return createElement(ClientProvider, {
          client,
          children: createElement(TooltipProvider, {
            children: createElement(InputComposer, {
              sessionId: null,
              variant: "centered",
              draftStore: null,
              authority: null,
              draft,
              onDraft: setDraft,
              projection: undefined,
              observation: undefined,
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

      // Starter screen (`sessionId: null`) hydrates the staged upload via `/v1/uploads/:id/content`.
      await waitFor(
        () =>
          uploadDownloads.includes("up-restored") &&
          uploadDownloads.includes("up-stale") &&
          host.querySelectorAll('[data-slot="attachment-tile"][data-kind="image"] img').length === 1,
      )
      expect(retainedMediaCalls).toBe(0)

      // Remove `att-stale` before its download resolves, then resolve the delayed download and verify no URL leaks.
      const removeButtons = host.querySelectorAll('button[aria-label="Remove stale.png"]')
      expect(removeButtons).toHaveLength(1)
      const origCreateObjectURL = URL.createObjectURL
      let createdUrlsAfterRemoval = 0
      URL.createObjectURL = ((obj: Blob | MediaSource) => {
        createdUrlsAfterRemoval += 1
        return origCreateObjectURL(obj)
      }) as typeof URL.createObjectURL
      try {
        await act(async () => {
          ;(removeButtons[0] as unknown as HTMLButtonElement).click()
        })
        await waitFor(() => host.querySelectorAll('[data-slot="attachment-tile"]').length === 1)
        await act(async () => {
          resolveDelayed(pngBlob)
          await Promise.resolve()
        })
        expect(createdUrlsAfterRemoval).toBe(0)
      } finally {
        URL.createObjectURL = origCreateObjectURL
      }

      await act(async () => {
        root.unmount()
      })
    })
  })

  test("switching sessions on a single mounted InputComposer restores staged image previews on return without /v1/content requests", async () => {
    await withDom("https://example.test/sessions/s-1", async (domWindow) => {
      const client = makeClient()
      const pngBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], {
        type: "image/png",
      })
      const uploadDownloads: Array<string> = []
      let retainedMediaCalls = 0

      client.downloadUploadContent = async (uploadId) => {
        uploadDownloads.push(uploadId)
        return pngBlob
      }
      client.loadMediaUrl = async () => {
        retainedMediaCalls += 1
        throw new Error("unexpected loadMediaUrl for unclaimed staged upload")
      }

      const store = new DraftStore(domWindow.localStorage, domWindow.sessionStorage)
      const draft1: Draft = {
        ...store.load("ws://server.test/v1/ws", "s-1").active!,
        attachments: [
          {
            uploadId: "att-s1",
            stagingUploadId: "up-s1",
            name: "chart.png",
            mediaType: "image/png",
            size: pngBlob.size,
            sha256: "digest-s1",
            state: "ready",
            attachment: {
              attachmentId: "att-s1",
              contentId: "digest-s1",
              representationId: "digest-s1",
              name: "chart.png",
              mediaType: "image/png",
              digest: "digest-s1",
              sourcePath: "/tmp/chart.png",
            },
          },
        ],
      }
      const draft2 = store.load("ws://server.test/v1/ws", "s-2").active!

      let switchSession!: (next: "s-1" | "s-2") => void
      const Harness = () => {
        const [activeSession, setActiveSession] = useState<"s-1" | "s-2">("s-1")
        const [drafts, setDrafts] = useState<Record<"s-1" | "s-2", Draft | null>>({
          "s-1": draft1,
          "s-2": draft2,
        })
        switchSession = setActiveSession
        return createElement(ClientProvider, {
          client,
          children: createElement(TooltipProvider, {
            children: createElement(InputComposer, {
              sessionId: activeSession,
              draftStore: store,
              authority: "ws://server.test/v1/ws",
              draft: drafts[activeSession],
              onDraft: (next) => setDrafts((prev) => ({ ...prev, [activeSession]: next })),
              projection: emptyProjection(activeSession),
              observation: makeObservation(activeSession),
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

      // Initial hydrate on s-1 downloads via `/v1/uploads/up-s1/content` and renders the image preview.
      await waitFor(
        () => host.querySelector('[data-slot="attachment-tile"][data-kind="image"] img') !== null,
      )
      const firstSrc = host.querySelector('[data-slot="attachment-tile"][data-kind="image"] img')?.getAttribute("src")
      expect(uploadDownloads).toEqual(["up-s1"])
      expect(retainedMediaCalls).toBe(0)

      // Switch to s-2 (clears previews and revokes object URLs on the single mounted InputComposer).
      await act(async () => {
        switchSession("s-2")
      })
      await waitFor(() => host.querySelector('[data-slot="attachment-tile"]') === null)

      // Switch back to s-1: preview image must be restored with a fresh object URL and zero /v1/content calls.
      await act(async () => {
        switchSession("s-1")
      })
      await waitFor(
        () => host.querySelector('[data-slot="attachment-tile"][data-kind="image"] img') !== null,
      )
      const secondSrc = host.querySelector('[data-slot="attachment-tile"][data-kind="image"] img')?.getAttribute("src")
      expect(secondSrc).toBeTruthy()
      expect(secondSrc).not.toBe(firstSrc)
      expect(uploadDownloads).toEqual(["up-s1"])
      expect(retainedMediaCalls).toBe(0)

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
      await waitFor(() => host.querySelector('img[alt="Revenue"]') !== null)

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
      await waitFor(
        () =>
          host.querySelectorAll('img[alt="Revenue"]').length === 1 &&
          host.querySelector('[data-slot="local-image-unavailable"]')?.textContent?.includes("scratch/missing.png") === true,
      )

      const imgs = host.querySelectorAll('img[alt="Revenue"]')
      expect(imgs).toHaveLength(1)
      expect(host.querySelector('[data-slot="local-image-unavailable"]')?.textContent).toContain("scratch/missing.png")

      await act(async () => {
        root.unmount()
      })
    })
  })
})
