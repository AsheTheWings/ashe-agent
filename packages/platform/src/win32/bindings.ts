import { dlopen, FFIType, ptr, toArrayBuffer, type Pointer } from "bun:ffi"

/** Opaque Win32 handle (HANDLE / HLOCAL / PSECURITY_DESCRIPTOR). */
export type Win32Handle = number | bigint

/** Injectable Win32 FFI surface covering kernel32, crypt32, and advapi32. */
export interface Win32Bindings {
  readonly createJobObjectW: (securityAttributes: Pointer | null, name: Pointer | null) => Win32Handle
  readonly setInformationJobObject: (
    job: Win32Handle,
    infoClass: number,
    info: Pointer,
    infoLength: number,
  ) => number
  readonly openProcess: (desiredAccess: number, inheritHandle: number, processId: number) => Win32Handle
  readonly assignProcessToJobObject: (job: Win32Handle, process: Win32Handle) => number
  readonly terminateJobObject: (job: Win32Handle, exitCode: number) => number
  readonly closeHandle: (handle: Win32Handle) => number
  readonly localFree: (handle: Win32Handle) => Win32Handle
  readonly getLastError: () => number
  readonly cryptProtectData: (
    dataIn: Pointer,
    description: Pointer | null,
    optionalEntropy: Pointer | null,
    reserved: Pointer | null,
    promptStruct: Pointer | null,
    flags: number,
    dataOut: Pointer,
  ) => number
  readonly cryptUnprotectData: (
    dataIn: Pointer,
    descriptionOut: Pointer | null,
    optionalEntropy: Pointer | null,
    reserved: Pointer | null,
    promptStruct: Pointer | null,
    flags: number,
    dataOut: Pointer,
  ) => number
  readonly convertStringSecurityDescriptorToSecurityDescriptorW: (
    sddl: Pointer,
    revision: number,
    securityDescriptorOut: Pointer,
    securityDescriptorSizeOut: Pointer | null,
  ) => number
  readonly convertSecurityDescriptorToStringSecurityDescriptorW: (
    securityDescriptor: Win32Handle,
    revision: number,
    securityInformation: number,
    stringSecurityDescriptorOut: Pointer,
    stringSecurityDescriptorLenOut: Pointer | null,
  ) => number
  readonly getSecurityDescriptorDacl: (
    securityDescriptor: Win32Handle,
    daclPresentOut: Pointer,
    daclOut: Pointer,
    daclDefaultedOut: Pointer,
  ) => number
  readonly setNamedSecurityInfoW: (
    objectName: Pointer,
    objectType: number,
    securityInfo: number,
    owner: Pointer | null,
    group: Pointer | null,
    dacl: Win32Handle,
    sacl: Pointer | null,
  ) => number
  readonly getNamedSecurityInfoW: (
    objectName: Pointer,
    objectType: number,
    securityInfo: number,
    ownerOut: Pointer | null,
    groupOut: Pointer | null,
    daclOut: Pointer | null,
    saclOut: Pointer | null,
    securityDescriptorOut: Pointer,
  ) => number
  readonly readBytes: (address: Win32Handle, length: number) => Uint8Array
  readonly readUtf16Z: (address: Win32Handle) => string
  readonly bufferPointer: (buffer: Uint8Array) => Pointer
}

export const isNullHandle = (handle: Win32Handle): boolean => handle === 0 || handle === 0n

/** Encodes a JS string as null-terminated UTF-16LE bytes for Win32 `*W` APIs. */
export const encodeUtf16Z = (value: string): Uint8Array => {
  const bytes = new Uint8Array((value.length + 1) * 2)
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < value.length; i += 1) {
    view.setUint16(i * 2, value.charCodeAt(i), true)
  }
  view.setUint16(value.length * 2, 0, true)
  return bytes
}

let cachedBindings: Win32Bindings | null = null

/**
 * Lazily loads `kernel32.dll`, `crypt32.dll`, and `advapi32.dll` via `bun:ffi`.
 * Throws immediately on non-Windows platforms.
 */
