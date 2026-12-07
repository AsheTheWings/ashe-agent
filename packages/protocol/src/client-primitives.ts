import { Schema } from "effect"
import { Id, TitleKey } from "./shared.ts"

/** A title registered dynamically by an authenticated owner Harness Client. */
export const ClientTitleRegistration = Schema.Struct({
  key: TitleKey,
  title: Schema.NonEmptyString,
  description: Schema.String,
  instructions: Schema.String,
  toolsets: Schema.Array(Id),
})

export type ClientTitleRegistration = typeof ClientTitleRegistration.Type

/** Optional pre-authorization validation format for derived extra-permission subjects. */
export const ClientToolExtraPermissionFormat = Schema.Literals(["public_https_origin"])

export type ClientToolExtraPermissionFormat = typeof ClientToolExtraPermissionFormat.Type

/** Additional permission check derived from an array-valued argument field on a client tool call. */
export const ClientToolExtraPermission = Schema.Struct({
  permission: Id,
  argArrayField: Id,
  explicitAsk: Schema.optionalKey(Schema.Boolean),
  format: Schema.optionalKey(ClientToolExtraPermissionFormat),
})

export type ClientToolExtraPermission = typeof ClientToolExtraPermission.Type

/** One direct-only tool registered by an authenticated owner Harness Client. */
export const ClientToolDeclaration = Schema.Struct({
  name: Id,
  description: Schema.String,
  inputSchema: Schema.Record(Schema.String, Schema.Unknown),
  subjectField: Schema.optionalKey(Id),
  extraPermissions: Schema.optionalKey(Schema.Array(ClientToolExtraPermission)),
})

export type ClientToolDeclaration = typeof ClientToolDeclaration.Type

/** Outcome reported by a Harness Client when settling a dispatched tool invocation. */
export const ClientToolOutcome = Schema.Literals(["success", "failed"])

export type ClientToolOutcome = typeof ClientToolOutcome.Type
