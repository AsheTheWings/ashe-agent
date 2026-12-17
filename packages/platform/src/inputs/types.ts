import { posix, win32 } from "node:path"
import type { Schema } from "effect"
import type { Profile } from "./shapes.ts"

/** App-scoped platform directories that path defaults are built from. */
export interface Dirs {
  readonly home: string
  readonly configHome: string
  readonly stateHome: string
  readonly cacheHome: string
  readonly asheAgentHome?: string | null
}

interface Base<S extends Schema.Top, P extends string = string> {
  readonly description: string
  readonly schema: S
  readonly processes: ReadonlyArray<P>
}

/** A value an operator chooses; it may be set by every layer it allows. */
export interface ConfigurationInput<S extends Schema.Top, P extends string = string> extends Base<S, P> {
  readonly class: "configuration"
  /** The process input naming this input. */
  readonly env: string
  /** `json` inputs carry JSON in process input; `string` inputs carry raw text. */
  readonly codec: "string" | "json"
  /** Whether the config file may set it. */
  readonly configFile: boolean
  readonly defaults: { readonly [Pr in Profile]?: (dirs: Dirs) => S["Type"] }
}

/** A value that grants access; it is read only from the file another input names. */
export interface ProtectedInput<S extends Schema.Top, P extends string = string> extends Base<S, P> {
  readonly class: "protected"
  /** Key of the configuration input that holds this value's file path. */
  readonly file: string
}

export type Input<P extends string = string> =
  | ConfigurationInput<Schema.Top, P>
  | ProtectedInput<Schema.Top, P>

export type InputCatalog<P extends string = string> = Readonly<Record<string, Input<P>>>

const isWindowsRoot = (root: string): boolean => /^[A-Za-z]:[\\/]/.test(root) || root.startsWith("\\\\")

export const joinDir = (root: string, ...parts: ReadonlyArray<string>): string =>
  isWindowsRoot(root) ? win32.join(root, ...parts) : posix.join(root, ...parts)

export const trimRoot = (root: string) => {
  if (root === "/") return ""
  if (/^[A-Za-z]:[\\/]+$/.test(root)) return root.slice(0, 3)
  return root.replace(/[\\/]+$/, "")
}

export const scoped = (dirs: Dirs, insideHome: string, defaultPath: string) =>
  dirs.asheAgentHome ? joinDir(dirs.asheAgentHome, ...insideHome.split("/")) : defaultPath

export const configuration = <S extends Schema.Top, P extends string = string>(
  input: Omit<ConfigurationInput<S, P>, "class" | "configFile"> & { readonly configFile?: boolean },
): ConfigurationInput<S, P> => ({ class: "configuration", configFile: true, ...input })

export const both = <A>(value: (dirs: Dirs) => A) => ({ development: value, production: value })