export const loadWin32Bindings = (): Win32Bindings => {
  if (process.platform !== "win32") {
    throw new Error(`Win32 FFI bindings are only available on win32 (current platform: ${process.platform})`)
  }
  if (cachedBindings !== null) return cachedBindings

  const kernel32 = dlopen("kernel32.dll", {
    CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
    SetInformationJobObject: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
    AssignProcessToJobObject: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    TerminateJobObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    LocalFree: { args: [FFIType.ptr], returns: FFIType.ptr },
    GetLastError: { args: [], returns: FFIType.u32 },
  })

  const crypt32 = dlopen("crypt32.dll", {
    CryptProtectData: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr],
      returns: FFIType.i32,
    },
    CryptUnprotectData: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr],
      returns: FFIType.i32,
    },
  })

  const advapi32 = dlopen("advapi32.dll", {
    ConvertStringSecurityDescriptorToSecurityDescriptorW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    ConvertSecurityDescriptorToStringSecurityDescriptorW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    GetSecurityDescriptorDacl: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    SetNamedSecurityInfoW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.u32,
    },
    GetNamedSecurityInfoW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.u32,
    },
  })

  const toPointer = (value: Win32Handle): Pointer => Number(value) as Pointer

  cachedBindings = {
    createJobObjectW: (sa, name) => kernel32.symbols.CreateJobObjectW(sa, name) ?? 0,
    setInformationJobObject: (job, cls, info, len) =>
      kernel32.symbols.SetInformationJobObject(toPointer(job), cls, info, len),
    openProcess: (access, inherit, pid) => kernel32.symbols.OpenProcess(access, inherit, pid) ?? 0,
    assignProcessToJobObject: (job, proc) =>
      kernel32.symbols.AssignProcessToJobObject(toPointer(job), toPointer(proc)),
    terminateJobObject: (job, code) => kernel32.symbols.TerminateJobObject(toPointer(job), code),
    closeHandle: (handle) => kernel32.symbols.CloseHandle(toPointer(handle)),
    localFree: (handle) => kernel32.symbols.LocalFree(toPointer(handle)) ?? 0,
    getLastError: () => kernel32.symbols.GetLastError(),
    cryptProtectData: (dataIn, desc, entropy, reserved, prompt, flags, dataOut) =>
      crypt32.symbols.CryptProtectData(dataIn, desc, entropy, reserved, prompt, flags, dataOut),
    cryptUnprotectData: (dataIn, desc, entropy, reserved, prompt, flags, dataOut) =>
      crypt32.symbols.CryptUnprotectData(dataIn, desc, entropy, reserved, prompt, flags, dataOut),
    convertStringSecurityDescriptorToSecurityDescriptorW: (sddl, rev, sdOut, sizeOut) =>
      advapi32.symbols.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, rev, sdOut, sizeOut),
    convertSecurityDescriptorToStringSecurityDescriptorW: (sd, rev, info, strOut, lenOut) =>
      advapi32.symbols.ConvertSecurityDescriptorToStringSecurityDescriptorW(toPointer(sd), rev, info, strOut, lenOut),
    getSecurityDescriptorDacl: (sd, presentOut, daclOut, defaultedOut) =>
      advapi32.symbols.GetSecurityDescriptorDacl(toPointer(sd), presentOut, daclOut, defaultedOut),
    setNamedSecurityInfoW: (name, objType, info, owner, group, dacl, sacl) =>
      advapi32.symbols.SetNamedSecurityInfoW(name, objType, info, owner, group, toPointer(dacl), sacl),
    getNamedSecurityInfoW: (name, objType, info, ownerOut, groupOut, daclOut, saclOut, sdOut) =>
      advapi32.symbols.GetNamedSecurityInfoW(name, objType, info, ownerOut, groupOut, daclOut, saclOut, sdOut),
    readBytes: (address, length) => new Uint8Array(toArrayBuffer(toPointer(address), 0, length)).slice(),
    readUtf16Z: (address) => {
      const buf = new Uint16Array(toArrayBuffer(toPointer(address), 0, 65_536))
      let end = 0
      while (end < buf.length && buf[end] !== 0) end += 1
      return String.fromCharCode(...buf.subarray(0, end))
    },
    bufferPointer: (buffer) => ptr(buffer),
  }
  return cachedBindings
}
