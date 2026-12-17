import { encodeUtf16Z, isNullHandle, loadWin32Bindings, type Win32Bindings } from "./bindings.ts"

const SDDL_REVISION_1 = 1
const SE_FILE_OBJECT = 1
const OWNER_SECURITY_INFORMATION = 0x0000_0001
const DACL_SECURITY_INFORMATION = 0x0000_0004
const PROTECTED_DACL_SECURITY_INFORMATION = 0x8000_0000
const ERROR_SUCCESS = 0

/** Protected DACL granting full control exclusively to the object owner. */
export const OWNER_ONLY_SDDL = "D:P(A;;FA;;;OW)"

/**
 * Parses an SDDL string containing `O:<owner>` and `D:...` and verifies that:
 * 1. The DACL is protected (`P` flag prevents inherited permissive ACEs).
 * 2. Every Allow ACE targets only the file owner SID (`O:`), `OW`, or `SY` (SYSTEM).
 * 3. No Allow ACE grants access to Everyone (`WD`), Users (`BU`), Authenticated Users (`AU`), or any other principal.
 */
export const isOwnerOnlySddl = (sddl: string): boolean => {
  const ownerMatch = /O:([A-Za-z0-9-]+?)(?=[GDS]:|$)/.exec(sddl)
  const ownerSid = ownerMatch?.[1]?.trim() ?? null
  const daclMatch = /D:([A-Za-z]*)((?:\([^)]*\))*)/.exec(sddl)
  if (daclMatch === null) return false
  const flags = daclMatch[1] ?? ""
  const acesRaw = daclMatch[2] ?? ""
  if (!flags.includes("P")) return false

  const aceMatches = [...acesRaw.matchAll(/\(([^)]*)\)/g)]
  if (aceMatches.length === 0) return false

  const allowedTrustees = new Set<string>(["OW", "SY"])
  if (ownerSid !== null && ownerSid.length > 0) allowedTrustees.add(ownerSid)

  let hasOwnerAllow = false
  for (const match of aceMatches) {
    const fields = match[1]!.split(";")
    if (fields.length < 6) return false
    const aceType = fields[0]!
    const trustee = fields[5]!
    if (aceType === "D" || aceType === "OD") continue
    if (aceType !== "A" && aceType !== "OA") return false
    if (!allowedTrustees.has(trustee)) return false
    if (trustee === "OW" || (ownerSid !== null && trustee === ownerSid)) hasOwnerAllow = true
  }
  return hasOwnerAllow
}

/** Applies a protected owner-only NTFS DACL (`D:P(A;;FA;;;OW)`) to `path`. */
export const setOwnerOnlyDacl = (path: string, bindings: Win32Bindings = loadWin32Bindings()): void => {
  const sddlBytes = encodeUtf16Z(OWNER_ONLY_SDDL)
  const sdOut = new Uint8Array(8)
  const ok = bindings.convertStringSecurityDescriptorToSecurityDescriptorW(
    bindings.bufferPointer(sddlBytes),
    SDDL_REVISION_1,
    bindings.bufferPointer(sdOut),
    null,
  )
  if (ok === 0) {
    throw new Error(`ConvertStringSecurityDescriptorToSecurityDescriptorW failed (error ${bindings.getLastError()})`)
  }
  const sdHandle = new DataView(sdOut.buffer).getBigUint64(0, true)
  if (isNullHandle(sdHandle)) {
    throw new Error("ConvertStringSecurityDescriptorToSecurityDescriptorW returned null descriptor")
  }
  try {
    const daclPresent = new Uint8Array(4)
    const daclOut = new Uint8Array(8)
    const daclDefaulted = new Uint8Array(4)
    const gotDacl = bindings.getSecurityDescriptorDacl(
      sdHandle,
      bindings.bufferPointer(daclPresent),
      bindings.bufferPointer(daclOut),
      bindings.bufferPointer(daclDefaulted),
    )
    if (gotDacl === 0 || new DataView(daclPresent.buffer).getInt32(0, true) === 0) {
      throw new Error(`GetSecurityDescriptorDacl failed (error ${bindings.getLastError()})`)
    }
    const daclHandle = new DataView(daclOut.buffer).getBigUint64(0, true)
    const pathBytes = encodeUtf16Z(path)
    const status = bindings.setNamedSecurityInfoW(
      bindings.bufferPointer(pathBytes),
      SE_FILE_OBJECT,
      DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
      null,
      null,
      daclHandle,
      null,
    )
    if (status !== ERROR_SUCCESS) {
      throw new Error(`SetNamedSecurityInfoW failed (error ${status})`)
    }
  } finally {
    bindings.localFree(sdHandle)
  }
}

/** Returns whether `path` has a protected owner-only NTFS DACL with no non-owner allow ACEs. */
export const verifyOwnerOnlyDacl = (path: string, bindings: Win32Bindings = loadWin32Bindings()): boolean => {
  const pathBytes = encodeUtf16Z(path)
  const sdOut = new Uint8Array(8)
  const info = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION
  const status = bindings.getNamedSecurityInfoW(
    bindings.bufferPointer(pathBytes),
    SE_FILE_OBJECT,
    info,
    null,
    null,
    null,
    null,
    bindings.bufferPointer(sdOut),
  )
  if (status !== ERROR_SUCCESS) return false
  const sdHandle = new DataView(sdOut.buffer).getBigUint64(0, true)
  if (isNullHandle(sdHandle)) return false
  try {
    const strOut = new Uint8Array(8)
    const ok = bindings.convertSecurityDescriptorToStringSecurityDescriptorW(
      sdHandle,
      SDDL_REVISION_1,
      info,
      bindings.bufferPointer(strOut),
      null,
    )
    if (ok === 0) return false
    const strHandle = new DataView(strOut.buffer).getBigUint64(0, true)
    if (isNullHandle(strHandle)) return false
    try {
      const sddl = bindings.readUtf16Z(strHandle)
      return isOwnerOnlySddl(sddl)
    } finally {
      bindings.localFree(strHandle)
    }
  } finally {
    bindings.localFree(sdHandle)
  }
}
