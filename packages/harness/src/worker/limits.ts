import { readFile } from "node:fs/promises"

export interface WorkerCommand {
  readonly executable: string
  readonly args: ReadonlyArray<string>
}

/** Reads one soft limit from `/proc/self/limits`. */
export const softLimit = async (label: string): Promise<number | null> => {
  const text = await readFile("/proc/self/limits", "utf8")
  const line = text.split("\n").find((candidate) => candidate.startsWith(label))
  if (line === undefined) return null
  const fields = line.slice(label.length).trim().split(/\s+/)
  const value = fields[0]
  if (value === undefined || value === "unlimited") return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/** Fails closed unless the process runs under limits no weaker than requested. */
export const verifyWorkerLimits = async (
  limits: {
    readonly dataBytes: number
    readonly stackBytes: number
    readonly cpuSeconds: number
  },
  platform: NodeJS.Platform = process.platform,
) => {
  if (
    typeof limits !== "object" ||
    limits === null ||
    !Number.isInteger(limits.dataBytes) ||
    limits.dataBytes <= 0 ||
    !Number.isInteger(limits.stackBytes) ||
    limits.stackBytes <= 0 ||
    !Number.isInteger(limits.cpuSeconds) ||
    limits.cpuSeconds <= 0
  ) {
    throw new Error("worker received invalid resource limit specification")
  }
  // Linux verifies kernel-enforced prlimit ceilings via /proc/self/limits.
  // macOS enforces ulimit + wall-clock/output caps; Windows enforces Win32 Job Object memory ceiling + wall-clock/output caps.
  if (platform !== "linux") return
  const data = await softLimit("Max data size")
  const stack = await softLimit("Max stack size")
  const cpu = await softLimit("Max cpu time")
  if (data === null || data > limits.dataBytes) throw new Error("worker has no valid RLIMIT_DATA ceiling")
  if (stack === null || stack > limits.stackBytes) throw new Error("worker has no valid RLIMIT_STACK ceiling")
  if (cpu === null || cpu > limits.cpuSeconds) throw new Error("worker has no valid RLIMIT_CPU ceiling")
}
