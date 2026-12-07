import { createContext, useContext, type ComponentType, type ReactNode } from "react"
import { AppWindowIcon } from "lucide-react"
import type { WindowBuiltinTarget } from "@ashe-agent/web-shared/artifacts"
import type { WebStateClient } from "../web-state-client.ts"

export type BuiltinAppProps = {
  readonly sessionId: string
  readonly target: WindowBuiltinTarget
  readonly onOpenTarget?: ((target: WindowBuiltinTarget) => void) | undefined
  readonly webClient?: WebStateClient | null | undefined
}

export type BuiltinAppComponent = ComponentType<BuiltinAppProps>

export type BuiltinAppHostContextValue = {
  readonly webClient: WebStateClient | null
  readonly onOpenTarget?: ((target: WindowBuiltinTarget) => void) | undefined
}

const BuiltinAppHostContext = createContext<BuiltinAppHostContextValue>({ webClient: null })

export const BuiltinAppHostContextProvider = ({
  webClient,
  onOpenTarget,
  children,
}: {
  readonly webClient: WebStateClient | null
  readonly onOpenTarget?: ((target: WindowBuiltinTarget) => void) | undefined
  readonly children: ReactNode
}) => (
  <BuiltinAppHostContext.Provider value={{ webClient, onOpenTarget }}>
    {children}
  </BuiltinAppHostContext.Provider>
)

export const useBuiltinAppHostContext = (): BuiltinAppHostContextValue => useContext(BuiltinAppHostContext)

/**
 * Registry mapping generic `{ kind: "builtin", app, ref, title, focus? }` Secondary Window
 * targets to first-party React components rendered directly without iframe sandboxing.
 */
export class BuiltinAppRegistry {
  private readonly apps = new Map<string, BuiltinAppComponent>()

  register(app: string, component: BuiltinAppComponent): () => void {
    this.apps.set(app, component)
    return () => {
      if (this.apps.get(app) === component) this.apps.delete(app)
    }
  }

  get(app: string): BuiltinAppComponent | undefined {
    return this.apps.get(app)
  }

  has(app: string): boolean {
    return this.apps.has(app)
  }
}

export const defaultBuiltinAppRegistry = new BuiltinAppRegistry()

/** Renders one registered first-party built-in app target directly in the Secondary Window or modal. */
export const BuiltinAppHost = ({
  registry = defaultBuiltinAppRegistry,
  sessionId,
  target,
  onOpenTarget,
  webClient,
}: {
  readonly registry?: BuiltinAppRegistry | undefined
  readonly sessionId: string
  readonly target: WindowBuiltinTarget
  readonly onOpenTarget?: ((target: WindowBuiltinTarget) => void) | undefined
  readonly webClient?: WebStateClient | null | undefined
}) => {
  const hostCtx = useBuiltinAppHostContext()
  const resolvedWebClient = webClient ?? hostCtx.webClient
  const resolvedOnOpenTarget = onOpenTarget ?? hostCtx.onOpenTarget

  const Component = registry.get(target.app)
  if (Component === undefined) {
    return (
      <div
        data-slot="builtin-app-unregistered"
        data-builtin-app={target.app}
        data-builtin-ref={target.ref}
        className="text-muted-foreground flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs"
      >
        <AppWindowIcon className="size-6 opacity-60" />
        <p className="text-foreground font-medium">{target.title || target.app}</p>
        <p className="max-w-xs">
          Built-in app <code className="font-mono">{target.app}</code> is not available in this client.
        </p>
      </div>
    )
  }
  return (
    <div
      data-slot="builtin-app-host"
      data-builtin-app={target.app}
      data-builtin-ref={target.ref}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <Component
        sessionId={sessionId}
        target={target}
        onOpenTarget={resolvedOnOpenTarget}
        webClient={resolvedWebClient}
      />
    </div>
  )
}
