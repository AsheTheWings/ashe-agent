export type NetworkAllowlistResult =
  | { readonly ok: true; readonly origins: ReadonlyArray<string> }
  | { readonly ok: false; readonly invalidOrigin: string; readonly reason: string }

const parseIpv4Octets = (host: string): ReadonlyArray<number> | null => {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (match === null) return null
  const octets = match.slice(1).map((part) => Number(part))
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null
  return octets
}

const isDisallowedIpv4 = (octets: ReadonlyArray<number>): string | null => {
  const [a, b] = octets as [number, number, number, number]
  if (a === 0) return "unspecified IPv4 address is disallowed"
  if (a === 127) return "loopback IPv4 address is disallowed"
  if (a === 10) return "private RFC 1918 IPv4 address is disallowed"
  if (a === 172 && b >= 16 && b <= 31) return "private RFC 1918 IPv4 address is disallowed"
  if (a === 192 && b === 168) return "private RFC 1918 IPv4 address is disallowed"
  if (a === 169 && b === 254) return "link-local IPv4 address is disallowed"
  if (a === 100 && b >= 64 && b <= 127) return "carrier-grade NAT IPv4 address is disallowed"
  if (a >= 224 && a <= 239) return "multicast IPv4 address is disallowed"
  if (a >= 240) return "reserved or broadcast IPv4 address is disallowed"
  return null
}

const parseIpv6Hextets = (rawHost: string): ReadonlyArray<number> | null => {
  const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost
  if (!host.includes(":")) return null
  let normalized = host.toLowerCase()
  const lastColon = normalized.lastIndexOf(":")
  const tail = normalized.slice(lastColon + 1)
  if (tail.includes(".")) {
    const octets = parseIpv4Octets(tail)
    if (octets === null) return null
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16)
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16)
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = normalized.split("::")
  if (halves.length > 2) return null
  const parsePart = (part: string): Array<number> | null => {
    if (part === "") return []
    const pieces = part.split(":")
    const nums: Array<number> = []
    for (const piece of pieces) {
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return null
      nums.push(Number.parseInt(piece, 16))
    }
    return nums
  }
  const left = parsePart(halves[0]!)
  const right = halves.length === 2 ? parsePart(halves[1]!) : []
  if (left === null || right === null) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

const isDisallowedIpv6 = (hextets: ReadonlyArray<number>): string | null => {
  if (hextets.every((h) => h === 0)) return "unspecified IPv6 address is disallowed"
  if (hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1) return "loopback IPv6 address is disallowed"
  if (hextets.slice(0, 5).every((h) => h === 0) && hextets[5] === 0xffff) return "IPv4-mapped IPv6 address is disallowed"
  if (hextets.slice(0, 6).every((h) => h === 0)) return "IPv4-compatible IPv6 address is disallowed"
  const first = hextets[0]!
  if ((first & 0xfe00) === 0xfc00) return "unique-local RFC 4193 IPv6 address is disallowed"
  if ((first & 0xffc0) === 0xfe80) return "link-local IPv6 address is disallowed"
  if ((first & 0xff00) === 0xff00) return "multicast IPv6 address is disallowed"
  if (first === 0x0064 && hextets[1] === 0xff9b && hextets.slice(2, 6).every((h) => h === 0)) {
    return "NAT64 well-known prefix IPv6 address is disallowed"
  }
  return null
}

/**
 * Validates and canonicalizes one public HTTPS origin for `networkAllowlist` and sandbox CSP.
 * Refuses non-HTTPS schemes, credentials, paths/queries/fragments, trailing dots/empty labels,
 * `localhost`, unspecified, loopback, RFC 1918, CGNAT, RFC 4193, link-local, and IPv4-mapped IPv6.
 */
export const validateArtifactNetworkOrigin = (
  raw: string,
): { readonly ok: true; readonly origin: string } | { readonly ok: false; readonly reason: string } => {
  if (typeof raw !== "string" || raw.trim() === "" || raw !== raw.trim()) {
    return { ok: false, reason: "origin must be a non-empty canonical https:// origin without surrounding whitespace" }
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, reason: "origin is not a valid URL" }
  }
  if (url.protocol !== "https:") return { ok: false, reason: "only https:// origins are permitted" }
  if (url.username !== "" || url.password !== "") return { ok: false, reason: "credentials are not permitted in origins" }
  if (url.search !== "" || url.hash !== "") return { ok: false, reason: "query strings and fragments are not permitted in origins" }
  if (url.pathname !== "/" && url.pathname !== "") return { ok: false, reason: "paths are not permitted in origins" }
  if (raw !== url.origin) return { ok: false, reason: `origin must be in canonical form ${url.origin}` }
  const hostname = url.hostname.toLowerCase()
  if (hostname === "" || hostname.endsWith(".") || hostname.includes("..")) {
    return { ok: false, reason: "trailing dots and empty DNS labels are disallowed" }
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    return { ok: false, reason: "localhost origins are disallowed" }
  }
  const ipv4 = parseIpv4Octets(hostname)
  if (ipv4 !== null) {
    const disallowed = isDisallowedIpv4(ipv4)
    if (disallowed !== null) return { ok: false, reason: disallowed }
  }
  if (hostname.startsWith("[") || hostname.includes(":")) {
    const ipv6 = parseIpv6Hextets(hostname)
    if (ipv6 === null) return { ok: false, reason: "invalid IPv6 literal" }
    const disallowed = isDisallowedIpv6(ipv6)
    if (disallowed !== null) return { ok: false, reason: disallowed }
  }
  return { ok: true, origin: url.origin }
}

/** Validates and deduplicates an artifact's `networkAllowlist`. */
export const validateArtifactNetworkAllowlist = (entries: ReadonlyArray<string>): NetworkAllowlistResult => {
  const seen = new Set<string>()
  const origins: Array<string> = []
  for (const entry of entries) {
    const checked = validateArtifactNetworkOrigin(entry)
    if (!checked.ok) return { ok: false, invalidOrigin: entry, reason: checked.reason }
    if (!seen.has(checked.origin)) {
      seen.add(checked.origin)
      origins.push(checked.origin)
    }
  }
  return { ok: true, origins }
}
