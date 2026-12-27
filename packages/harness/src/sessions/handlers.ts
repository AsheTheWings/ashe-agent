import { ErrorCode, type Sender, type SessionEvent } from "@ashe-agent/protocol"
import type { Connection, Handlers } from "../server/websocket.ts"
import { ProtocolError } from "../server/websocket.ts"
import { AttachmentError } from "../content/attachments.ts"
import type { SessionHub } from "./hub.ts"
import { senderOwner } from "./hub-helpers.ts"

/**
 * The session methods of the protocol over a hub, and the cleanup to run
 * when a connection closes. A connection holds at most one subscription
 * per session; subscribing again replaces it.
 */
export const sessionHandlers = (hub: SessionHub) => {
  const ownerId = (principal: Sender) => senderOwner(principal)
  const upload = <A>(action: () => A): A => {
    try {
      return action()
    } catch (error) {
      if (!(error instanceof AttachmentError)) throw error
      const code =
        error.code === "not_found" || error.code === "expired"
          ? ErrorCode.notFound
          : error.code === "conflict"
            ? ErrorCode.conflict
            : ErrorCode.invalidInput
      throw new ProtocolError({ code, message: error.message })
    }
  }
  const subscriptions = new Map<string, Map<string, () => void>>()
  const notifiers = new Map<string, { readonly connection: Connection; readonly notify: (message: unknown) => void }>()
  const track = (connection: Connection, notify: (message: unknown) => void) => {
    notifiers.set(connection.id, { connection, notify })
  }
  const of = (connection: Connection) => {
    let map = subscriptions.get(connection.id)
    if (map === undefined) {
      map = new Map()
      subscriptions.set(connection.id, map)
    }
    return map
  }
  hub.onSessionDeleted((sessionId) => {
    for (const [connectionId, mine] of subscriptions.entries()) {
      const unsubscribe = mine.get(sessionId)
      if (unsubscribe !== undefined) {
        unsubscribe()
        mine.delete(sessionId)
        const entry = notifiers.get(connectionId)
        if (entry !== undefined) hub.actions.unsubscribed(entry.connection, sessionId)
      }
    }
    for (const { notify } of notifiers.values()) {
      try {
        notify({ jsonrpc: "2.0", method: "session.deleted", params: { sessionId } })
      } catch {
        // Ignore disconnected sockets; onClose removes them.
      }
    }
  })

  const handlers: Handlers = {
    "actions.list": async () => ({ actions: [...hub.actions.declarations()] }),
    "client.setActions": async (params, context) => {
      const deliverPending = hub.actions.setCapabilities(context.connection, context.principal, params.actions, context.notify)
      context.afterResponse(deliverPending)
      return {}
    },
    "client.registerTitles": async (params, context) => ({
      registered: [...hub.registerClientTitles(params.providerId, context.connection.id, params.titles)],
    }),
    "client.registerTools": async (params, context) => ({
      registered: [
        ...hub.registerClientTools(params.providerId, context.connection.id, context.notify, {
          namespace: params.namespace,
          permission: params.permission,
          toolset: params.toolset,
          ...(params.codemode === undefined ? {} : { codemode: params.codemode }),
          tools: params.tools,
        }),
      ],
    }),
    "client.tool.respond": async (params, context) => {
      hub.respondClientTool(context.connection.id, params.invocationId, params.outcome, params.content)
      return {}
    },
    "session.notify": async (params) =>
      hub.notifySession({
        sessionId: params.sessionId,
        notificationId: params.notificationId,
        heading: params.heading,
        body: params.body,
        ...(params.source === undefined ? {} : { source: params.source }),
      }),
    "content.store": async (params) =>
      hub.storeSessionContent({
        sessionId: params.sessionId,
        mediaType: params.mediaType,
        dataBase64: params.dataBase64,
        name: params.name,
        ...(params.metadata === undefined ? {} : { metadata: params.metadata }),
      }),
    "models.list": async () => {
      const { models, defaultModel } = hub.models()
      return { models: [...models], defaultModel }
    },
    "titles.list": async () => {
      const { titles, defaultTitle } = hub.titles()
      return { titles: [...titles], defaultTitle }
    },
    "upload.create": async (params, context) => ({
      upload: upload(() => hub.attachments.create(ownerId(context.principal), params.draftId, params.name, params.mediaType, params.size, Date.now())),
    }),
    "upload.status": async (params, context) => ({
      upload: upload(() => hub.attachments.statusOf(ownerId(context.principal), params.uploadId, Date.now())),
    }),
    "upload.append": async (params, context) => ({
      upload: upload(() => hub.attachments.append(ownerId(context.principal), params.uploadId, params.offset, params.data, Date.now())),
    }),
    "upload.finalize": async (params, context) => ({
      upload: upload(() =>
        hub.attachments.finalize(ownerId(context.principal), params.uploadId, params.size, params.digest, Date.now()),
      ),
    }),
    "upload.stagePath": async (params, context) =>
      hub.stagePath(ownerId(context.principal), params.draftId, params.sessionId ?? null, params.path),
    "fs.complete": async (params) =>
      hub.completePaths(params.sessionId ?? null, params.query, params.limit),
    "session.list": async (_params, context) => {
      track(context.connection, context.notify)
      return { sessions: [...hub.list()] }
    },
    "session.create": async (params, context) => {
      track(context.connection, context.notify)
      return {
        session: hub.create({
        ...(params.selection?.title === undefined ? {} : { title: params.selection.title }),
        ...(params.selection?.model?.id === undefined ? {} : { model: params.selection.model.id }),
        ...(params.selection?.model?.temperature === undefined ? {} : { temperature: params.selection.model.temperature }),
        ...(params.selection?.model?.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: params.selection.model.reasoningEffort }),
        ...(params.selection?.maxCheckpointWindowSize === undefined
          ? {}
          : { maxCheckpointWindowSize: params.selection.maxCheckpointWindowSize }),
        }),
      }
    },
    "session.setTitle": async (params) => ({
      session: hub.setTitle(params.sessionId, params.title, "user"),
    }),
    "session.delete": async (params, context) => {
      track(context.connection, context.notify)
      return hub.deleteSession(params.sessionId)
    },
    "session.subscribe": async (params, context) => {
      track(context.connection, context.notify)
      const mine = of(context.connection)
      mine.get(params.sessionId)?.()
      mine.delete(params.sessionId)
      // Events go out only after the response; until then they are held in order.
      const held: Array<SessionEvent> = []
      let ready = false
      const deliver = (event: SessionEvent) => context.notify({ jsonrpc: "2.0", method: "session.event", params: event })
      const mode = params.replay ?? "events"
      if (mode === "compact" || mode === "tail") {
        const { session, events, unsubscribe } = hub.subscribeInline(
          params.sessionId,
          { afterSeq: params.afterSeq, replay: mode },
          (event) => {
            if (ready) deliver(event)
            else held.push(event)
          },
        )
        mine.set(params.sessionId, unsubscribe)
        const deliverPending = hub.actions.subscribed(context.connection, context.principal, params.sessionId, context.notify)
        context.afterResponse(() => {
          for (const event of held) deliver(event)
          held.length = 0
          ready = true
          deliverPending()
        })
        return { session, events: [...events] }
      }
      const session = hub.summary(params.sessionId)
      const unsubscribe = hub.subscribe(params.sessionId, params.afterSeq ?? 0, (event) => {
        if (ready) deliver(event)
        else held.push(event)
      })
      mine.set(params.sessionId, unsubscribe)
      const deliverPending = hub.actions.subscribed(context.connection, context.principal, params.sessionId, context.notify)
      context.afterResponse(() => {
        for (const event of held) deliver(event)
        held.length = 0
        ready = true
        deliverPending()
      })
      return { session }
    },
    "session.unsubscribe": async (params, context) => {
      const mine = of(context.connection)
      mine.get(params.sessionId)?.()
      mine.delete(params.sessionId)
      hub.actions.unsubscribed(context.connection, params.sessionId)
      return {}
    },
    "session.input": async (params, context) => {
      const accepted = upload(() =>
        hub.input(params.sessionId, params.text, params.mode, context.principal, {
          ...(params.submissionId === undefined ? {} : { submissionId: params.submissionId }),
          ...(params.selection === undefined ? {} : { selection: params.selection }),
          ...(params.attachments === undefined ? {} : { attachments: params.attachments }),
        }),
      )
      const receipt = hub.inputReceipt(params.sessionId, accepted.submissionId)
      if (receipt === null) throw new ProtocolError({ code: ErrorCode.conflict, message: "the accepted input has no receipt" })
      return { ...accepted, receipt }
    },
    "session.input.receipt": async (params) => {
      const receipt = hub.inputReceipt(params.sessionId, params.submissionId)
      return receipt === null
        ? { kind: "not_observed" as const, submissionId: params.submissionId }
        : { kind: "observed" as const, receipt }
    },
    "session.input.update": async (params, context) =>
      upload(() =>
        hub.updateWaitingInput(params.sessionId, params.inputId, context.principal, {
          text: params.text,
          ...(params.attachments === undefined ? {} : { attachments: params.attachments }),
          ...(params.selection === undefined ? {} : { selection: params.selection }),
        }),
      ),
    "session.input.delete": async (params) => hub.deleteWaitingInput(params.sessionId, params.inputId),
    "session.input.sendNow": async (params) => upload(() => hub.sendNowWaitingInput(params.sessionId, params.inputId)),
    "session.input.reorder": async (params) => hub.reorderWaitingInputs(params.sessionId, params.inputIds),
    "session.retry": async (params) => {
      hub.retry(params.sessionId, params.selection)
      return {}
    },
    "action.complete": async (params, context) => {
      hub.actions.complete(context.connection.id, context.principal, params.sessionId, params.actionId, params.result)
      return {}
    },
    "action.reportInteraction": async (params, context) => {
      hub.actions.reportInteraction(context.connection.id, params.actionId, params.needsHumanInput)
      return {}
    },
    "session.cancel": async (params) => hub.cancel(params.sessionId, params.expectedTurnId),
    "session.items.list": async (params) =>
      hub.itemsList(params.sessionId, {
        revision: params.revision,
        cursor: params.cursor,
        direction: params.direction,
        limit: params.limit,
        includeContext: params.includeContext,
      }),
    "session.items.get": async (params) => hub.itemGet(params.sessionId, params.itemId),
    "session.turns.list": async (params) =>
      hub.turnsList(params.sessionId, {
        revision: params.revision,
        cursor: params.cursor,
        direction: params.direction,
        limit: params.limit,
      }),
    "diagnostics.checkpointWindows.list": async (params) => hub.checkpointWindowsList(params.sessionId),
    "diagnostics.checkpointWindows.snapshots": async (params) =>
      hub.checkpointWindowSnapshots(params.sessionId, {
        checkpointWindowPosition: params.checkpointWindowPosition,
        cursor: params.cursor,
        direction: params.direction,
        limit: params.limit,
      }),
    "diagnostics.checkpointWindows.snapshot": async (params) =>
      hub.checkpointWindowSnapshot(
        params.sessionId,
        "snapshotId" in params ? { snapshotId: params.snapshotId } : { modelCallId: params.modelCallId },
      ),
    "session.timelines.get": async (params) => hub.timelines(params.sessionId),
    "diagnostics.modelCalls.usage": async (params) => hub.modelCallUsage(params.sessionId, params.modelCallIds),
    "session.observe": async (params) => hub.observe(params.sessionId),
    "session.title.get": async (params) => hub.titleView(params.sessionId, params.title),
    "session.grants.list": async (params) => ({ grants: hub.listGrants(params.sessionId) }),
    "session.grants.revoke": async (params) => ({
      revoked: hub.revokeGrant(params.sessionId, params.title, params.position),
    }),
    "session.grants.clear": async (params) => ({
      cleared: hub.clearGrants(params.sessionId, params.title),
    }),
    "session.access.get": async (params) => hub.sessionAccess(params.sessionId),
    "session.permission.set": async (params) =>
      hub.setSessionPermissions(params.sessionId, params.rules),
    "session.permission.reset": async (params) =>
      hub.resetSessionPermissions(params.sessionId, params.permissions),
    "content.get": async (params) => {
      const content = hub.store.conversation.retainedContent(params.sessionId, params.contentId, params.referenceId)
      if (content === null) throw new ProtocolError({ code: ErrorCode.notFound, message: `no retained content ${params.contentId}` })
      return { content }
    },
    "content.capture": async (params) =>
      hub.retainedCapture(params.sessionId, params.entryId, params.contentId, params.offset, params.length),
    "session.fork": async (params) => ({
      session: hub.fork(params.sessionId, params.runId, {
        historyScope: params.historyScope,
        operationId: params.operationId,
      }),
    }),
    "session.rewind": async (params, context) => {
      await hub.rewind(params.sessionId, params.runId, params.text, context.principal, {
        historyScope: params.historyScope,
        operationId: params.operationId,
        ...(params.selection === undefined ? {} : { selection: params.selection }),
      })
      return {}
    },
    "session.history.inspect": async (params) => hub.historyInspect(params.sessionId, params.runId),
    "session.history.result": async (params) => hub.historyResult(params.sessionId, params.operationId),
    "browser.takeover.start": async (params) => ({
      browserSession: await hub.startBrowserTakeover(params.sessionId),
    }),
    "browser.takeover.release": async (params) => ({
      browserSession: await hub.releaseBrowserTakeover(params.sessionId),
    }),
  }

  const onClose = (connection: Connection) => {
    for (const unsubscribe of subscriptions.get(connection.id)?.values() ?? []) unsubscribe()
    subscriptions.delete(connection.id)
    notifiers.delete(connection.id)
    hub.actions.disconnect(connection.id)
    hub.disconnectClient(connection.id)
  }

  return { handlers, onClose }
}
