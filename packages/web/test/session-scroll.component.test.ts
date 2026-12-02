import { describe, expect, test } from "bun:test"
import { act, createElement, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
import {
  selectFocusedChatAnchor,
  useSessionScroll,
  type PinTarget,
  type SessionScrollController,
} from "../src/hooks/use-session-scroll.ts"

type MockLayout = {
  scrollerHeight: number
  headerHeight: number
  composerHeight: number
  targetTopInContent: number
  spacerTopInContent: number
  scrollTop: number
  scrollToCalls: Array<{ readonly top: number; readonly behavior: ScrollBehavior | undefined }>
}

const makeRect = (top: number, height: number): DOMRect =>
  ({
    top,
    bottom: top + height,
    left: 0,
    right: 800,
    width: 800,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect

const setupScrollHarness = async (options?: {
  readonly initialMemoryKey?: string
}) => {
  const globals = globalThis as Record<string, unknown>
  const priorKeys = [
    "window",
    "document",
    "HTMLElement",
    "Node",
    "WheelEvent",
    "Event",
    "ResizeObserver",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "getComputedStyle",
    "IS_REACT_ACT_ENVIRONMENT",
  ]
  const saved = new Map<string, { present: boolean; value: unknown }>()
  for (const key of priorKeys) {
    saved.set(key, { present: key in globals, value: globals[key] })
  }

  const dom = new Window({ url: "https://ashe.example" })
  const resizeCallbacks = new Set<() => void>()
  class FakeResizeObserver {
    readonly #callback: () => void
    constructor(callback: ResizeObserverCallback) {
      this.#callback = () => callback([], this as unknown as ResizeObserver)
    }
    observe() {
      resizeCallbacks.add(this.#callback)
    }
    unobserve() {}
    disconnect() {
      resizeCallbacks.delete(this.#callback)
    }
  }

  const rafQueue = new Map<number, FrameRequestCallback>()
  let nextRafId = 1

  globals.window = dom
  globals.document = dom.document
  globals.HTMLElement = dom.HTMLElement
  globals.Node = dom.Node
  globals.WheelEvent = dom.WheelEvent
  globals.Event = dom.Event
  globals.ResizeObserver = FakeResizeObserver
  globals.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = nextRafId++
    rafQueue.set(id, cb)
    return id
  }
  globals.cancelAnimationFrame = (id: number) => {
    rafQueue.delete(id)
  }
  globals.getComputedStyle = () => ({ paddingBottom: "0px" })
  globals.IS_REACT_ACT_ENVIRONMENT = true

  const container = dom.document.createElement("div")
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as Element)

  const layout: MockLayout = {
    scrollerHeight: 800,
    headerHeight: 44,
    composerHeight: 140,
    targetTopInContent: 225,
    spacerTopInContent: 342,
    scrollTop: 0,
    scrollToCalls: [],
  }

  let controller: SessionScrollController | null = null
  let setPinExternal: ((next: PinTarget | null) => void) | null = null
  let setMemoryKeyExternal: ((next: string) => void) | null = null
  let setContentVersionExternal: ((next: string) => void) | null = null
  let settledCount = 0
  let scrollerEl: HTMLDivElement | null = null
  let spacerEl: HTMLDivElement | null = null

  const Probe = () => {
    const scrollerRef = useRef<HTMLDivElement>(null)
    const contentRef = useRef<HTMLDivElement>(null)
    const composerDockRef = useRef<HTMLDivElement>(null)
    const [memoryKey, setMemoryKey] = useState<string>(options?.initialMemoryKey ?? "s1:chat")
    const [pinTarget, setPinTarget] = useState<PinTarget | null>(null)
    const [contentVersion, setContentVersion] = useState("v1")
    setPinExternal = setPinTarget
    setMemoryKeyExternal = setMemoryKey
    setContentVersionExternal = setContentVersion

    controller = useSessionScroll({
      scrollerRef,
      contentRef,
      composerDockRef,
      memoryKey,
      enabled: true,
      contentReady: true,
      pinTarget,
      onPinSettled: () => {
        settledCount += 1
        setPinTarget(null)
      },
      contentVersion,
    })

    return createElement(
      "div",
      null,
      createElement("div", { "data-slot": "workspace-header" }),
      createElement(
        "div",
        {
          ref: (node: HTMLDivElement | null) => {
            scrollerRef.current = node
            scrollerEl = node
          },
          "data-slot": "scroller",
        },
        createElement(
          "div",
          { ref: contentRef },
          createElement(
            "div",
            { "data-slot": "chat-transcript" },
            createElement("div", { "data-user-message-id": "m2" }),
            createElement("div", {
              ref: (node: HTMLDivElement | null) => {
                spacerEl = node
              },
              "data-slot": "chat-extra-space",
            }),
          ),
        ),
        createElement("div", { ref: composerDockRef }),
      ),
    )
  }

  await act(async () => {
    root.render(createElement(Probe))
  })

  if (scrollerEl === null || spacerEl === null) {
    throw new Error("scroll harness did not mount scroller and spacer elements")
  }

  const scroller = scrollerEl as HTMLDivElement
  const spacer = spacerEl as HTMLDivElement
  const header = container.querySelector("[data-slot='workspace-header']") as unknown as HTMLElement
  const target = container.querySelector("[data-user-message-id='m2']") as unknown as HTMLElement
  const composer = scroller.lastElementChild as HTMLElement

  const currentSpacerHeight = () => Number.parseFloat(spacer.style.minHeight) || 0

  Object.defineProperties(scroller, {
    clientHeight: { configurable: true, get: () => layout.scrollerHeight },
    scrollHeight: {
      configurable: true,
      get: () =>
        Math.max(
          layout.scrollerHeight,
          layout.spacerTopInContent + currentSpacerHeight() + layout.composerHeight,
        ),
    },
    scrollTop: {
      configurable: true,
      get: () => layout.scrollTop,
      set: (value: number) => {
        const max = Math.max(0, scroller.scrollHeight - layout.scrollerHeight)
        layout.scrollTop = Math.max(0, Math.min(max, value))
      },
    },
  })

  scroller.scrollTo = ((optionsOrX?: ScrollToOptions | number, y?: number) => {
    const top = typeof optionsOrX === "number" ? (y ?? 0) : (optionsOrX?.top ?? 0)
    const behavior = typeof optionsOrX === "number" ? undefined : optionsOrX?.behavior
    layout.scrollToCalls.push({ top, behavior })
    scroller.scrollTop = top
  }) as HTMLDivElement["scrollTo"]

  scroller.getBoundingClientRect = () => makeRect(0, layout.scrollerHeight)
  header.getBoundingClientRect = () => makeRect(0, layout.headerHeight)
  composer.getBoundingClientRect = () => makeRect(layout.scrollerHeight - layout.composerHeight, layout.composerHeight)
  target.getBoundingClientRect = () => makeRect(layout.targetTopInContent - layout.scrollTop, 40)
  spacer.getBoundingClientRect = () => makeRect(layout.spacerTopInContent - layout.scrollTop, currentSpacerHeight())

  const flushRaf = async () => {
    const entries = [...rafQueue.entries()]
    rafQueue.clear()
    await act(async () => {
      for (const [, cb] of entries) cb(0)
    })
  }

  const triggerResize = async () => {
    await act(async () => {
      for (const cb of [...resizeCallbacks]) cb()
    })
    await flushRaf()
  }

  const cleanup = async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    dom.happyDOM.close()
    for (const [key, entry] of saved) {
      if (entry.present) {
        globals[key] = entry.value
      } else {
        delete globals[key]
      }
    }
  }

  return {
    dom,
    layout,
    scroller,
    spacer,
    getController: () => controller!,
    getSettledCount: () => settledCount,
    setPin: async (next: PinTarget | null) => {
      await act(async () => {
        setPinExternal?.(next)
      })
    },
    setMemoryKey: async (next: string) => {
      await act(async () => {
        setMemoryKeyExternal?.(next)
      })
    },
    setContentVersion: async (next: string) => {
      await act(async () => {
        setContentVersionExternal?.(next)
      })
    },
    target,
    dispatchWheel: (deltaY: number) => {
      scroller.dispatchEvent(new dom.WheelEvent("wheel", { deltaY }) as unknown as Event)
    },
    dispatchScroll: () => {
      scroller.dispatchEvent(new dom.Event("scroll") as unknown as Event)
    },
    triggerResize,
    cleanup,
  }
}

const PIN_TARGET: PinTarget = {
  id: "chat:m2:1",
  selector: '[data-user-message-id="m2"]',
  spacerSelector: "[data-slot='chat-extra-space']",
  transcriptSelector: "[data-slot='chat-transcript']",
}

describe("useSessionScroll pin elastic space", () => {
  test("keeps elastic bottom space intact across manual upward scroll and scrollToBottom", async () => {
    const harness = await setupScrollHarness()
    try {
      await harness.setPin(PIN_TARGET)
      // neededScrollTop = 225 - (44 + 24) = 157; naturalContentHeight = 342 + 140 = 482
      // elasticRoomPx = 157 + 800 - 482 = 475
      expect(harness.spacer.style.minHeight).toBe("475px")
      expect(harness.layout.scrollTop).toBe(157)
      expect(harness.getController().isStuckToBottom()).toBe(true)

      // Minimal upward scroll disarms stickiness without removing the elastic space.
      await act(async () => {
        harness.dispatchWheel(-30)
        harness.scroller.scrollTop = 127
        harness.dispatchScroll()
      })

      expect(harness.getSettledCount()).toBe(0)
      expect(harness.spacer.style.minHeight).toBe("475px")
      expect(harness.layout.scrollTop).toBe(127)
      expect(harness.getController().isStuckToBottom()).toBe(false)

      // Scrolling all the way to the top keeps the space intact as well.
      await act(async () => {
        harness.scroller.scrollTop = 0
        harness.dispatchScroll()
      })

      expect(harness.getSettledCount()).toBe(0)
      expect(harness.spacer.style.minHeight).toBe("475px")
      expect(harness.layout.scrollTop).toBe(0)

      // Clicking "Scroll to latest" returns to the pinned position with the space intact.
      await act(async () => {
        harness.getController().scrollToBottom("smooth")
      })

      expect(harness.getSettledCount()).toBe(0)
      expect(harness.spacer.style.minHeight).toBe("475px")
      expect(harness.layout.scrollTop).toBe(157)
      expect(harness.getController().isStuckToBottom()).toBe(true)
    } finally {
      await harness.cleanup()
    }
  })

  test("settles filled elastic space without yanking the viewport when scrolled up, and snaps when following", async () => {
    const harness = await setupScrollHarness()
    try {
      await harness.setPin(PIN_TARGET)
      expect(harness.spacer.style.minHeight).toBe("475px")

      // User scrolls up to read earlier history before the reply fills the viewport.
      await act(async () => {
        harness.dispatchWheel(-40)
        harness.scroller.scrollTop = 0
        harness.dispatchScroll()
      })
      expect(harness.getController().isStuckToBottom()).toBe(false)

      // Reply grows until elastic room naturally reaches 0.
      harness.layout.spacerTopInContent = 900
      await harness.triggerResize()

      expect(harness.getSettledCount()).toBe(1)
      expect(harness.spacer.style.minHeight).toBe("0px")
      expect(harness.layout.scrollTop).toBe(0)
      expect(harness.getController().isStuckToBottom()).toBe(false)

      // A new pinned turn that stays followed hands off to stick-to-bottom once filled.
      harness.layout.targetTopInContent = 1200
      harness.layout.spacerTopInContent = 1280
      await harness.setPin({ ...PIN_TARGET, id: "chat:m3:1" })
      expect(harness.getController().isStuckToBottom()).toBe(true)

      // Simulate pin smooth scroll arrival before the reply fills the viewport.
      await act(async () => {
        harness.dispatchScroll()
      })

      harness.layout.spacerTopInContent = 2000
      await harness.triggerResize()

      expect(harness.getSettledCount()).toBe(2)
      expect(harness.spacer.style.minHeight).toBe("0px")
      expect(harness.getController().isStuckToBottom()).toBe(true)
      expect(harness.layout.scrollTop).toBe(2000 + 140 - 800)
    } finally {
      await harness.cleanup()
    }
  })

  test("expands elastic space and preserves pinned scrollTop synchronously on rewind reply removal and pin handoff", async () => {
    const harness = await setupScrollHarness()
    try {
      await harness.setPin(PIN_TARGET)
      expect(harness.spacer.style.minHeight).toBe("475px")
      expect(harness.layout.scrollTop).toBe(157)

      // Simulate smooth pin completion.
      await act(async () => {
        harness.dispatchScroll()
      })
      const scrollCallsBeforeRewind = harness.layout.scrollToCalls.length

      // Simulate SESSION_REWOUND removing the 68px agent reply while keeping User 2 mounted:
      // spacerTop moves up by 68px and the browser briefly clamps scrollTop down before layout effect runs.
      harness.layout.spacerTopInContent = 274
      harness.layout.scrollTop = 89
      await harness.setContentVersion("v2-rewound")

      // Without waiting for ResizeObserver, layout effect expands the spacer and restores scrollTop = 157.
      expect(harness.spacer.style.minHeight).toBe("543px")
      expect(harness.layout.scrollTop).toBe(157)
      expect(harness.layout.scrollToCalls.length).toBe(scrollCallsBeforeRewind)

      // Simulate INPUT_RECEIVED handing off the bubble's data-user-message-id from placeholder to rerun id.
      harness.target.setAttribute("data-user-message-id", "m2-rerun")
      await harness.setPin({
        ...PIN_TARGET,
        id: "chat:m2-rerun:1",
        selector: '[data-user-message-id="m2-rerun"]',
      })

      // Already aligned at 157px: keeps spacer and scrollTop steady without a redundant smooth scroll.
      expect(harness.spacer.style.minHeight).toBe("543px")
      expect(harness.layout.scrollTop).toBe(157)
      expect(harness.layout.scrollToCalls.length).toBe(scrollCallsBeforeRewind)
    } finally {
      await harness.cleanup()
    }
  })

  test("anchor mode holds exact viewport offset on fork and pins at top on view transition without yanking to bottom", async () => {
    const harness = await setupScrollHarness()
    try {
      // Fork anchor: target at y=225 in content, previously displayed at 120px from scroller top -> neededScrollTop=105.
      // naturalContentHeight = 342 + 140 = 482; elasticRoomPx = 105 + 800 - 482 = 423.
      await harness.setPin({
        ...PIN_TARGET,
        id: "fork:s2:m2",
        mode: "anchor",
        topOffsetFromScroller: 120,
      })

      expect(harness.layout.scrollTop).toBe(105)
      expect(harness.spacer.style.minHeight).toBe("423px")
      expect(harness.layout.scrollToCalls).toHaveLength(0)

      // View transition anchor when content below already fills the viewport:
      // target at y=225, header=44, topGap=12 -> neededScrollTop=169; spacerTop=1600 -> elasticRoomPx=0.
      harness.layout.spacerTopInContent = 1600
      await harness.setPin({
        ...PIN_TARGET,
        id: "transition:s1:m2",
        mode: "anchor",
        topGap: 12,
      })

      // Positioned synchronously at 169 without snapping to bottom (1600 + 140 - 800 = 940).
      expect(harness.layout.scrollTop).toBe(169)
      expect(harness.spacer.style.minHeight).toBe("0px")
      expect(harness.getSettledCount()).toBe(1)
      expect(harness.getController().isStuckToBottom()).toBe(false)

      // Even when the anchor sits within STICK_REENGAGE_PX (e.g. 33px) of maxScrollTop,
      // settling anchor mode must keep stuck=false so ResizeObserver does not yank it under the header.
      harness.layout.targetTopInContent = 1200
      harness.layout.spacerTopInContent = 1837
      await harness.setPin({
        ...PIN_TARGET,
        id: "transition:s1:m1-near-bottom",
        mode: "anchor",
        topGap: 12,
      })
      // neededScrollTop = 1200 - (44 + 12) = 1144; maxScrollTop = 1837 + 140 - 800 = 1177 (dist = 33px).
      expect(harness.layout.scrollTop).toBe(1144)
      expect(harness.getController().isStuckToBottom()).toBe(false)
      await harness.triggerResize()
      expect(harness.layout.scrollTop).toBe(1144)
    } finally {
      await harness.cleanup()
    }
  })

  test("pin bottom space is cleared on initial load, view switch, session switch, and no-spacer view anchor", async () => {
    const harness = await setupScrollHarness({ initialMemoryKey: "s1:chat" })
    try {
      // Initial load has no artificial bottom spacer.
      expect(harness.spacer.style.minHeight).toBe("0px")
      expect(harness.layout.scrollTop).toBe(0)

      // Sending a message pins it with temporary elastic bottom space scoped to s1:chat.
      await harness.setPin({ ...PIN_TARGET, memoryKey: "s1:chat" })
      expect(harness.spacer.style.minHeight).toBe("475px")

      // Switching sessions ignores s1:chat's stale pinTarget immediately and drops the spacer to 0px.
      await harness.setMemoryKey("s2:chat")
      expect(harness.spacer.style.minHeight).toBe("0px")
      expect(harness.layout.scrollTop).toBe(0)
      await harness.setPin(null)

      // Chat -> Session anchor with allowElasticSpace: false adds 0px bottom space on a short trailing turn
      // and clamps cleanly to natural bottom while staying stuck to bottom.
      harness.layout.targetTopInContent = 1200
      harness.layout.spacerTopInContent = 1400
      await harness.setPin({
        ...PIN_TARGET,
        id: "transition:s2:trailing",
        mode: "anchor",
        allowElasticSpace: false,
        topGap: 12,
      })
      // neededScrollTop = 1200 - (44 + 12) = 1144; maxScrollTop = 1400 + 140 - 800 = 740.
      expect(harness.spacer.style.minHeight).toBe("0px")
      expect(harness.layout.scrollTop).toBe(740)
      expect(harness.getController().isStuckToBottom()).toBe(true)
      expect(harness.getSettledCount()).toBe(1)

      // Chat -> Session anchor with allowElasticSpace: false on an earlier turn positions directly at
      // neededScrollTop with 0px spacer and keeps stuck=false so ResizeObserver does not yank it down.
      harness.layout.targetTopInContent = 225
      harness.layout.spacerTopInContent = 1600
      await harness.setPin({
        ...PIN_TARGET,
        id: "transition:s2:earlier",
        mode: "anchor",
        allowElasticSpace: false,
        topGap: 12,
      })
      // neededScrollTop = 225 - (44 + 12) = 169; maxScrollTop = 1600 + 140 - 800 = 940.
      expect(harness.spacer.style.minHeight).toBe("0px")
      expect(harness.layout.scrollTop).toBe(169)
      expect(harness.getController().isStuckToBottom()).toBe(false)
      expect(harness.getSettledCount()).toBe(2)
    } finally {
      await harness.cleanup()
    }
  })

  test("selectFocusedChatAnchor deterministically picks the same anchor from visible Chat geometry", () => {
    const anchors = [
      { anchor: "t1", top: 68, bottom: 110 },
      { anchor: "t2", top: 240, bottom: 280 },
      { anchor: "t3", top: 360, bottom: 420 },
    ]
    // Short/bottom-positioned Chat view always focuses the latest visible user message (t3).
    const nearBottom = selectFocusedChatAnchor({
      metrics: { scrollTop: 0, scrollHeight: 800, clientHeight: 800 },
      headerBottom: 44,
      viewportBottom: 800,
      anchors,
    })
    expect(nearBottom).toBe("t3")

    // Scrolled-up Chat view (> STICK_THRESHOLD_PX from bottom) always focuses the topmost visible user message (t1).
    const scrolledUp = selectFocusedChatAnchor({
      metrics: { scrollTop: 100, scrollHeight: 1600, clientHeight: 800 },
      headerBottom: 44,
      viewportBottom: 800,
      anchors,
    })
    expect(scrolledUp).toBe("t1")
  })
})
