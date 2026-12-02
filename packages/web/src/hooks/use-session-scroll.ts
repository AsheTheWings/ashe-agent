import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react"

/** Distance from the bottom within which a scroll position is considered near-bottom when leaving a view. */
export const STICK_THRESHOLD_PX = 72

/** Distance from the bottom within which scrolling downward re-engages stick-to-bottom. */
export const STICK_REENGAGE_PX = 48

/** Distance from the bottom beyond which the floating "Scroll to latest" button is shown. */
export const SCROLL_BUTTON_THRESHOLD_PX = 220

export type ScrollMetrics = {
  readonly scrollTop: number
  readonly scrollHeight: number
  readonly clientHeight: number
}

export type SavedScrollState =
  | { readonly mode: "bottom" }
  | { readonly mode: "offset"; readonly scrollTop: number }

export const distanceFromBottom = (metrics: ScrollMetrics): number =>
  Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight)

export const maxScrollTopOf = (metrics: ScrollMetrics): number =>
  Math.max(0, metrics.scrollHeight - metrics.clientHeight)

export const isNearBottom = (metrics: ScrollMetrics, thresholdPx = STICK_THRESHOLD_PX): boolean =>
  distanceFromBottom(metrics) <= thresholdPx

/**
 * Deterministically picks the focused user anchor from Chat view geometry alone
 * so identical Chat scroll states always transition to the same Session anchor.
 */
export const selectFocusedChatAnchor = (input: {
  readonly metrics: ScrollMetrics
  readonly headerBottom: number
  readonly viewportBottom: number
  readonly anchors: ReadonlyArray<{ readonly anchor: string; readonly top: number; readonly bottom: number }>
}): string | null => {
  let chosen: string | null = null
  let straddling: string | null = null
  let lastAbove: string | null = null
  let lastVisible: string | null = null
  for (const item of input.anchors) {
    if (item.bottom <= input.headerBottom) {
      lastAbove = item.anchor
      continue
    }
    if (item.top >= input.viewportBottom - 24) break
    lastVisible = item.anchor
    if (item.top >= input.headerBottom && chosen === null) {
      chosen = item.anchor
    } else if (item.top < input.headerBottom) {
      straddling = item.anchor
    }
  }
  const latestOverall = input.anchors.at(-1)?.anchor ?? null
  return isNearBottom(input.metrics, STICK_THRESHOLD_PX)
    ? (lastVisible ?? lastAbove ?? latestOverall)
    : (chosen ?? straddling ?? lastAbove ?? latestOverall)
}

/**
 * Captures a session/view scroll state on navigation away.
 * Near-bottom positions record `{ mode: "bottom" }` so returning after new
 * content or live streaming lands at the newest bottom rather than a stale offset.
 */
export const captureScrollState = (metrics: ScrollMetrics, wasStuck: boolean): SavedScrollState => {
  if (wasStuck || isNearBottom(metrics, STICK_THRESHOLD_PX)) {
    return { mode: "bottom" }
  }
  return { mode: "offset", scrollTop: Math.max(0, Math.round(metrics.scrollTop)) }
}

/**
 * Resolves the next stickiness state from a user-initiated scroll sample.
 * Upward movement always disarms stick-to-bottom immediately; returning within
 * `STICK_REENGAGE_PX` re-arms it; pure `scrollHeight` growth without upward
 * movement preserves stickiness so `ResizeObserver` can follow the stream.
 */
export const evaluateUserScroll = (
  prev: { readonly stuck: boolean; readonly lastScrollTop: number },
  metrics: ScrollMetrics,
): { readonly stuck: boolean; readonly showScrollBottom: boolean } => {
  const dist = distanceFromBottom(metrics)
  const scrolledUp = metrics.scrollTop < prev.lastScrollTop - 1
  let stuck = prev.stuck
  if (scrolledUp) {
    stuck = false
  } else if (dist <= STICK_REENGAGE_PX) {
    stuck = true
  }
  const showScrollBottom = !stuck && dist > SCROLL_BUTTON_THRESHOLD_PX
  return { stuck, showScrollBottom }
}

/** Computes elastic bottom room needed to pin a target block below the workspace header. */
export const computePinElasticRoom = (input: {
  readonly targetTopInContent: number
  readonly headerHeight: number
  readonly topGap: number
  readonly spacerTopInContent: number
  readonly bottomChromeHeight: number
  readonly clientHeight: number
}): { readonly neededScrollTop: number; readonly elasticRoomPx: number } => {
  const effectiveTopInset = input.headerHeight + input.topGap
  const neededScrollTop = Math.max(0, input.targetTopInContent - effectiveTopInset)
  const naturalContentHeight = input.spacerTopInContent + input.bottomChromeHeight
  const elasticRoomPx =
    neededScrollTop <= 8
      ? 0
      : Math.max(0, Math.ceil(neededScrollTop + input.clientHeight - naturalContentHeight))
  return { neededScrollTop, elasticRoomPx }
}

