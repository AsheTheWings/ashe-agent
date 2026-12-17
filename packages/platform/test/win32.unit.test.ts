import { describe, expect, test } from "bun:test"
import { ptr, type Pointer } from "bun:ffi"
import {
  CRYPTPROTECT_UI_FORBIDDEN,
  dpapiProtect,
  dpapiUnprotect,
  isOwnerOnlySddl,
  JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
  JOB_OBJECT_LIMIT_JOB_MEMORY,
  JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
  JOB_OBJECT_LIMIT_PROCESS_MEMORY,
  setOwnerOnlyDacl,
  verifyOwnerOnlyDacl,
  Win32JobObject,
  type Win32Bindings,
  type Win32Handle,
} from "../src/win32/index.ts"

const createMockBindings = () => {
  const memory = new Map<bigint, Uint8Array>()
  const freed: Array<Win32Handle> = []
  const closed: Array<Win32Handle> = []
  const buffers = new Map<Pointer, Uint8Array>()
  let nextHandle = 1000n
  let lastFlags = 0
  let lastInfoClass = 0
  let lastMemLimit = 0n
  let lastDpapiFlags = 0
  let sddlToReturn = "O:S-1-5-21-100-1001D:P(A;;FA;;;S-1-5-21-100-1001)"
  let failNext: string | null = null

  const alloc = (bytes: Uint8Array): bigint => {
    const addr = nextHandle
    nextHandle += 64n
    memory.set(addr, bytes)
    return addr
  }

  const bindings: Win32Bindings = {
    createJobObjectW: () => (failNext === "createJob" ? 0n : alloc(new Uint8Array(8))),
    setInformationJobObject: (_job, infoClass, infoPtr, len) => {
      lastInfoClass = infoClass
      const buf = buffers.get(infoPtr)
      if (buf && len >= 144) {
        const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
        lastFlags = view.getUint32(16, true)
        lastMemLimit = view.getBigUint64(112, true)
      }
      return failNext === "setInfo" ? 0 : 1
    },
    openProcess: () => (failNext === "openProc" ? 0n : alloc(new Uint8Array(8))),
    assignProcessToJobObject: () => (failNext === "assign" ? 0 : 1),
    terminateJobObject: () => 1,
    closeHandle: (handle) => {
      closed.push(handle)
      return 1
    },
    localFree: (handle) => {
      freed.push(handle)
      return 0n
    },
    getLastError: () => 5,
    cryptProtectData: (dataInPtr, _d, _e, _r, _p, flags, dataOutPtr) => {
      lastDpapiFlags = flags
      if (failNext === "protect") return 0
      const inBlob = buffers.get(dataInPtr)!
      const inView = new DataView(inBlob.buffer)
      const len = inView.getUint32(0, true)
      const inDataPtr = Number(inView.getBigUint64(8, true)) as Pointer
      const plain = buffers.get(inDataPtr)!.subarray(0, len)
      const cipher = new Uint8Array(plain.map((b) => b ^ 0x5a))
      const addr = alloc(cipher)
      const outBlob = buffers.get(dataOutPtr)!
      const outView = new DataView(outBlob.buffer)
      outView.setUint32(0, cipher.byteLength, true)
      outView.setBigUint64(8, addr, true)
      return 1
    },
    cryptUnprotectData: (dataInPtr, _d, _e, _r, _p, flags, dataOutPtr) => {
      lastDpapiFlags = flags
      if (failNext === "unprotect") return 0
      const inBlob = buffers.get(dataInPtr)!
      const inView = new DataView(inBlob.buffer)
      const len = inView.getUint32(0, true)
      const inDataPtr = Number(inView.getBigUint64(8, true)) as Pointer
      const cipher = buffers.get(inDataPtr)!.subarray(0, len)
      const plain = new Uint8Array(cipher.map((b) => b ^ 0x5a))
      const addr = alloc(plain)
      const outBlob = buffers.get(dataOutPtr)!
      const outView = new DataView(outBlob.buffer)
      outView.setUint32(0, plain.byteLength, true)
      outView.setBigUint64(8, addr, true)
      return 1
    },
    convertStringSecurityDescriptorToSecurityDescriptorW: (_sddl, _rev, sdOutPtr) => {
      if (failNext === "sddlToSd") return 0
      const sd = alloc(new Uint8Array(8))
      new DataView(buffers.get(sdOutPtr)!.buffer).setBigUint64(0, sd, true)
      return 1
    },
    convertSecurityDescriptorToStringSecurityDescriptorW: (_sd, _rev, _info, strOutPtr) => {
      if (failNext === "sdToSddl") return 0
      const strAddr = alloc(new TextEncoder().encode(sddlToReturn))
      new DataView(buffers.get(strOutPtr)!.buffer).setBigUint64(0, strAddr, true)
      return 1
    },
    getSecurityDescriptorDacl: (_sd, presentOutPtr, daclOutPtr) => {
      if (failNext === "getDacl") return 0
      new DataView(buffers.get(presentOutPtr)!.buffer).setInt32(0, 1, true)
      new DataView(buffers.get(daclOutPtr)!.buffer).setBigUint64(0, alloc(new Uint8Array(8)), true)
      return 1
    },
    setNamedSecurityInfoW: () => (failNext === "setAcl" ? 5 : 0),
    getNamedSecurityInfoW: (_name, _t, _i, _o, _g, _d, _s, sdOutPtr) => {
      if (failNext === "getAcl") return 5
      const sd = alloc(new Uint8Array(8))
      new DataView(buffers.get(sdOutPtr)!.buffer).setBigUint64(0, sd, true)
      return 0
    },
    readBytes: (address, length) => memory.get(BigInt(address))!.subarray(0, length).slice(),
    readUtf16Z: (address) => new TextDecoder().decode(memory.get(BigInt(address))!),
    bufferPointer: (buffer) => {
      const p = ptr(buffer)
      buffers.set(p, buffer)
      return p
    },
  }

  return {
    bindings,
    freed,
    closed,
    setFail: (which: string | null) => {
      failNext = which
    },
    setSddl: (sddl: string) => {
      sddlToReturn = sddl
    },
    state: () => ({ lastFlags, lastInfoClass, lastMemLimit, lastDpapiFlags }),
  }
}

