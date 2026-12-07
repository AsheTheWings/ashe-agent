import { useMemo } from "react"
import { ChessApp, type ChessBuiltinTarget, type ChessHostAdapter } from "@ashe-agent/web-chess/client"
import { useClient } from "@/app/client-context.tsx"
import { defaultBuiltinAppRegistry, type BuiltinAppProps } from "./builtin-registry.tsx"

/** Host adapter wrapping `@ashe-agent/web-chess/client` for `defaultBuiltinAppRegistry`. */
export const ChessBuiltinApp = ({ sessionId, target, onOpenTarget, webClient }: BuiltinAppProps) => {
  const client = useClient()

  const host = useMemo<ChessHostAdapter>(
    () => ({
      fetchAuthed: (path, init) => client.fetchAuthed(path, init),
      subscribeChessUpdates: (listener) => {
        if (webClient === undefined || webClient === null) return () => {}
        return webClient.subscribeChessUpdates((event) => {
          listener({
            gameId: event.gameId,
            sessionId: event.sessionId,
            revision: event.revision,
            updatedAt: event.updatedAt,
            reason: event.reason,
          })
        })
      },
      ...(onOpenTarget === undefined
        ? {}
        : {
            onOpenTarget: (next: ChessBuiltinTarget) => {
              onOpenTarget({
                kind: "builtin",
                app: "chess",
                ref: next.ref,
                title: next.title,
                ...(next.focus === undefined ? {} : { focus: next.focus }),
              })
            },
          }),
    }),
    [client, onOpenTarget, webClient],
  )

  return (
    <ChessApp
      sessionId={sessionId}
      target={{
        kind: "builtin",
        app: "chess",
        ref: target.ref,
        title: target.title,
        ...(target.focus === undefined ? {} : { focus: target.focus }),
      }}
      host={host}
    />
  )
}

defaultBuiltinAppRegistry.register("chess", ChessBuiltinApp)
