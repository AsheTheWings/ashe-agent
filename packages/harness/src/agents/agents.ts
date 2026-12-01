import { UNTITLED_TITLE } from "@ashe-agent/protocol"
import type { Permission, PreferredSettings, Titles } from "../inputs/shapes.ts"
import { displayTitle, readTitleFile, type FileMetadata, type TitleFile } from "./titles.ts"

/** A resolved title template: its key (null for untitled), optional preferredSettings, and permission rules. */
export interface SessionTitle {
  /** The title's key, or null for the synthetic untitled title. */
  readonly key: string | null
  /** Optional preferred model and checkpoint window settings. */
  readonly preferredSettings: PreferredSettings | null
  /** The title's permission rules, layered after the global rules. */
  readonly permission: Permission | null
}

/** The synthetic untitled title: no title file, no preferred settings, and only the global rules. */
export const untitledTitle: SessionTitle = { key: null, preferredSettings: null, permission: null }

/** A title file's state as `titles.list` reports it. */
export type TitleFileState =
  | { readonly state: "present" }
  | { readonly state: "absent" }
  | { readonly state: "refused"; readonly reason: string }

/** A title as `titles.list` reports it. */
export interface TitleListing {
  readonly key: string
  readonly title: string
  readonly description: string | null
  readonly preferredSettings: PreferredSettings | null
  readonly titleFile: TitleFileState
}

/** The configured titles, the default title, and their title files in `titlesDir`. */
export class TitleRegistry {
  constructor(
    private readonly titles: Titles,
    readonly defaultTitle: string | null,
    readonly titlesDir: string,
  ) {}

  /** Whether `key` is a configured title. */
  has(key: string) {
    return key !== UNTITLED_TITLE && Object.hasOwn(this.titles, key)
  }

  /**
   * The title a new session runs with: `key`, else the default title, else
   * untitled; null for a key that is no configured title.
   */
  resolve(key: string | null): SessionTitle | null {
    const chosen = key ?? this.defaultTitle
    if (chosen === null) return untitledTitle
    if (!this.has(chosen)) return null
    const entry = this.titles[chosen]!
    return {
      key: chosen,
      preferredSettings: entry.preferredSettings ?? null,
      permission: entry.permission ?? null,
    }
  }

  /** The title file of `key`, read now, or unchanged when its metadata equals `unchangedFrom`. */
  titleFile(key: string, unchangedFrom?: FileMetadata): TitleFile {
    return readTitleFile(this.titlesDir, key, unchangedFrom)
  }

  /** Every configured title with its display title, title-file description and state, and preferredSettings. */
  list(): ReadonlyArray<TitleListing> {
    return Object.entries(this.titles)
      .filter(([key]) => key !== UNTITLED_TITLE)
      .map(([key, entry]) => {
        const file = this.titleFile(key)
        return {
          key,
          title: displayTitle(key),
          description: file.state === "present" ? file.description : null,
          preferredSettings: entry.preferredSettings ?? null,
          titleFile:
            file.state === "refused"
              ? { state: "refused", reason: file.reason }
              : { state: file.state === "absent" ? "absent" : "present" },
        }
      })
  }
}