describe("Win32JobObject", () => {
  test("configures KILL_ON_JOB_CLOSE and optional memory ceiling and assigns/terminates/closes", () => {
    const mock = createMockBindings()
    const job = Win32JobObject.create({ memoryLimitBytes: 64 * 1024 * 1024 }, mock.bindings)
    expect(mock.state().lastInfoClass).toBe(JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS)
    expect(mock.state().lastFlags).toBe(
      JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_JOB_MEMORY,
    )
    expect(mock.state().lastMemLimit).toBe(BigInt(64 * 1024 * 1024))
    job.assignProcess(4242)
    expect(job.terminate()).toBe(true)
    job.close()
    expect(job.isClosed).toBe(true)
    expect(job.terminate()).toBe(false)
    expect(mock.closed.length).toBe(2) // process handle + job handle
  })

  test("closes job handle when SetInformationJobObject fails", () => {
    const mock = createMockBindings()
    mock.setFail("setInfo")
    expect(() => Win32JobObject.create({}, mock.bindings)).toThrow("SetInformationJobObject failed")
    expect(mock.closed.length).toBe(1)
  })
})

describe("DPAPI protect/unprotect", () => {
  test("round-trips bytes with CRYPTPROTECT_UI_FORBIDDEN and frees native buffers", () => {
    const mock = createMockBindings()
    const plain = new TextEncoder().encode("super-secret-token")
    const cipher = dpapiProtect(plain, mock.bindings)
    expect(mock.state().lastDpapiFlags).toBe(CRYPTPROTECT_UI_FORBIDDEN)
    expect(cipher).not.toEqual(plain)
    const recovered = dpapiUnprotect(cipher, mock.bindings)
    expect(new TextDecoder().decode(recovered)).toBe("super-secret-token")
    expect(mock.freed.length).toBe(2)
  })

  test("fails closed on DPAPI errors and empty ciphertext", () => {
    const mock = createMockBindings()
    mock.setFail("protect")
    expect(() => dpapiProtect(new Uint8Array([1, 2]), mock.bindings)).toThrow("CryptProtectData failed")
    mock.setFail(null)
    expect(() => dpapiUnprotect(new Uint8Array(0), mock.bindings)).toThrow("empty ciphertext")
    mock.setFail("unprotect")
    expect(() => dpapiUnprotect(new Uint8Array([1, 2]), mock.bindings)).toThrow("CryptUnprotectData failed")
  })
})

describe("NTFS DACL enforcement and verification", () => {
  test("setOwnerOnlyDacl and verifyOwnerOnlyDacl accept owner-only SDDL and reject permissive ACEs", () => {
    const mock = createMockBindings()
    setOwnerOnlyDacl("C:\\Users\\alice\\secret", mock.bindings)
    expect(verifyOwnerOnlyDacl("C:\\Users\\alice\\secret", mock.bindings)).toBe(true)

    mock.setSddl("O:S-1-5-21-100-1001D:P(A;;FA;;;S-1-5-21-100-1001)(A;;FR;;;WD)")
    expect(verifyOwnerOnlyDacl("C:\\Users\\alice\\secret", mock.bindings)).toBe(false)

    mock.setSddl("O:S-1-5-21-100-1001D:AI(A;;FA;;;S-1-5-21-100-1001)")
    expect(verifyOwnerOnlyDacl("C:\\Users\\alice\\secret", mock.bindings)).toBe(false)

    mock.setFail("getAcl")
    expect(verifyOwnerOnlyDacl("C:\\Users\\alice\\secret", mock.bindings)).toBe(false)
  })

  test("isOwnerOnlySddl validates owner, OW, and SYSTEM while rejecting Users/Everyone/unprotected DACLs", () => {
    expect(isOwnerOnlySddl("O:S-1-5-21-1-1001D:P(A;;FA;;;S-1-5-21-1-1001)(A;;FA;;;SY)")).toBe(true)
    expect(isOwnerOnlySddl("O:S-1-5-21-1-1001D:P(A;;FA;;;OW)")).toBe(true)
    expect(isOwnerOnlySddl("O:S-1-5-21-1-1001D:(A;;FA;;;OW)")).toBe(false)
    expect(isOwnerOnlySddl("O:S-1-5-21-1-1001D:P(A;;FA;;;OW)(A;;FR;;;BU)")).toBe(false)
  })
})
