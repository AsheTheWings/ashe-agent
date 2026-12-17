import { describe, expect, test } from "bun:test"
import { ptr, type Pointer } from "bun:ffi"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Redacted, Result } from "effect"
import { readProtectedFile } from "../src/inputs/index.ts"
import { deleteProtectedSecret, DPAPI_ENVELOPE_PREFIX, secretsDir, writeProtectedSecret } from "../src/secrets/index.ts"
import type { Win32Bindings } from "../src/win32/index.ts"

describe("app-managed secret storage", () => {
  test("writes 0600 files inside 0700 secrets directory atomically on POSIX and deletes cleanly", () => {
    const root = mkdtempSync(join(tmpdir(), "ashe-secrets-"))
    try {
      const dir = secretsDir(root)
      const file = join(dir, "provider-openai")
      writeProtectedSecret(file, "sk-test-123", { platform: "linux" })
      expect(statSync(dir).mode & 0o777).toBe(0o700)
      expect(statSync(file).mode & 0o777).toBe(0o600)
      expect(readFileSync(file, "utf8")).toBe("sk-test-123")
      deleteProtectedSecret(file)
      deleteProtectedSecret(file) // idempotent on ENOENT
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("round-trips Windows DPAPI envelope through writeProtectedSecret and readProtectedFile", () => {
    const root = mkdtempSync(join(tmpdir(), "ashe-dpapi-"))
    const memory = new Map<bigint, Uint8Array>()
    const buffers = new Map<Pointer, Uint8Array>()
    let nextAddr = 4096n
    let aclAppliedCount = 0
    const alloc = (bytes: Uint8Array): bigint => {
      const addr = nextAddr
      nextAddr += 64n
      memory.set(addr, bytes)
      return addr
    }
    const mockWin32: Win32Bindings = {
      createJobObjectW: () => 0n,
      setInformationJobObject: () => 0,
      openProcess: () => 0n,
      assignProcessToJobObject: () => 0,
      terminateJobObject: () => 0,
      closeHandle: () => 1,
      localFree: () => 0n,
      getLastError: () => 0,
      cryptProtectData: (dataInPtr, _d, _e, _r, _p, _f, dataOutPtr) => {
        const inView = new DataView(buffers.get(dataInPtr)!.buffer)
        const len = inView.getUint32(0, true)
        const plain = buffers.get(Number(inView.getBigUint64(8, true)) as Pointer)!.subarray(0, len)
        const cipher = new Uint8Array(plain.map((b) => b ^ 0x33))
        const outView = new DataView(buffers.get(dataOutPtr)!.buffer)
        outView.setUint32(0, cipher.byteLength, true)
        outView.setBigUint64(8, alloc(cipher), true)
        return 1
      },
      cryptUnprotectData: (dataInPtr, _d, _e, _r, _p, _f, dataOutPtr) => {
        const inView = new DataView(buffers.get(dataInPtr)!.buffer)
        const len = inView.getUint32(0, true)
        const cipher = buffers.get(Number(inView.getBigUint64(8, true)) as Pointer)!.subarray(0, len)
        const plain = new Uint8Array(cipher.map((b) => b ^ 0x33))
        const outView = new DataView(buffers.get(dataOutPtr)!.buffer)
        outView.setUint32(0, plain.byteLength, true)
        outView.setBigUint64(8, alloc(plain), true)
        return 1
      },
      convertStringSecurityDescriptorToSecurityDescriptorW: (_sddl, _rev, sdOutPtr) => {
        new DataView(buffers.get(sdOutPtr)!.buffer).setBigUint64(0, alloc(new Uint8Array(8)), true)
        return 1
      },
      convertSecurityDescriptorToStringSecurityDescriptorW: () => 0,
      getSecurityDescriptorDacl: (_sd, presentOutPtr, daclOutPtr) => {
        new DataView(buffers.get(presentOutPtr)!.buffer).setInt32(0, 1, true)
        new DataView(buffers.get(daclOutPtr)!.buffer).setBigUint64(0, alloc(new Uint8Array(8)), true)
        return 1
      },
      setNamedSecurityInfoW: () => {
        aclAppliedCount += 1
        return 0
      },
      getNamedSecurityInfoW: () => 0,
      readBytes: (address, length) => memory.get(BigInt(address))!.subarray(0, length).slice(),
      readUtf16Z: () => "",
      bufferPointer: (buffer) => {
        const p = ptr(buffer)
        buffers.set(p, buffer)
        return p
      },
    }
    try {
      const file = join(secretsDir(root), "provider-win")
      writeProtectedSecret(file, "sk-win-dpapi-secret", { platform: "win32", win32: mockWin32 })
      const raw = readFileSync(file, "utf8")
      expect(raw.startsWith(DPAPI_ENVELOPE_PREFIX)).toBe(true)
      expect(raw).not.toContain("sk-win-dpapi-secret")
      expect(aclAppliedCount).toBeGreaterThanOrEqual(2)
      const decoded = readProtectedFile(
        file,
        () => ({ kind: "ok", text: raw, mode: 0o666, aclProtected: true }),
        { platform: "win32", win32: mockWin32 },
      )
      expect(Result.isSuccess(decoded) && Redacted.value(decoded.success)).toBe("sk-win-dpapi-secret")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