export type PinTarget = {
  /** Exact CSS attribute selector for the element to pin near the top. */
  readonly selector: string
  /** Stable identifier for this pin request so scroll runs once per target. */
  readonly id: string
  /** Optional scroll memoryKey this pin belongs to (`${sessionId}:${view}`); ignored on other keys. */
  readonly memoryKey?: string
  /** Selector for the elastic bottom spacer (`[data-slot='chat-extra-space']` or `[data-slot='session-extra-space']`). */
  readonly spacerSelector: string
  /** Selector for the transcript container observed for streaming height growth. */
  readonly transcriptSelector: string
  /**
   * - `"pin-follow"` (default): smooth-scrolls target to header + `topGap`, keeps elastic room while
   *   streaming fills the viewport, and hands off to stick-to-bottom once filled.
   * - `"anchor"`: places target synchronously before paint at `topOffsetFromScroller` (or header + `topGap`),
   *   adding elastic room only when `allowElasticSpace` is not `false`, without ever jumping to bottom.
   */
  readonly mode?: "pin-follow" | "anchor"
  /** Whether anchor mode may add bottom elastic spacer to reach the target offset (defaults to true). */
  readonly allowElasticSpace?: boolean
  /** Gap below the workspace header when `topOffsetFromScroller` is omitted (defaults to 24px). */
  readonly topGap?: number
  /** Exact viewport offset from the top of the scroller (used to hold a message stationary across fork). */
  readonly topOffsetFromScroller?: number
}

export type UseSessionScrollOptions = {
  readonly scrollerRef: RefObject<HTMLDivElement | null>
  readonly contentRef: RefObject<HTMLDivElement | null>
  readonly composerDockRef: RefObject<HTMLDivElement | null>
  /** Stable key for scroll memory (e.g. `${sessionId}:${view}`), or null when no session is open. */
  readonly memoryKey: string | null
  /** False for Model context (which manages its own snapshot scroll). */
  readonly enabled: boolean
  /** True once the active view's initial content is ready to be positioned. */
  readonly contentReady: boolean
  /** Active pin-at-top target, if any. */
  readonly pinTarget: PinTarget | null
  /** Called when pin-at-top completes its elastic phase after content fills the viewport. */
  readonly onPinSettled: () => void
  /** True when a higher-priority cross-session navigation will control scroll position. */
  readonly externalNavigationPending?: boolean
  /** Dependency token that increments when content list changes (e.g. item count / revision). */
  readonly contentVersion: string | number
}

export type SessionScrollController = {
  readonly showScrollBottom: boolean
  readonly isStuckToBottom: () => boolean
  readonly scrollToBottom: (behavior?: ScrollBehavior) => void
  readonly saveCurrentPosition: (keyOverride?: string) => void
  readonly runProgrammaticScroll: (fn: (el: HTMLDivElement) => void) => void
  readonly settleExternalNavigation: () => void
  readonly markBottomDesired: (key: string) => void
  readonly clearMemoryForKey: (key: string) => void
}

const UPWARD_KEYS = new Set(["ArrowUp", "PageUp", "Home"])

const readMetrics = (el: HTMLElement): ScrollMetrics => ({
  scrollTop: el.scrollTop,
  scrollHeight: el.scrollHeight,
  clientHeight: el.clientHeight,
})

const measurePinRoom = (
  scrollerEl: HTMLElement,
  contentEl: HTMLElement | null,
  composerDockEl: HTMLElement | null,
  selector: string,
  spacerSelector: string,
  topGap: number,
  topOffsetFromScroller?: number,
): { readonly neededScrollTop: number; readonly elasticRoomPx: number; readonly spacerEl: HTMLElement } | null => {
  const targetEl = scrollerEl.querySelector<HTMLElement>(selector)
  const spacerEl = scrollerEl.querySelector<HTMLElement>(spacerSelector)
  if (targetEl === null || spacerEl === null) return null

  const scrollerRect = scrollerEl.getBoundingClientRect()
  const targetRect = targetEl.getBoundingClientRect()
  const spacerRect = spacerEl.getBoundingClientRect()
  const headerHeight =
    scrollerEl.parentElement?.querySelector<HTMLElement>("[data-slot='workspace-header']")?.getBoundingClientRect().height ?? 44
  const targetTopInContent = targetRect.top - scrollerRect.top + scrollerEl.scrollTop
  const spacerTopInContent = spacerRect.top - scrollerRect.top + scrollerEl.scrollTop
  const transcriptEl = spacerEl.parentElement
  const wrapperEl = contentEl ?? transcriptEl?.parentElement ?? null
  const transcriptBottomPad = transcriptEl !== null ? parseFloat(getComputedStyle(transcriptEl).paddingBottom) || 0 : 0
  const wrapperBottomPad = wrapperEl !== null ? parseFloat(getComputedStyle(wrapperEl).paddingBottom) || 0 : 0
  const composerHeight = composerDockEl?.getBoundingClientRect().height ?? 0
  const bottomChromeHeight = transcriptBottomPad + wrapperBottomPad + composerHeight

  const effectiveHeader = topOffsetFromScroller !== undefined ? 0 : headerHeight
  const effectiveTopGap = topOffsetFromScroller !== undefined ? topOffsetFromScroller : topGap

  const { neededScrollTop, elasticRoomPx } = computePinElasticRoom({
    targetTopInContent,
    headerHeight: effectiveHeader,
    topGap: effectiveTopGap,
    spacerTopInContent,
    bottomChromeHeight,
    clientHeight: scrollerEl.clientHeight,
  })
  return { neededScrollTop, elasticRoomPx, spacerEl }
}

