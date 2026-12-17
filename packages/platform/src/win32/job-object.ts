import { isNullHandle, loadWin32Bindings, type Win32Bindings, type Win32Handle } from "./bindings.ts"

/** Win32 constants for Job Object extended limits. */
export const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS = 9
export const JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x0000_0100
export const JOB_OBJECT_LIMIT_JOB_MEMORY = 0x0000_0200
export const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x0000_2000

/** PROCESS_SET_QUOTA | PROCESS_TERMINATE */
export const PROCESS_ASSIGN_JOB_ACCESS = 0x0000_0100 | 0x0000_0001

/** Size of JOBOBJECT_EXTENDED_LIMIT_INFORMATION on 64-bit Windows (144 bytes). */
const EXTENDED_LIMIT_INFO_SIZE = 144
/** Offset of BasicLimitInformation.LimitFlags (DWORD) inside JOBOBJECT_EXTENDED_LIMIT_INFORMATION. */
const LIMIT_FLAGS_OFFSET = 16
/** Offset of ProcessMemoryLimit (SIZE_T, u64) inside JOBOBJECT_EXTENDED_LIMIT_INFORMATION. */
const PROCESS_MEMORY_LIMIT_OFFSET = 112
/** Offset of JobMemoryLimit (SIZE_T, u64) inside JOBOBJECT_EXTENDED_LIMIT_INFORMATION. */
const JOB_MEMORY_LIMIT_OFFSET = 120

export interface JobObjectOptions {
  /** Optional per-process and aggregate job memory ceiling in bytes. */
  readonly memoryLimitBytes?: number
}

/**
 * Manages a Win32 Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
 * and optional memory ceilings so spawned child trees terminate deterministically.
 */
export class Win32JobObject {
  private closed = false

  private constructor(
    private readonly handle: Win32Handle,
    private readonly bindings: Win32Bindings,
  ) {}

  static create(options: JobObjectOptions = {}, bindings: Win32Bindings = loadWin32Bindings()): Win32JobObject {
    if (
      options.memoryLimitBytes !== undefined &&
      (!Number.isInteger(options.memoryLimitBytes) || options.memoryLimitBytes <= 0)
    ) {
      throw new Error("Win32JobObject memoryLimitBytes must be a positive integer")
    }
    const handle = bindings.createJobObjectW(null, null)
    if (isNullHandle(handle)) {
      throw new Error(`CreateJobObjectW failed (error ${bindings.getLastError()})`)
    }
    const info = new Uint8Array(EXTENDED_LIMIT_INFO_SIZE)
    const view = new DataView(info.buffer)
    let flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (options.memoryLimitBytes !== undefined) {
      flags |= JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_JOB_MEMORY
      const limit = BigInt(options.memoryLimitBytes)
      view.setBigUint64(PROCESS_MEMORY_LIMIT_OFFSET, limit, true)
      view.setBigUint64(JOB_MEMORY_LIMIT_OFFSET, limit, true)
    }
    view.setUint32(LIMIT_FLAGS_OFFSET, flags, true)
    const ok = bindings.setInformationJobObject(
      handle,
      JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
      bindings.bufferPointer(info),
      info.byteLength,
    )
    if (ok === 0) {
      const error = bindings.getLastError()
      bindings.closeHandle(handle)
      throw new Error(`SetInformationJobObject failed (error ${error})`)
    }
    return new Win32JobObject(handle, bindings)
  }

  /** Attaches process `pid` to this Job Object. */
  assignProcess(pid: number): void {
    if (this.closed) throw new Error("Win32JobObject is already closed")
    if (!Number.isInteger(pid) || pid <= 0) throw new Error(`invalid process id: ${pid}`)
    const proc = this.bindings.openProcess(PROCESS_ASSIGN_JOB_ACCESS, 0, pid)
    if (isNullHandle(proc)) {
      throw new Error(`OpenProcess(${pid}) failed (error ${this.bindings.getLastError()})`)
    }
    try {
      const ok = this.bindings.assignProcessToJobObject(this.handle, proc)
      if (ok === 0) {
        throw new Error(`AssignProcessToJobObject(${pid}) failed (error ${this.bindings.getLastError()})`)
      }
    } finally {
      this.bindings.closeHandle(proc)
    }
  }

  /** Terminates every process currently assigned to this Job Object. */
  terminate(exitCode = 1): boolean {
    if (this.closed) return false
    return this.bindings.terminateJobObject(this.handle, exitCode) !== 0
  }

  /** Closes the Job Object handle; because KILL_ON_JOB_CLOSE is set, remaining processes terminate. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.bindings.closeHandle(this.handle)
  }

  get isClosed(): boolean {
    return this.closed
  }
}
