import { useEffect, useMemo, useRef, useState } from "react"
import { AlertTriangleIcon, Loader2Icon, RotateCwIcon } from "lucide-react"
import type { ArtifactCommandDeclaration } from "@ashe-agent/protocol"
import { toast } from "sonner"
import { useClient, useClientState } from "@/app/client-context.tsx"
import { Button } from "@/components/ui/button.tsx"
import { loadCuratedRuntimeModules } from "./runtime-loader.ts"
import {
  ArtifactBridgeController,
  buildArtifactSandboxUrl,
  bytesToBase64,
  randomSandboxToken,
} from "./sandbox.ts"

const SYNCED_CSS_TOKENS: ReadonlyArray<string> = [
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--destructive",
  "--destructive-foreground",
  "--border",
  "--input",
  "--ring",
  "--radius",
  "--font-sans",
  "--font-mono",
]

const readActiveThemeSnapshot = (): {
  readonly theme: "light" | "dark"
  readonly cssVars: Readonly<Record<string, string>>
} => {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return { theme: "light", cssVars: {} }
  }
  const root = document.documentElement
  const theme: "light" | "dark" =
    root.classList.contains("dark") || root.getAttribute("data-theme") === "dark" ? "dark" : "light"
  const computed = window.getComputedStyle(root)
  const cssVars: Record<string, string> = {}
  for (const name of SYNCED_CSS_TOKENS) {
    const value = computed.getPropertyValue(name).trim()
    if (value !== "") cssVars[name] = value
  }
  return { theme, cssVars }
}

export type ArtifactAppDescriptor = {
  readonly id: string
  readonly source: "custom" | "builtin"
  readonly builtinType: string | null
  readonly title: string
  readonly description: string
  readonly currentRevision: number
  readonly stateVersion: number
  readonly commands: ReadonlyArray<ArtifactCommandDeclaration>
  readonly networkAllowlist: ReadonlyArray<string>
}

/**
 * Mounts a custom React/TSX app artifact inside a breakout-proof opaque-origin
 * sandboxed iframe, synchronizing theme tokens, durable state, live metadata updates,
 * rate-limited wake-up events, and dynamic `artifact.interact` capability advertisement.
 */