/**
 * Unified scroll controller combining:
 * - Instant bottom-snap on first visit / URL load
 * - Per-session/view scroll memory (`bottom` vs `offset`) across navigation
 * - Robust stick-to-bottom resistant to manual user scroll-up (`wheel`, `touch`, `pointer`, keyboard)
 * - `ResizeObserver`-driven tracking for streaming text, markdown reflow, images, and hydrated bodies
 * - Ephemeral pin-at-top elastic room for newly sent messages, cleared on view/session switches and reloads
 */
export const useSessionScroll = ({
  scrollerRef,
  contentRef,
  composerDockRef,
  memoryKey,
  enabled,
  contentReady,
  pinTarget,
  onPinSettled,
  externalNavigationPending = false,
  contentVersion,
}: UseSessionScrollOptions): SessionScrollController => {
  const memoryRef = useRef<Map<string, SavedScrollState>>(new Map())
  const stuckRef = useRef<boolean>(true)
  const lastScrollTopRef = useRef<number>(0)
  const programmaticDepthRef = useRef<number>(0)
  const smoothScrollRef = useRef<"bottom" | "pin" | null>(null)
  const userInteractingRef = useRef<boolean>(false)
  const lastTouchYRef = useRef<number | null>(null)
  const restoredKeyRef = useRef<string | null>(null)
  const scrolledPinIdRef = useRef<string | null>(null)
  const pinNeededScrollTopRef = useRef<number>(0)
  const pinRecomputeRef = useRef<(() => void) | null>(null)
  const activePinTarget =
    pinTarget !== null && (pinTarget.memoryKey === undefined || pinTarget.memoryKey === memoryKey)
      ? pinTarget
      : null
  const pinTargetRef = useRef<PinTarget | null>(activePinTarget)
  pinTargetRef.current = activePinTarget
  const onPinSettledRef = useRef(onPinSettled)
  onPinSettledRef.current = onPinSettled
  const memoryKeyRef = useRef(memoryKey)
  memoryKeyRef.current = memoryKey
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const externalPendingRef = useRef(externalNavigationPending)
  externalPendingRef.current = externalNavigationPending

  const [showScrollBottom, setShowScrollBottom] = useState(false)

  const syncButton = useCallback((el: HTMLElement) => {
    const dist = distanceFromBottom(readMetrics(el))
    const next = !stuckRef.current && dist > SCROLL_BUTTON_THRESHOLD_PX
    setShowScrollBottom((current) => (current === next ? current : next))
  }, [])

  const runProgrammaticScroll = useCallback((fn: (el: HTMLDivElement) => void) => {
    const el = scrollerRef.current
    if (el === null) return
    programmaticDepthRef.current += 1
    try {
      fn(el)
      lastScrollTopRef.current = el.scrollTop
    } finally {
      queueMicrotask(() => {
        programmaticDepthRef.current = Math.max(0, programmaticDepthRef.current - 1)
      })
    }
  }, [scrollerRef])

  const snapToBottomNow = useCallback(() => {
    const el = scrollerRef.current
    if (el === null) return
    const target = maxScrollTopOf(readMetrics(el))
    if (Math.abs(el.scrollTop - target) <= 1) {
      lastScrollTopRef.current = el.scrollTop
      return
    }
    runProgrammaticScroll((node) => {
      node.scrollTop = node.scrollHeight
    })
  }, [runProgrammaticScroll, scrollerRef])

  const saveCurrentPosition = useCallback(
    (keyOverride?: string) => {
      const key = keyOverride ?? memoryKeyRef.current
      const el = scrollerRef.current
      if (key === null || el === null || !enabledRef.current) return
      // Don't overwrite a bottom intent with 0 before the view has finished its initial restoration.
      if (restoredKeyRef.current !== key) return
      const metrics = readMetrics(el)
      const saved = captureScrollState(metrics, stuckRef.current)
      memoryRef.current.set(key, saved)
    },
    [scrollerRef],
  )

  const markBottomDesired = useCallback((key: string) => {
    memoryRef.current.set(key, { mode: "bottom" })
  }, [])

  const clearMemoryForKey = useCallback((key: string) => {
    memoryRef.current.delete(key)
  }, [])

  const disarmStickiness = useCallback(
    (cancelSmooth: boolean) => {
      const el = scrollerRef.current
      const hadSmooth = smoothScrollRef.current !== null
      smoothScrollRef.current = null
      if (cancelSmooth && hadSmooth && el !== null) {
        // Assigning current scrollTop cancels an active browser smooth-scroll animation immediately.
        runProgrammaticScroll((node) => {
          node.scrollTop = node.scrollTop
        })
      }
      if (stuckRef.current) {
        stuckRef.current = false
      }
      if (el !== null) {
        lastScrollTopRef.current = el.scrollTop
        const key = memoryKeyRef.current
        if (key !== null && restoredKeyRef.current === key) {
          memoryRef.current.set(key, { mode: "offset", scrollTop: Math.max(0, Math.round(el.scrollTop)) })
        }
        syncButton(el)
      }
    },
    [runProgrammaticScroll, scrollerRef, syncButton],
  )

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = "smooth") => {
      const el = scrollerRef.current
      if (el === null) return
      stuckRef.current = true
      setShowScrollBottom(false)
      const key = memoryKeyRef.current
      if (key !== null) memoryRef.current.set(key, { mode: "bottom" })
      if (behavior === "smooth" && typeof el.scrollTo === "function") {
        smoothScrollRef.current = "bottom"
        runProgrammaticScroll((node) => {
          node.scrollTo({ top: node.scrollHeight, behavior: "smooth" })
        })
      } else {
        smoothScrollRef.current = null
        snapToBottomNow()
      }
    },
    [runProgrammaticScroll, scrollerRef, snapToBottomNow],
  )

  // Track physical user input gestures (wheel, touch, pointer, keyboard) so manual scroll-up
  // disarms auto-scroll immediately before the next animation frame can pull back down.
  useEffect(() => {
    const el = scrollerRef.current
    if (el === null || !enabled) return

    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) {
        disarmStickiness(true)
      }
    }

    const onTouchStart = (event: TouchEvent) => {
      userInteractingRef.current = true
      lastTouchYRef.current = event.touches[0]?.clientY ?? null
      if (smoothScrollRef.current !== null) {
        smoothScrollRef.current = null
      }
    }

    const onTouchMove = (event: TouchEvent) => {
      const currentY = event.touches[0]?.clientY
      if (currentY !== undefined && lastTouchYRef.current !== null) {
        // Moving finger downward scrolls content upward toward older messages.
        if (currentY > lastTouchYRef.current + 2) {
          disarmStickiness(true)
        }
      }
      if (currentY !== undefined) lastTouchYRef.current = currentY
    }

    const onTouchEnd = () => {
      userInteractingRef.current = false
      lastTouchYRef.current = null
      const metrics = readMetrics(el)
      if (!stuckRef.current && isNearBottom(metrics, STICK_REENGAGE_PX)) {
        stuckRef.current = true
        const key = memoryKeyRef.current
        if (key !== null) memoryRef.current.set(key, { mode: "bottom" })
      }
      syncButton(el)
    }

    const onPointerDown = (event: PointerEvent) => {
      // Detect scrollbar thumb interaction (click in the scrollbar gutter on the right edge).
      const rect = el.getBoundingClientRect()
      const scrollbarWidth = el.offsetWidth - el.clientWidth
      const nearScrollbar = scrollbarWidth > 0 && event.clientX >= rect.right - Math.max(scrollbarWidth, 16)
      if (nearScrollbar) {
        userInteractingRef.current = true
        if (smoothScrollRef.current !== null) {
          smoothScrollRef.current = null
        }
      }
    }

    const onPointerUp = () => {
      if (!userInteractingRef.current) return
      userInteractingRef.current = false
      const metrics = readMetrics(el)
      if (!stuckRef.current && isNearBottom(metrics, STICK_REENGAGE_PX)) {
        stuckRef.current = true
        const key = memoryKeyRef.current
        if (key !== null) memoryRef.current.set(key, { mode: "bottom" })
      }
      syncButton(el)
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (
        UPWARD_KEYS.has(event.key) ||
        (event.key === " " && event.shiftKey)
      ) {
        const target = event.target as HTMLElement | null
        if (target?.closest("input, textarea, [contenteditable='true']")) return
        disarmStickiness(true)
      }
    }

    const onScroll = () => {
      const metrics = readMetrics(el)
      if (programmaticDepthRef.current > 0) {
        lastScrollTopRef.current = metrics.scrollTop
        syncButton(el)
        return
      }
      const key = memoryKeyRef.current
      if (key === null || restoredKeyRef.current !== key) {
        lastScrollTopRef.current = metrics.scrollTop
        return
      }
      if (smoothScrollRef.current === "bottom") {
        if (metrics.scrollTop < lastScrollTopRef.current - 2) {
          disarmStickiness(true)
          return
        }
        lastScrollTopRef.current = metrics.scrollTop
        if (isNearBottom(metrics, STICK_REENGAGE_PX)) {
          smoothScrollRef.current = null
          stuckRef.current = true
        }
        syncButton(el)
        return
      }
      if (smoothScrollRef.current === "pin") {
        if (metrics.scrollTop < lastScrollTopRef.current - 2 && metrics.scrollTop < pinNeededScrollTopRef.current) {
          disarmStickiness(true)
          return
        }
        lastScrollTopRef.current = metrics.scrollTop
        if (Math.abs(metrics.scrollTop - pinNeededScrollTopRef.current) <= 2) {
          smoothScrollRef.current = null
        }
        syncButton(el)
        return
      }
      const next = evaluateUserScroll(
        { stuck: stuckRef.current, lastScrollTop: lastScrollTopRef.current },
        metrics,
      )
      lastScrollTopRef.current = metrics.scrollTop
      stuckRef.current = next.stuck
      setShowScrollBottom((current) => (current === next.showScrollBottom ? current : next.showScrollBottom))
      memoryRef.current.set(
        key,
        next.stuck ? { mode: "bottom" } : { mode: "offset", scrollTop: Math.max(0, Math.round(metrics.scrollTop)) },
      )
    }

    el.addEventListener("wheel", onWheel, { passive: true })
    el.addEventListener("touchstart", onTouchStart, { passive: true })
    el.addEventListener("touchmove", onTouchMove, { passive: true })
    el.addEventListener("touchend", onTouchEnd, { passive: true })
    el.addEventListener("touchcancel", onTouchEnd, { passive: true })
    el.addEventListener("pointerdown", onPointerDown, { passive: true })
    window.addEventListener("pointerup", onPointerUp, { passive: true })
    window.addEventListener("pointercancel", onPointerUp, { passive: true })
    window.addEventListener("blur", onPointerUp)
    el.addEventListener("keydown", onKeyDown)
    el.addEventListener("scroll", onScroll, { passive: true })
    return () => {
      el.removeEventListener("wheel", onWheel)
      el.removeEventListener("touchstart", onTouchStart)
      el.removeEventListener("touchmove", onTouchMove)
      el.removeEventListener("touchend", onTouchEnd)
      el.removeEventListener("touchcancel", onTouchEnd)
      el.removeEventListener("pointerdown", onPointerDown)
      window.removeEventListener("pointerup", onPointerUp)
      window.removeEventListener("pointercancel", onPointerUp)
      window.removeEventListener("blur", onPointerUp)
      el.removeEventListener("keydown", onKeyDown)
      el.removeEventListener("scroll", onScroll)
    }
  }, [disarmStickiness, enabled, scrollerRef, syncButton])

  // Reset restoration state whenever switching session or view.
  // Scroll memory is maintained live on user scroll/disarm and explicitly saved before navigation;
  // do not read DOM scroll metrics in cleanup because React has already swapped the scroller's children.
  useLayoutEffect(() => {
    restoredKeyRef.current = null
    scrolledPinIdRef.current = null
    smoothScrollRef.current = null
    pinNeededScrollTopRef.current = 0
    const el = scrollerRef.current
    if (el !== null && (pinTargetRef.current === null || pinTargetRef.current.mode !== "anchor")) {
      for (const slot of ["chat-extra-space", "session-extra-space"]) {
        const spacerEl = el.querySelector<HTMLElement>(`[data-slot='${slot}']`)
        if (spacerEl !== null) spacerEl.style.minHeight = "0px"
      }
    }
    if (memoryKey === null || !enabled) return
    const saved = memoryRef.current.get(memoryKey)
    stuckRef.current = saved === undefined || saved.mode === "bottom"
  }, [enabled, memoryKey, scrollerRef])

  // Restore scroll position (or snap to bottom on first visit / saved bottom mode) before first paint.
  useLayoutEffect(() => {
    if (memoryKey === null || !enabled || !contentReady) return
    if (externalPendingRef.current) return
    if (restoredKeyRef.current === memoryKey) return
    const el = scrollerRef.current
    if (el === null) return

    restoredKeyRef.current = memoryKey

    if (
      pinTargetRef.current?.mode === "anchor" &&
      el.querySelector(pinTargetRef.current.spacerSelector) !== null
    ) {
      // Anchor pinTarget positions scroll synchronously in its own layout effect without snapping to bottom.
      return
    }

    const saved = memoryRef.current.get(memoryKey)
    if (saved === undefined || saved.mode === "bottom") {
      stuckRef.current = true
      memoryRef.current.set(memoryKey, { mode: "bottom" })
      snapToBottomNow()
      setShowScrollBottom(false)
    } else {
      stuckRef.current = false
      runProgrammaticScroll((node) => {
        node.scrollTop = Math.min(saved.scrollTop, maxScrollTopOf(readMetrics(node)))
      })
      syncButton(el)
    }
  }, [
    contentReady,
    contentVersion,
    enabled,
    memoryKey,
    runProgrammaticScroll,
    scrollerRef,
    snapToBottomNow,
    syncButton,
  ])

  // Follow newly committed content updates immediately before paint when stuck to bottom.
  useLayoutEffect(() => {
    if (!enabled || !contentReady || externalPendingRef.current) return
    if (userInteractingRef.current || pinTargetRef.current !== null) return
    if (!stuckRef.current || smoothScrollRef.current === "bottom") return
    snapToBottomNow()
    setShowScrollBottom(false)
  }, [contentReady, contentVersion, enabled, snapToBottomNow])

  // Keep bottom pinned across streaming chunks, markdown reflows, lazy images, hydrated bodies,
  // and viewport/composer resizes whenever stick-to-bottom is active and no pin-at-top holds it.
  useEffect(() => {
    const scrollerEl = scrollerRef.current
    if (scrollerEl === null || !enabled) return

    let rafId: number | null = null
    const followIfStuck = () => {
      rafId = null
      if (!enabledRef.current || externalPendingRef.current) return
      if (userInteractingRef.current || pinTargetRef.current !== null) return
      if (!stuckRef.current) {
        syncButton(scrollerEl)
        return
      }
      if (smoothScrollRef.current === "bottom") return
      snapToBottomNow()
      setShowScrollBottom(false)
    }

    const scheduleFollow = () => {
      if (rafId !== null) return
      rafId = requestAnimationFrame(followIfStuck)
    }

    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(scheduleFollow)
    if (contentRef.current !== null) observer.observe(contentRef.current)
    observer.observe(scrollerEl)
    if (composerDockRef.current !== null) observer.observe(composerDockRef.current)
    return () => {
      observer.disconnect()
      if (rafId !== null) cancelAnimationFrame(rafId)
    }
  }, [composerDockRef, contentRef, enabled, memoryKey, scrollerRef, snapToBottomNow, syncButton])

  // Pin-at-top elastic room controller for Chat (user/peer bubbles) and Session (developer/user/peer blocks).
  // Runs in useLayoutEffect so spacer adjustments happen before paint when content above the spacer changes.
  // Shrinks elastic space only as the response grows beneath the pinned block, preserving the spacer
  // across manual scrolling and handing off to stick-to-bottom when filled if still following.
  useLayoutEffect(() => {
    const scrollerEl = scrollerRef.current
    if (scrollerEl === null) return
    if (activePinTarget === null || !enabled) {
      pinRecomputeRef.current = null
      pinNeededScrollTopRef.current = 0
      for (const slot of ["chat-extra-space", "session-extra-space"]) {
        const spacerEl = scrollerEl.querySelector<HTMLElement>(`[data-slot='${slot}']`)
        if (spacerEl !== null) spacerEl.style.minHeight = "0px"
      }
      const maxTop = maxScrollTopOf(readMetrics(scrollerEl))
      if (scrollerEl.scrollTop > maxTop) {
        runProgrammaticScroll((node) => {
          node.scrollTop = maxTop
        })
      }
      return
    }

    const isAnchorMode = activePinTarget.mode === "anchor"
    if (!isAnchorMode && scrolledPinIdRef.current !== activePinTarget.id) {
      stuckRef.current = true
      const key = memoryKeyRef.current
      if (key !== null) memoryRef.current.set(key, { mode: "bottom" })
    }

    const topGap = activePinTarget.topGap ?? 24
    let appliedRoom = -1
    let settled = false
    let rafId: number | null = null
    let pinTimeoutId: number | null = null

    const applyRoom = (spacerEl: HTMLElement, nextRoom: number) => {
      if (appliedRoom < 0 || Math.abs(nextRoom - appliedRoom) > 1 || (nextRoom === 0 && appliedRoom !== 0)) {
        appliedRoom = nextRoom
        spacerEl.style.minHeight = `${nextRoom}px`
      }
    }

    const recompute = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
        rafId = null
      }
      if (settled || pinTargetRef.current?.id !== activePinTarget.id) return
      const measured = measurePinRoom(
        scrollerEl,
        contentRef.current,
        composerDockRef.current,
        activePinTarget.selector,
        activePinTarget.spacerSelector,
        topGap,
        activePinTarget.topOffsetFromScroller,
      )
      if (measured === null) return

      const allowElasticSpace = activePinTarget.allowElasticSpace !== false
      const { neededScrollTop, elasticRoomPx, spacerEl } = measured
      const effectiveRoomPx = allowElasticSpace ? elasticRoomPx : 0
      pinNeededScrollTopRef.current = neededScrollTop

      applyRoom(spacerEl, effectiveRoomPx)

      if (scrolledPinIdRef.current !== activePinTarget.id) {
        scrolledPinIdRef.current = activePinTarget.id
        if (isAnchorMode) {
          smoothScrollRef.current = null
          void scrollerEl.offsetHeight
          const maxTop = maxScrollTopOf(readMetrics(scrollerEl))
          const targetScrollTop = allowElasticSpace ? neededScrollTop : Math.min(neededScrollTop, maxTop)
          runProgrammaticScroll((node) => {
            node.scrollTop = targetScrollTop
          })
          const metrics = readMetrics(scrollerEl)
          // Stay stuck to bottom only when an anchor with no elastic spacer reaches the natural bottom;
          // otherwise never auto-arm stick-to-bottom or a near-bottom anchor gets yanked under the header.
          const clampedToBottom = !allowElasticSpace && neededScrollTop >= maxTop - 2
          stuckRef.current = clampedToBottom
          const currentKey = memoryKeyRef.current
          if (currentKey !== null) {
            memoryRef.current.set(
              currentKey,
              clampedToBottom
                ? { mode: "bottom" }
                : { mode: "offset", scrollTop: Math.max(0, Math.round(metrics.scrollTop)) },
            )
          }
          if (effectiveRoomPx === 0) {
            settled = true
            onPinSettledRef.current()
          }
          syncButton(scrollerEl)
          return
        }
        if (neededScrollTop > 8) {
          if (Math.abs(scrollerEl.scrollTop - neededScrollTop) <= 2) {
            smoothScrollRef.current = null
          } else {
            void scrollerEl.offsetHeight
            smoothScrollRef.current = "pin"
            runProgrammaticScroll((node) => {
              node.scrollTo({ top: neededScrollTop, behavior: "smooth" })
            })
            if (pinTimeoutId !== null) window.clearTimeout(pinTimeoutId)
            pinTimeoutId = window.setTimeout(() => {
              pinTimeoutId = null
              if (smoothScrollRef.current === "pin") {
                smoothScrollRef.current = null
                scheduleRecompute()
              }
            }, 450)
          }
        }
      } else if (elasticRoomPx === 0 && !userInteractingRef.current && smoothScrollRef.current !== "pin") {
        // Streaming content has filled the viewport beneath the pinned block:
        // settle the pin and hand off to stick-to-bottom only if still following (never yank anchor mode).
        settled = true
        smoothScrollRef.current = null
        onPinSettledRef.current()
        if (!isAnchorMode && stuckRef.current) {
          const currentKey = memoryKeyRef.current
          if (currentKey !== null) memoryRef.current.set(currentKey, { mode: "bottom" })
          snapToBottomNow()
        } else {
          syncButton(scrollerEl)
        }
        return
      } else if (
        !isAnchorMode &&
        elasticRoomPx > 0 &&
        stuckRef.current &&
        !userInteractingRef.current &&
        smoothScrollRef.current === null &&
        neededScrollTop > 8 &&
        Math.abs(scrollerEl.scrollTop - neededScrollTop) > 1
      ) {
        // Restore pinned scrollTop before paint if shrinking content briefly clamped it.
        runProgrammaticScroll((node) => {
          node.scrollTop = neededScrollTop
        })
      }

      syncButton(scrollerEl)
    }

    const scheduleRecompute = () => {
      if (rafId !== null) return
      rafId = requestAnimationFrame(recompute)
    }

    pinRecomputeRef.current = recompute
    recompute()
    if (typeof ResizeObserver === "undefined") {
      return () => {
        if (pinRecomputeRef.current === recompute) pinRecomputeRef.current = null
        if (rafId !== null) cancelAnimationFrame(rafId)
        if (pinTimeoutId !== null) window.clearTimeout(pinTimeoutId)
      }
    }
    const observer = new ResizeObserver(scheduleRecompute)
    const transcriptEl = scrollerEl.querySelector<HTMLElement>(activePinTarget.transcriptSelector)
    if (transcriptEl !== null) observer.observe(transcriptEl)
    observer.observe(scrollerEl)
    if (composerDockRef.current !== null) observer.observe(composerDockRef.current)
    return () => {
      if (pinRecomputeRef.current === recompute) pinRecomputeRef.current = null
      observer.disconnect()
      if (rafId !== null) cancelAnimationFrame(rafId)
      if (pinTimeoutId !== null) window.clearTimeout(pinTimeoutId)
    }
  }, [activePinTarget, composerDockRef, contentRef, enabled, memoryKey, runProgrammaticScroll, scrollerRef, snapToBottomNow, syncButton])

  // Recompute pinned elastic space before paint whenever committed content changes (e.g. rewind drops a reply).
  useLayoutEffect(() => {
    if (!enabled || activePinTarget === null) return
    pinRecomputeRef.current?.()
  }, [activePinTarget, contentVersion, enabled])

  const settleExternalNavigation = useCallback(() => {
    const key = memoryKeyRef.current
    const el = scrollerRef.current
    if (key === null || el === null) return
    restoredKeyRef.current = key
    const metrics = readMetrics(el)
    lastScrollTopRef.current = metrics.scrollTop
    stuckRef.current = isNearBottom(metrics, STICK_REENGAGE_PX)
    memoryRef.current.set(
      key,
      stuckRef.current ? { mode: "bottom" } : { mode: "offset", scrollTop: Math.max(0, Math.round(metrics.scrollTop)) },
    )
    syncButton(el)
  }, [scrollerRef, syncButton])

  const isStuckToBottom = useCallback(() => stuckRef.current, [])

  return useMemo(
    () => ({
      showScrollBottom,
      isStuckToBottom,
      scrollToBottom,
      saveCurrentPosition,
      runProgrammaticScroll,
      settleExternalNavigation,
      markBottomDesired,
      clearMemoryForKey,
    }),
    [
      clearMemoryForKey,
      isStuckToBottom,
      markBottomDesired,
      runProgrammaticScroll,
      saveCurrentPosition,
      scrollToBottom,
      showScrollBottom,
    ],
  )
}

