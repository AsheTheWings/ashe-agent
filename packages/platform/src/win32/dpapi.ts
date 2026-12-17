import { isNullHandle, loadWin32Bindings, type Win32Bindings } from "./bindings.ts"

/** Prevents DPAPI from showing interactive Windows UI dialogs. */
export const CRYPTPROTECT_UI_FORBIDDEN = 0x01

/** Size of DATA_BLOB on 64-bit Windows: { DWORD cbData; [4-byte pad]; BYTE* pbData } = 16 bytes. */
const DATA_BLOB_SIZE = 16
const PB_DATA_OFFSET = 8

const makeInputBlob = (data: Uint8Array, bindings: Win32Bindings): { blob: Uint8Array; backing: Uint8Array } => {
  const backing = data.byteLength === 0 ? new Uint8Array(1) : data
  const blob = new Uint8Array(DATA_BLOB_SIZE)
  const view = new DataView(blob.buffer)
  view.setUint32(0, data.byteLength, true)
  view.setBigUint64(PB_DATA_OFFSET, BigInt(bindings.bufferPointer(backing)), true)
  return { blob, backing }
}

const readAndFreeOutputBlob = (outBlob: Uint8Array, bindings: Win32Bindings): Uint8Array => {
  const view = new DataView(outBlob.buffer)
  const length = view.getUint32(0, true)
  const address = view.getBigUint64(PB_DATA_OFFSET, true)
  if (isNullHandle(address)) {
    return new Uint8Array(0)
  }
  try {
    return length === 0 ? new Uint8Array(0) : bindings.readBytes(address, length)
  } finally {
    bindings.localFree(address)
  }
}

/** Encrypts `plaintext` for the current Windows user account via DPAPI (`CRYPTPROTECT_UI_FORBIDDEN`). */
export const dpapiProtect = (plaintext: Uint8Array, bindings: Win32Bindings = loadWin32Bindings()): Uint8Array => {
  const { blob: inputBlob, backing } = makeInputBlob(plaintext, bindings)
  const outputBlob = new Uint8Array(DATA_BLOB_SIZE)
  void backing
  const ok = bindings.cryptProtectData(
    bindings.bufferPointer(inputBlob),
    null,
    null,
    null,
    null,
    CRYPTPROTECT_UI_FORBIDDEN,
    bindings.bufferPointer(outputBlob),
  )
  if (ok === 0) {
    throw new Error(`CryptProtectData failed (error ${bindings.getLastError()})`)
  }
  return readAndFreeOutputBlob(outputBlob, bindings)
}

/** Decrypts a Windows DPAPI ciphertext blob (`CRYPTPROTECT_UI_FORBIDDEN`). */
export const dpapiUnprotect = (ciphertext: Uint8Array, bindings: Win32Bindings = loadWin32Bindings()): Uint8Array => {
  if (ciphertext.byteLength === 0) {
    throw new Error("CryptUnprotectData received empty ciphertext")
  }
  const { blob: inputBlob, backing } = makeInputBlob(ciphertext, bindings)
  const outputBlob = new Uint8Array(DATA_BLOB_SIZE)
  void backing
  const ok = bindings.cryptUnprotectData(
    bindings.bufferPointer(inputBlob),
    null,
    null,
    null,
    null,
    CRYPTPROTECT_UI_FORBIDDEN,
    bindings.bufferPointer(outputBlob),
  )
  if (ok === 0) {
    throw new Error(`CryptUnprotectData failed (error ${bindings.getLastError()})`)
  }
  return readAndFreeOutputBlob(outputBlob, bindings)
}
