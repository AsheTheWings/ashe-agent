import { ErrorCode, type SessionEvent } from "@ashe-agent/protocol"
import type { Connection, Handlers } from "../server/websocket.ts"
import { ProtocolError } from "../server/websocket.ts"
import { AttachmentError } from "../content/attachments.ts"
import { ArtifactStoreError } from "../artifacts/store.ts"
import type { SessionHub } from "./hub.ts"

/**
 * The session methods of the protocol over a hub, and the cleanup to run
 * when a connection closes. A connection holds at most one subscription
 * per session; subscribing again replaces it.
 */
export const sessionHandlers = (hub: SessionHub) => {
  const ownerId = (principal: { readonly kind: "token" | "login"; readonly tokenId?: string; readonly loginId?: string }) =>
    principal.kind === "token" ? `token:${principal.tokenId}` : `login:${principal.loginId}`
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
  const artifactOp = <A>(action: () => A): A => {
    try {
      return action()
    } catch (error) {
      if (!(error instanceof ArtifactStoreError)) throw error
      const code =
        error.code === "not_found"
          ? ErrorCode.notFound
          : error.code === "conflict"
            ? ErrorCode.conflict
            : ErrorCode.invalidInput
      throw new ProtocolError({ code, message: error.message })
    }
  }
  const subscriptions = new Map<string, Map<string, () => void>>()
  const of = (connection: Connection) => {
    let map = subscriptions.get(connection.id)
    if (map === undefined) {
      map = new Map()
      subscriptions.set(connection.id, map)
    }
    return map
  }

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
    "session.list": async () => ({ sessions: [...hub.list()] }),
    "session.create": async (params) => ({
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
    }),
    "session.setTitle": async (params) => ({
      session: hub.setTitle(params.sessionId, params.title, "user"),
    }),
    "session.subscribe": async (params, context) => {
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
    "session.semantics": async (params) => hub.semantics(params.sessionId),
    "session.semantics.page": async (params) =>
      hub.semanticPage(params.sessionId, params.object, params.revision, params.cursor, params.limit, params.direction),
    "session.semantics.body": async (params) => hub.semanticBody(params.sessionId, params.entryId, params.contentId),
    "session.checkpointWindows.list": async (params) => hub.checkpointWindowsList(params.sessionId),
    "session.checkpointWindows.snapshots": async (params) =>
      hub.checkpointWindowSnapshots(params.sessionId, {
        checkpointWindowPosition: params.checkpointWindowPosition,
        cursor: params.cursor,
        direction: params.direction,
        limit: params.limit,
      }),
    "session.checkpointWindows.snapshot": async (params) =>
      hub.checkpointWindowSnapshot(
        params.sessionId,
        "snapshotId" in params ? { snapshotId: params.snapshotId } : { modelCallId: params.modelCallId },
      ),
    "session.timelines.get": async (params) => hub.timelines(params.sessionId),
    "session.modelCalls.usage": async (params) => hub.modelCallUsage(params.sessionId, params.modelCallIds),
    "session.observe": async (params) => hub.observe(params.sessionId),
    "session.title.get": async (params) => hub.titleView(params.sessionId, params.title),
    "session.grants.list": async (params) => ({ grants: hub.listGrants(params.sessionId) }),
    "session.grants.revoke": async (params) => ({
      revoked: hub.revokeGrant(params.sessionId, params.title, params.position),
    }),
    "session.grants.clear": async (params) => ({
      cleared: hub.clearGrants(params.sessionId, params.title),
    }),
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
    "artifact.list": async (params) => ({
      artifacts: [
        ...artifactOp(() =>
          hub.listArtifacts({
            ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
            ...(params.scope === undefined ? {} : { scope: params.scope }),
          }),
        ),
      ],
    }),
    "artifact.get": async (params) => ({
      artifact: artifactOp(() => hub.getArtifact(params.artifactId, params.includeSource === true)),
    }),
    "artifact.state.set": async (params, context) =>
      artifactOp(() =>
        hub.updateArtifactState(
          {
            artifactId: params.artifactId,
            mode: params.mode,
            state: params.state,
            ...(params.expectedStateVersion === undefined ? {} : { expectedStateVersion: params.expectedStateVersion }),
          },
          { rateLimitKey: `${context.connection.id}:${params.artifactId}` },
        ),
      ),
    "artifact.event.emit": async (params, context) => ({
      receipt: artifactOp(() =>
        hub.emitArtifactEvent(
          {
            sessionId: params.sessionId,
            artifactId: params.artifactId,
            submissionId: params.submissionId,
            eventType: params.eventType,
            summary: params.summary,
            payload: params.payload,
            ...(params.delivery === undefined ? {} : { delivery: params.delivery }),
          },
          context.principal,
        ),
      ),
    }),
    "artifact.link": async (params) => ({
      artifact: artifactOp(() => hub.linkArtifact(params.sessionId, params.artifactId).artifact),
    }),
    "artifact.unlink": async (params) => artifactOp(() => hub.unlinkArtifact(params.sessionId, params.artifactId)),
    "artifact.delete": async (params) => artifactOp(() => hub.deleteArtifact(params.artifactId)),
    "session.window.get": async (params) => ({
      window: artifactOp(() => hub.getSessionWindow(params.sessionId)),
    }),
    "session.window.set": async (params) => ({
      window: artifactOp(() => hub.setSessionWindow(params.sessionId, params.isOpen, params.activeTarget)),
    }),
  }

  const onClose = (connection: Connection) => {
    for (const unsubscribe of subscriptions.get(connection.id)?.values() ?? []) unsubscribe()
    subscriptions.delete(connection.id)
    hub.actions.disconnect(connection.id)
    hub.disconnectClient(connection.id)
    hub.clearArtifactRateLimitsForConnection(connection.id)
  }

  return { handlers, onClose }
}