/**
 * Tail-windowed progressive list renderer for huge sessions.
 * Initially mounts only the newest `initialWindow` items (O(1) mount at the bottom),
 * automatically expands upward and requests older server pages as the user scrolls near the top,
 * and compensates `scrollTop` in `useLayoutEffect` so prepending older history never jumps.
 */
export const useTailWindow = <T>({
  sessionKey,
  items,
  getKey,
  initialWindow,
  step,
  scrollerRef,
  runProgrammaticScroll,
  hasOlderRemote = false,
  loadingOlderRemote = false,
  onLoadOlderRemote,
  ensureVisibleIndex = -1,
}: {
  readonly sessionKey: string
  readonly items: ReadonlyArray<T>
  readonly getKey: (item: T) => string
  readonly initialWindow: number
  readonly step: number
  readonly scrollerRef?: RefObject<HTMLDivElement | null> | undefined
  readonly runProgrammaticScroll?: ((fn: (el: HTMLDivElement) => void) => void) | undefined
  readonly hasOlderRemote?: boolean
  readonly loadingOlderRemote?: boolean
  readonly onLoadOlderRemote?: (() => void) | undefined
  readonly ensureVisibleIndex?: number
}) => {
  const [windowSize, setWindowSize] = useState(initialWindow)
  const topSentinelRef = useRef<HTMLDivElement | null>(null)
  const pendingPrependRef = useRef<{ readonly prevScrollHeight: number; readonly anchorKey: string } | null>(null)
  const prevFirstKeyRef = useRef<string | null>(null)
  const prevScrollHeightRef = useRef<number>(0)

  useEffect(() => {
    setWindowSize(initialWindow)
    pendingPrependRef.current = null
    prevFirstKeyRef.current = null
    prevScrollHeightRef.current = 0
  }, [initialWindow, sessionKey])

  const requiredSize =
    ensureVisibleIndex >= 0 && ensureVisibleIndex < items.length
      ? items.length - ensureVisibleIndex + 10
      : 0

  const effectiveWindow = Math.max(windowSize, requiredSize)
  const startIndex = Math.max(0, items.length - effectiveWindow)
  const visibleItems = startIndex === 0 ? items : items.slice(startIndex)
  const hiddenLocalCount = startIndex
  const hasMoreAbove = hiddenLocalCount > 0 || hasOlderRemote

  const firstVisibleKey = visibleItems[0] !== undefined ? getKey(visibleItems[0]) : null

  // Preserve visual scroll position whenever older items are prepended above the current reading spot.
  useLayoutEffect(() => {
    const el = scrollerRef?.current ?? null
    if (el === null) {
      prevFirstKeyRef.current = firstVisibleKey
      return
    }

    const pending = pendingPrependRef.current
    if (pending !== null && firstVisibleKey !== null && firstVisibleKey !== pending.anchorKey) {
      pendingPrependRef.current = null
      const delta = el.scrollHeight - pending.prevScrollHeight
      if (delta > 0) {
        if (runProgrammaticScroll !== undefined) {
          runProgrammaticScroll((node) => {
            node.scrollTop += delta
          })
        } else {
          el.scrollTop += delta
        }
      }
    } else if (
      prevFirstKeyRef.current !== null &&
      firstVisibleKey !== null &&
      firstVisibleKey !== prevFirstKeyRef.current &&
      prevScrollHeightRef.current > 0
    ) {
      // Also compensate if older server pages arrived without going through loadMore().
      const prevAnchorStillPresent = visibleItems.some((item) => getKey(item) === prevFirstKeyRef.current)
      if (prevAnchorStillPresent) {
        const delta = el.scrollHeight - prevScrollHeightRef.current
        if (delta > 0) {
          if (runProgrammaticScroll !== undefined) {
            runProgrammaticScroll((node) => {
              node.scrollTop += delta
            })
          } else {
            el.scrollTop += delta
          }
        }
      }
    }

    prevFirstKeyRef.current = firstVisibleKey
    prevScrollHeightRef.current = el.scrollHeight
  }, [firstVisibleKey, getKey, runProgrammaticScroll, scrollerRef, visibleItems])

  const loadMore = useCallback(() => {
    const el = scrollerRef?.current ?? null
    if (el !== null && firstVisibleKey !== null) {
      pendingPrependRef.current = { prevScrollHeight: el.scrollHeight, anchorKey: firstVisibleKey }
    }
    if (hiddenLocalCount > 0) {
      setWindowSize((current) => Math.max(current, effectiveWindow) + step)
      return
    }
    if (hasOlderRemote && !loadingOlderRemote && onLoadOlderRemote !== undefined) {
      setWindowSize((current) => Math.max(current, effectiveWindow) + step)
      onLoadOlderRemote()
    }
  }, [effectiveWindow, firstVisibleKey, hasOlderRemote, hiddenLocalCount, loadingOlderRemote, onLoadOlderRemote, scrollerRef, step])

  useEffect(() => {
    const sentinel = topSentinelRef.current
    const scroller = scrollerRef?.current ?? null
    if (!hasMoreAbove || sentinel === null || scroller === null || typeof IntersectionObserver === "undefined") {
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        // Only trigger when the user is actually near the top of the scroll container.
        if (scroller.scrollTop > 700) return
        loadMore()
      },
      { root: scroller, rootMargin: "500px 0px 0px 0px" },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [hasMoreAbove, loadMore, scrollerRef])

  return {
    visibleItems,
    hiddenLocalCount,
    hasMoreAbove,
    topSentinelRef,
    loadMore,
  }
}
