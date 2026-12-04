import { Result } from "effect"

/**
 * Parses an OTLP headers file: one `name=value` per line, blank lines and
 * `#` comments skipped, with percent-encoded values decoded per the OTLP
 * headers convention. A problem names the line, never its content.
 */
export const parseOtlpHeaders = (text: string): Result.Result<Record<string, string>, string> => {
  const headers = Object.create(null) as Record<string, string>
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue
    const at = line.indexOf("=")
    const name = at < 0 ? "" : line.slice(0, at).trim()
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) return Result.fail(`line ${index + 1} is not name=value`)
    const rawValue = line.slice(at + 1)
    let value: string
    try {
      value = decodeURIComponent(rawValue)
    } catch {
      return Result.fail(`line ${index + 1} has invalid percent-encoding`)
    }
    if (/[^\t\x20-\x7e\x80-\xff]/.test(value)) return Result.fail(`line ${index + 1} has an invalid header value`)
    headers[name] = value
  }
  return Result.succeed(headers)
}
