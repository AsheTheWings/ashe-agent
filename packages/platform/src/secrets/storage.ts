import { randomBytes } from "node:crypto"
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs"
import { dirname, join } from "node:path"
import { dpapiProtect, dpapiUnprotect, setOwnerOnlyDacl, type Win32Bindings } from "../win32/index.ts"

/** Prefix identifying an app-managed DPAPI-encrypted secret envelope. */
export const DPAPI_ENVELOPE_PREFIX = "ashe-agent-dpapi-v1:"

export interface SecretStorageOptions {
  readonly platform?: NodeJS.Platform
  readonly win32?: Win32Bindings
}

/** Directory holding app-managed private secret files under `stateDir`. */
export const secretsDir = (stateDir: string): string => join(stateDir, "secrets")

/**
 * Atomically writes `secretText` to `targetPath` with owner-only protection:
 * - POSIX: ensures parent directory at `0700`, writes temp file at `0600`, `fsync`s, and `rename`s.
 * - Windows: wraps UTF-8 bytes in a DPAPI envelope (`CRYPTPROTECT_UI_FORBIDDEN`), writes atomically,
 *   and enforces a protected owner-only NTFS DACL.
 */
export const writeProtectedSecret = (
  targetPath: string,
  secretText: string,
  options: SecretStorageOptions = {},
): void => {
  const platform = options.platform ?? process.platform
  const parent = dirname(targetPath)
  mkdirSync(parent, { recursive: true, mode: 0o700 })

  let payload: string
  if (platform === "win32") {
    const encrypted = dpapiProtect(new TextEncoder().encode(secretText), options.win32)
    payload = `${DPAPI_ENVELOPE_PREFIX}${Buffer.from(encrypted).toString("base64")}\n`
  } else {
    payload = secretText
  }

  const tmpPath = join(parent, `.tmp-${process.pid}-${randomBytes(8).toString("hex")}`)
  let fd: number | null = null
  try {
    fd = openSync(tmpPath, "wx", 0o600)
    writeSync(fd, payload, undefined, "utf8")
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    if (platform === "win32") {
      setOwnerOnlyDacl(tmpPath, options.win32)
    }
    renameSync(tmpPath, targetPath)
    if (platform === "win32") {
      setOwnerOnlyDacl(targetPath, options.win32)
    }
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {}
    }
    try {
      unlinkSync(tmpPath)
    } catch {}
    throw error
  }
}

/** Deletes an app-managed secret file if it exists. */
export const deleteProtectedSecret = (targetPath: string): void => {
  try {
    unlinkSync(targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

/**
 * Decodes a protected file's text: transparently decrypts app-managed DPAPI
 * envelopes, returning plain text unchanged for explicit operator secret files.
 */
export const decodeProtectedSecret = (rawText: string, options: SecretStorageOptions = {}): string => {
  const trimmed = rawText.trim()
  if (!trimmed.startsWith(DPAPI_ENVELOPE_PREFIX)) return rawText
  const encoded = trimmed.slice(DPAPI_ENVELOPE_PREFIX.length)
  if (encoded.length === 0) throw new Error("empty DPAPI secret envelope")
  const ciphertext = new Uint8Array(Buffer.from(encoded, "base64"))
  const plaintext = dpapiUnprotect(ciphertext, options.win32)
  return new TextDecoder().decode(plaintext)
}