export const ArtifactAppViewer = ({
  sessionId,
  artifact,
  reloadSeq = 0,
  onRequestReload,
}: {
  readonly sessionId: string
  readonly artifact: ArtifactAppDescriptor
  readonly reloadSeq?: number | undefined
  readonly onRequestReload?: (() => void) | undefined
}) => {
  const client = useClient()
  const runtimeState = useClientState((state) => state.artifactStatesById[artifact.id])

  // Remount ONLY when id, revision, networkAllowlist, or explicit reloadSeq changes.
  const allowlistKey = JSON.stringify(artifact.networkAllowlist)
  const mountKey = `${artifact.id}:${artifact.currentRevision}:${allowlistKey}:${reloadSeq}`

  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const bridgeRef = useRef<ArtifactBridgeController | null>(null)
  const unregisterHostRef = useRef<(() => void) | null>(null)
  const latestStateRef = useRef<{
    readonly artifactId: string
    readonly state: unknown
    readonly stateVersion: number
  }>({
    artifactId: artifact.id,
    state: runtimeState?.state ?? {},
    stateVersion: runtimeState?.stateVersion ?? artifact.stateVersion,
  })
  const latestMetaRef = useRef({
    title: artifact.title,
    description: artifact.description,
    commands: artifact.commands,
  })

  const [mountState, setMountState] = useState<{
    readonly key: string
    readonly loading: boolean
    readonly sandboxUrl: string | null
    readonly bundleBase64: string | null
    readonly channelId: string | null
    readonly error: string | null
  }>({
    key: mountKey,
    loading: true,
    sandboxUrl: null,
    bundleBase64: null,
    channelId: null,
    error: null,
  })
  const [runtimeError, setRuntimeError] = useState<string | null>(null)

  latestMetaRef.current = {
    title: artifact.title,
    description: artifact.description,
    commands: artifact.commands,
  }
  if (latestStateRef.current.artifactId !== artifact.id) {
    latestStateRef.current = {
      artifactId: artifact.id,
      state: runtimeState?.state ?? {},
      stateVersion: runtimeState?.stateVersion ?? artifact.stateVersion,
    }
  } else if (runtimeState !== undefined && runtimeState.stateVersion >= latestStateRef.current.stateVersion) {
    latestStateRef.current = {
      artifactId: artifact.id,
      state: runtimeState.state,
      stateVersion: runtimeState.stateVersion,
    }
  }

  // Load bundle bytes + initial durable state whenever mountKey changes.
  useEffect(() => {
    if (artifact.source !== "custom") {
      setRuntimeError(null)
      setMountState({
        key: mountKey,
        loading: false,
        sandboxUrl: null,
        bundleBase64: null,
        channelId: null,
        error: "Built-in artifact sources are not supported by the custom app viewer.",
      })
      return
    }
    let cancelled = false
    setRuntimeError(null)
    setMountState({
      key: mountKey,
      loading: true,
      sandboxUrl: null,
      bundleBase64: null,
      channelId: null,
      error: null,
    })

    const load = async () => {
      try {
        const [bundleBytes, detail] = await Promise.all([
          client.downloadArtifactBundle(artifact.id, artifact.currentRevision),
          client.getArtifactDetail(artifact.id).catch(() => null),
        ])
        if (cancelled) return
        if (
          detail !== null &&
          latestStateRef.current.artifactId === artifact.id &&
          detail.stateVersion >= latestStateRef.current.stateVersion
        ) {
          latestStateRef.current = {
            artifactId: artifact.id,
            state: detail.state,
            stateVersion: detail.stateVersion,
          }
        }
        const channelId = randomSandboxToken(16)
        const cacheBust = randomSandboxToken(8)
        const networkAllowlist = JSON.parse(allowlistKey) as ReadonlyArray<string>
        const sandboxUrl = buildArtifactSandboxUrl(networkAllowlist, channelId, cacheBust)
        const bundleBase64 = bytesToBase64(bundleBytes)
        setMountState({
          key: mountKey,
          loading: false,
          sandboxUrl,
          bundleBase64,
          channelId,
          error: null,
        })
      } catch (failure) {
        if (cancelled) return
        setMountState({
          key: mountKey,
          loading: false,
          sandboxUrl: null,
          bundleBase64: null,
          channelId: null,
          error: failure instanceof Error ? failure.message : "Could not load artifact bundle.",
        })
      }
    }

    void load()
    return () => {
      cancelled = true
    }
  }, [allowlistKey, artifact.currentRevision, artifact.id, artifact.source, client, mountKey])

  // Bind postMessage bridge and dynamic `artifact.interact` capability for the active mount.
  const activeChannelId = mountState.key === mountKey ? mountState.channelId : null
  const activeBundleBase64 = mountState.key === mountKey ? mountState.bundleBase64 : null
  useEffect(() => {
    if (activeChannelId === null || activeBundleBase64 === null) return

    const controller = new ArtifactBridgeController({
      channelId: activeChannelId,
      sessionId,
      artifactId: artifact.id,
      getTargetWindow: () => iframeRef.current?.contentWindow ?? null,
      postToIframe: (message) => {
        iframeRef.current?.contentWindow?.postMessage(message, "*")
      },
      getRuntimeModules: () => loadCuratedRuntimeModules(),
      getBundleBase64: () => activeBundleBase64,
      getMetaSnapshot: () => ({
        artifactId: artifact.id,
        title: latestMetaRef.current.title,
        description: latestMetaRef.current.description,
        revision: artifact.currentRevision,
      }),
      getInitialState: () => ({
        state: latestStateRef.current.state,
        stateVersion: latestStateRef.current.stateVersion,
      }),
      getThemeSnapshot: () => readActiveThemeSnapshot(),
      persistState: async (mode, state, expectedStateVersion) => {
        const updated = await client.setArtifactState(artifact.id, mode, state, expectedStateVersion)
        if (latestStateRef.current.artifactId === artifact.id) {
          latestStateRef.current = {
            artifactId: artifact.id,
            state: updated.state,
            stateVersion: updated.stateVersion,
          }
        }
        return { state: updated.state, stateVersion: updated.stateVersion }
      },
      refreshState: async () => {
        const fresh = await client.getArtifactDetail(artifact.id)
        if (latestStateRef.current.artifactId === artifact.id && fresh.stateVersion >= latestStateRef.current.stateVersion) {
          latestStateRef.current = {
            artifactId: artifact.id,
            state: fresh.state,
            stateVersion: fresh.stateVersion,
          }
        }
        return { state: fresh.state, stateVersion: fresh.stateVersion }
      },
      emitEvent: async (input) => {
        await client.emitArtifactEvent({
          sessionId,
          artifactId: artifact.id,
          submissionId: input.submissionId,
          eventType: input.eventType,
          summary: input.summary,
          payload: input.payload,
          delivery: input.delivery,
        })
      },
      onReady: () => {
        setRuntimeError(null)
        unregisterHostRef.current?.()
        unregisterHostRef.current = client.registerMountedArtifactHost(
          sessionId,
          artifact.id,
          (command, args) => controller.executeCommand(command, args),
        )
      },
      onRuntimeError: (message) => {
        setRuntimeError(message)
      },
      onRateLimited: (message) => {
        toast.info(message)
      },
    })
    bridgeRef.current = controller

    const onMessage = (event: MessageEvent) => {
      controller.handleMessage({
        source: event.source,
        origin: event.origin,
        data: event.data,
      })
    }
    window.addEventListener("message", onMessage)

    // Watch root theme changes so light/dark and custom palette switches update the iframe live.
    const observer =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => {
            const snap = readActiveThemeSnapshot()
            controller.pushThemeUpdate(snap.theme, snap.cssVars)
          })
    if (observer !== null && typeof document !== "undefined") {
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class", "style", "data-theme"],
      })
    }

    return () => {
      observer?.disconnect()
      window.removeEventListener("message", onMessage)
      unregisterHostRef.current?.()
      unregisterHostRef.current = null
      controller.dispose()
      if (bridgeRef.current === controller) bridgeRef.current = null
    }
  }, [activeBundleBase64, activeChannelId, artifact.currentRevision, artifact.id, client, sessionId])

  // Forward authoritative state updates into the mounted iframe in place without remounting.
  useEffect(() => {
    if (runtimeState === undefined) return
    bridgeRef.current?.pushStateUpdate(runtimeState.state, runtimeState.stateVersion)
  }, [runtimeState])

  // Forward metadata-only updates (title/description/commands) in place without remounting.
  const commandsKey = useMemo(() => JSON.stringify(artifact.commands), [artifact.commands])
  useEffect(() => {
    bridgeRef.current?.pushMetaUpdate({
      title: artifact.title,
      description: artifact.description,
      commands: JSON.parse(commandsKey) as ReadonlyArray<{ readonly name: string; readonly description: string }>,
    })
  }, [artifact.description, artifact.title, commandsKey])

  const effectiveLoading = mountState.key !== mountKey || mountState.loading
  const effectiveError = mountState.key === mountKey ? mountState.error : null
  const effectiveSandboxUrl = mountState.key === mountKey ? mountState.sandboxUrl : null

  if (effectiveLoading) {
    return (
      <div
        data-slot="artifact-app-loading"
        className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center gap-2 p-6 text-xs"
      >
        <Loader2Icon className="size-4 animate-spin" />
        <span>Loading app…</span>
      </div>
    )
  }

  if (effectiveError !== null || effectiveSandboxUrl === null) {
    return (
      <div
        data-slot="artifact-app-error"
        className="text-muted-foreground flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 p-6 text-center text-xs"
      >
        <AlertTriangleIcon className="text-destructive size-5" />
        <p className="text-foreground font-medium">Could not load artifact</p>
        <p className="max-w-xs">{effectiveError ?? "Artifact bundle is unavailable."}</p>
        {onRequestReload !== undefined && (
          <Button type="button" size="xs" variant="outline" className="gap-1.5" onClick={onRequestReload}>
            <RotateCwIcon className="size-3.5" />
            Retry
          </Button>
        )}
      </div>
    )
  }

  return (
    <div data-slot="artifact-app-host" data-artifact-id={artifact.id} data-artifact-revision={artifact.currentRevision} className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      {runtimeError !== null && (
        <div
          data-slot="artifact-app-runtime-banner"
          className="border-destructive/40 bg-destructive/10 text-destructive flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5 text-xs"
        >
          <span className="truncate">{runtimeError}</span>
          {onRequestReload !== undefined && (
            <Button type="button" size="xs" variant="ghost" className="h-6 shrink-0 px-2 text-xs" onClick={onRequestReload}>
              Reload
            </Button>
          )}
        </div>
      )}
      <iframe
        key={mountKey}
        ref={iframeRef}
        title={artifact.title}
        data-slot="artifact-app-iframe"
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        src={effectiveSandboxUrl}
        className="block min-h-0 w-full flex-1 border-0 bg-background"
      />
    </div>
  )
}
