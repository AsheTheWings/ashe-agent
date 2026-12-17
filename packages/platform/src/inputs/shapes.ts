import { Schema } from "effect"

/**
 * Returns whether `value` is an absolute POSIX (`/…`), Windows drive (`C:\…` or `C:/…`),
 * or Windows UNC (`\\server\share\…`) path.
 */
export const isAbsolutePath = (value: string): boolean => {
  if (value.startsWith("/")) return true
  if (/^[A-Za-z]:[\\/]/.test(value)) return true
  if (/^\\\\[^\\/]+\\[^\\/]+/.test(value)) return true
  return false
}

/** An absolute filesystem path on Linux, macOS, or Windows. */
export const AbsolutePath = Schema.String.check(
  Schema.makeFilter((value: string) => isAbsolutePath(value) || "must be an absolute path"),
)

export const NullablePath = Schema.NullOr(AbsolutePath)

/** An `http:` or `https:` URL. */
export const HttpUrl = Schema.String.check(
  Schema.isPattern(/^https?:\/\//, { message: "must be an http or https URL" }),
  Schema.makeFilter((value: string) => {
    if (!URL.canParse(value)) return "must be a URL"
    const { protocol } = new URL(value)
    return protocol === "http:" || protocol === "https:" || "must use http or https"
  }),
)

/** A WebSocket endpoint without credentials or a fragment. */
export const WebSocketUrl = Schema.String.check(
  Schema.isPattern(/^wss?:\/\//, { message: "must be a ws or wss URL" }),
  Schema.makeFilter((value: string) => {
    if (!URL.canParse(value)) return "must be a URL"
    const url = new URL(value)
    if (url.protocol !== "ws:" && url.protocol !== "wss:") return "must use ws or wss"
    return (!url.username && !url.password && !url.href.includes("#")) || "must have no credentials or fragment"
  }),
)

/** A browser origin such as `https://example.com:8443`, with no path. */
export const Origin = Schema.String.check(
  Schema.isPattern(/^https?:\/\/[^/?#]+$/, { message: "must be an origin" }),
  Schema.makeFilter((value: string) => {
    if (!URL.canParse(value)) return "must be an origin"
    const url = new URL(value)
    if (url.protocol !== "http:" && url.protocol !== "https:") return "must use http or https"
    return url.origin === value || "must be an origin without path, query, or trailing slash"
  }),
)

export const Port = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))

export const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

export const Profile = Schema.Literals(["development", "production"])
export type Profile = typeof Profile.Type

export const ExporterSelection = Schema.Literals(["otlp", "console", "none"])
export const OtlpProtocol = Schema.Literals(["http/protobuf", "http/json"])

/** A model id, `<provider>/<model>`. */
export const ModelId = Schema.String.check(
  Schema.isPattern(/^[^/]+\/.+$/, { message: "must be a <provider>/<model> id" }),
)

/** An IANA time zone name the runtime knows. */
export const TimeZone = Schema.NonEmptyString.check(
  Schema.makeFilter((value: string) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: value })
      return true
    } catch {
      return "must be an IANA time zone name"
    }
  }),
)
