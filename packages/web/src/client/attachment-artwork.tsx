import type { CSSProperties } from "react"
import { cn } from "cn"

export type AttachmentArtworkKind =
  | "pdf"
  | "image"
  | "code"
  | "data"
  | "spreadsheet"
  | "document"
  | "presentation"
  | "archive"
  | "audio"
  | "video"
  | "file"

const CODE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "rb",
  "rs",
  "go",
  "java",
  "kt",
  "kts",
  "swift",
  "c",
  "h",
  "cc",
  "cpp",
  "cxx",
  "hpp",
  "cs",
  "php",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "sql",
  "css",
  "scss",
  "sass",
  "less",
  "html",
  "htm",
  "vue",
  "svelte",
  "astro",
  "lua",
  "zig",
  "dart",
  "scala",
  "ex",
  "exs",
  "erl",
  "clj",
  "hs",
  "ml",
  "r",
  "tf",
  "dockerfile",
  "makefile",
])

const DATA_EXTENSIONS = new Set(["json", "jsonc", "jsonl", "yaml", "yml", "toml", "xml", "ini", "env", "graphql", "gql", "proto"])
const SPREADSHEET_EXTENSIONS = new Set(["csv", "tsv", "xls", "xlsx", "ods", "numbers"])
const DOCUMENT_EXTENSIONS = new Set(["md", "markdown", "mdx", "txt", "rtf", "doc", "docx", "odt", "pages", "tex", "log"])
const PRESENTATION_EXTENSIONS = new Set(["ppt", "pptx", "key", "odp"])
const ARCHIVE_EXTENSIONS = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "zst"])
const AUDIO_EXTENSIONS = new Set(["mp3", "wav", "ogg", "flac", "m4a", "aac", "opus", "weba"])
const VIDEO_EXTENSIONS = new Set(["mp4", "mov", "webm", "mkv", "avi", "m4v"])
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif", "avif", "bmp", "svg", "ico", "heic", "heif"])

const extractExtension = (name: string): string => {
  const trimmed = name.trim().toLowerCase()
  const match = /\.([a-z0-9]{1,10})$/.exec(trimmed)
  if (match !== null) return match[1]!
  const base = trimmed.split(/[\\/]/).pop() ?? ""
  if (base === "dockerfile" || base === "makefile") return base
  return ""
}

/** Classifies an attachment by MIME type and filename into a visual artwork archetype. */
export const classifyAttachmentArtwork = (name: string, mediaType: string): AttachmentArtworkKind => {
  const mime = mediaType.trim().toLowerCase().split(";")[0]?.trim() ?? ""
  const ext = extractExtension(name)

  if (mime === "application/pdf" || ext === "pdf") return "pdf"
  if (mime.startsWith("image/") || IMAGE_EXTENSIONS.has(ext)) return "image"
  if (mime.startsWith("audio/") || AUDIO_EXTENSIONS.has(ext)) return "audio"
  // Browsers frequently assign `video/mp2t` (MPEG-2 Transport Stream) to `.ts`/`.mts` TypeScript files.
  if (mime === "video/mp2t" && CODE_EXTENSIONS.has(ext)) return "code"
  if (mime.startsWith("video/") || VIDEO_EXTENSIONS.has(ext)) return "video"
  if (
    mime === "text/csv" ||
    mime === "text/tab-separated-values" ||
    mime === "application/vnd.ms-excel" ||
    mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    mime === "application/vnd.oasis.opendocument.spreadsheet" ||
    SPREADSHEET_EXTENSIONS.has(ext)
  ) {
    return "spreadsheet"
  }
  if (
    mime === "application/vnd.ms-powerpoint" ||
    mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation" ||
    mime === "application/vnd.oasis.opendocument.presentation" ||
    PRESENTATION_EXTENSIONS.has(ext)
  ) {
    return "presentation"
  }
  if (
    mime === "application/zip" ||
    mime === "application/x-zip-compressed" ||
    mime === "application/gzip" ||
    mime === "application/x-tar" ||
    mime === "application/x-7z-compressed" ||
    mime === "application/vnd.rar" ||
    ARCHIVE_EXTENSIONS.has(ext)
  ) {
    return "archive"
  }
  if (
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "text/xml" ||
    mime === "application/x-yaml" ||
    mime === "text/yaml" ||
    mime === "application/toml" ||
    DATA_EXTENSIONS.has(ext)
  ) {
    return "data"
  }
  if (
    mime === "application/javascript" ||
    mime === "text/javascript" ||
    mime === "application/typescript" ||
    mime === "text/x-python" ||
    mime === "text/css" ||
    mime === "text/html" ||
    CODE_EXTENSIONS.has(ext)
  ) {
    return "code"
  }
  if (
    mime === "text/plain" ||
    mime === "text/markdown" ||
    mime === "application/msword" ||
    mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    mime === "application/vnd.oasis.opendocument.text" ||
    mime === "application/rtf" ||
    DOCUMENT_EXTENSIONS.has(ext) ||
    mime.startsWith("text/")
  ) {
    return "document"
  }
  return "file"
}

/** Short uppercase badge text (e.g. PDF, CSV, JSON, TS, FILE) derived from filename or MIME type. */
export const attachmentExtensionLabel = (name: string, mediaType: string): string => {
  const match = /\.([a-zA-Z0-9]{1,6})$/.exec(name.trim())
  if (match !== null) return match[1]!.toUpperCase()
  const subtype = mediaType.split("/")[1]?.split(";")[0]?.trim()
  if (subtype !== undefined && subtype !== "") {
    if (subtype === "plain") return "TXT"
    if (subtype === "vnd.openxmlformats-officedocument.wordprocessingml.document") return "DOCX"
    if (subtype === "vnd.openxmlformats-officedocument.spreadsheetml.sheet") return "XLSX"
    if (subtype === "vnd.openxmlformats-officedocument.presentationml.presentation") return "PPTX"
    return subtype.replace(/^x-/, "").slice(0, 6).toUpperCase()
  }
  return "FILE"
}

/** Maps each attachment kind to a semantic palette token so light, dark, and custom themes stay harmonious. */
export const attachmentAccentVar = (kind: AttachmentArtworkKind): string => {
  switch (kind) {
    case "pdf":
      return "var(--destructive)"
    case "image":
      return "var(--chart-2)"
    case "code":
      return "var(--chart-4)"
    case "data":
      return "var(--chart-3)"
    case "spreadsheet":
      return "var(--chart-5)"
    case "document":
      return "var(--secondary-accent)"
    case "presentation":
      return "var(--chart-1)"
    case "archive":
      return "var(--warning)"
    case "audio":
      return "var(--chart-4)"
    case "video":
      return "var(--chart-1)"
    case "file":
      return "var(--muted-foreground)"
  }
}

export const attachmentWashStyle = (kind: AttachmentArtworkKind): CSSProperties => {
  const accent = attachmentAccentVar(kind)
  return {
    backgroundImage: `linear-gradient(155deg, color-mix(in srgb, ${accent} 14%, var(--card)) 0%, color-mix(in srgb, ${accent} 4%, var(--card)) 62%, var(--card) 100%)`,
  }
}

export const attachmentBadgeStyle = (kind: AttachmentArtworkKind): CSSProperties => {
  const accent = attachmentAccentVar(kind)
  return {
    backgroundColor: `color-mix(in srgb, ${accent} 13%, var(--muted))`,
    color: `color-mix(in srgb, ${accent} 78%, var(--foreground))`,
  }
}

/** Bespoke vector illustration tailored to each attachment type, styled via semantic theme tokens. */
export const AttachmentTypeGraphic = ({
  kind,
  className,
}: {
  readonly kind: AttachmentArtworkKind
  readonly className?: string | undefined
}) => {
  const accent = attachmentAccentVar(kind)
  const shared = {
    viewBox: "0 0 48 48",
    fill: "none",
    "aria-hidden": true as const,
    style: { color: accent },
    className: cn("size-10 shrink-0", className),
  }

  switch (kind) {
    case "pdf":
      return (
        <svg {...shared}>
          <path
            d="M11 6.5A2.5 2.5 0 0 1 13.5 4h15.2a2.5 2.5 0 0 1 1.77.73l6.8 6.8a2.5 2.5 0 0 1 .73 1.77V41.5A2.5 2.5 0 0 1 35.5 44h-22A2.5 2.5 0 0 1 11 41.5v-35Z"
            fill="var(--card)"
            stroke="currentColor"
            strokeOpacity={0.32}
            strokeWidth={1.5}
          />
          <path d="M29.5 4.5V11a1.5 1.5 0 0 0 1.5 1.5h6.5" fill="currentColor" fillOpacity={0.14} />
          <path d="M29.5 4.5V11a1.5 1.5 0 0 0 1.5 1.5h6.5" stroke="currentColor" strokeOpacity={0.32} strokeWidth={1.5} />
          <rect x="15" y="16" width="18" height="10" rx="2" fill="currentColor" fillOpacity={0.16} />
          <path d="M18.5 23.2c1.8-4.2 3.8-4.6 5.2-1.2 1.2 2.9 3.6 2.1 5.8-.3" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" />
          <rect x="15" y="30" width="18" height="2.2" rx="1.1" fill="currentColor" fillOpacity={0.42} />
          <rect x="15" y="34.8" width="12" height="2.2" rx="1.1" fill="currentColor" fillOpacity={0.25} />
        </svg>
      )

    case "image":
      return (
        <svg {...shared}>
          <rect x="5.5" y="9" width="37" height="30" rx="4" fill="var(--card)" stroke="currentColor" strokeOpacity={0.32} strokeWidth={1.5} />
          <rect x="8.5" y="12" width="31" height="24" rx="2.5" fill="currentColor" fillOpacity={0.1} />
          <circle cx="17" cy="19.5" r="3" fill="currentColor" fillOpacity={0.62} />
          <path d="M9.5 34.5 19 24.5l5.5 5.2 4.5-4.2 9.5 9H9.5Z" fill="currentColor" fillOpacity={0.38} />
        </svg>
      )

    case "code":
      return (
        <svg {...shared}>
          <rect x="6" y="8" width="36" height="32" rx="4" fill="var(--card)" stroke="currentColor" strokeOpacity={0.32} strokeWidth={1.5} />
          <path d="M6 15.5h36" stroke="currentColor" strokeOpacity={0.22} strokeWidth={1.25} />
          <circle cx="11" cy="11.8" r="1.2" fill="currentColor" fillOpacity={0.45} />
          <circle cx="15" cy="11.8" r="1.2" fill="currentColor" fillOpacity={0.3} />
          <circle cx="19" cy="11.8" r="1.2" fill="currentColor" fillOpacity={0.2} />
          <path d="m17.5 22.5-4.5 4.2 4.5 4.2" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
          <path d="m30.5 22.5 4.5 4.2-4.5 4.2" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
          <path d="m26 20.5-4 12.4" stroke="currentColor" strokeOpacity={0.7} strokeWidth={1.8} strokeLinecap="round" />
        </svg>
      )

    case "data":
      return (
        <svg {...shared}>
          <rect x="6" y="7.5" width="36" height="33" rx="4" fill="var(--card)" stroke="currentColor" strokeOpacity={0.32} strokeWidth={1.5} />
          <path
            d="M17 15.5c-2 0-2.5 1-2.5 2.5v3.3c0 1.4-.7 2.2-2 2.7 1.3.5 2 1.3 2 2.7V30c0 1.5.5 2.5 2.5 2.5"
            stroke="currentColor"
            strokeWidth={1.9}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M31 15.5c2 0 2.5 1 2.5 2.5v3.3c0 1.4.7 2.2 2 2.7-1.3.5-2 1.3-2 2.7V30c0 1.5-.5 2.5-2.5 2.5"
            stroke="currentColor"
            strokeWidth={1.9}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <rect x="20" y="19" width="8" height="2.4" rx="1.2" fill="currentColor" fillOpacity={0.55} />
          <rect x="20" y="23.5" width="6" height="2.4" rx="1.2" fill="currentColor" fillOpacity={0.35} />
          <rect x="20" y="28" width="8" height="2.4" rx="1.2" fill="currentColor" fillOpacity={0.55} />
        </svg>
      )

    case "spreadsheet":
      return (
        <svg {...shared}>
          <rect x="6" y="8" width="36" height="32" rx="4" fill="var(--card)" stroke="currentColor" strokeOpacity={0.32} strokeWidth={1.5} />
          <path d="M6.75 12a3.25 3.25 0 0 1 3.25-3.25h28a3.25 3.25 0 0 1 3.25 3.25v5.5H6.75V12Z" fill="currentColor" fillOpacity={0.18} />
          <path d="M6 17.5h36M6 25h36M6 32.5h36M18 17.5V40M30 17.5V40" stroke="currentColor" strokeOpacity={0.28} strokeWidth={1.25} />
          <rect x="10" y="12" width="12" height="2.2" rx="1.1" fill="currentColor" fillOpacity={0.75} />
        </svg>
      )

    case "presentation":
      return (
        <svg {...shared}>
          <rect x="5.5" y="9" width="37" height="26" rx="3.5" fill="var(--card)" stroke="currentColor" strokeOpacity={0.32} strokeWidth={1.5} />
          <path d="M24 35v5.5M17.5 40.5h13" stroke="currentColor" strokeOpacity={0.45} strokeWidth={1.7} strokeLinecap="round" />
          <rect x="10.5" y="14" width="15" height="2.5" rx="1.25" fill="currentColor" fillOpacity={0.6} />
          <rect x="10.5" y="24" width="4.5" height="6.5" rx="1" fill="currentColor" fillOpacity={0.3} />
          <rect x="17" y="20.5" width="4.5" height="10" rx="1" fill="currentColor" fillOpacity={0.5} />
          <rect x="23.5" y="17.5" width="4.5" height="13" rx="1" fill="currentColor" fillOpacity={0.75} />
          <circle cx="34.5" cy="24" r="4.2" fill="currentColor" fillOpacity={0.2} stroke="currentColor" strokeOpacity={0.55} strokeWidth={1.4} />
        </svg>
      )

    case "archive":
      return (
        <svg {...shared}>
          <rect x="8" y="8" width="32" height="32" rx="4" fill="var(--card)" stroke="currentColor" strokeOpacity={0.32} strokeWidth={1.5} />
          <rect x="8.75" y="8.75" width="30.5" height="8" rx="3" fill="currentColor" fillOpacity={0.14} />
          <path d="M24 8.5v21" stroke="currentColor" strokeOpacity={0.35} strokeWidth={1.5} strokeDasharray="2.5 2.5" />
          <rect x="20.5" y="23" width="7" height="9" rx="2" fill="currentColor" fillOpacity={0.24} stroke="currentColor" strokeWidth={1.5} />
          <circle cx="24" cy="28" r="1.2" fill="currentColor" />
        </svg>
      )

    case "audio":
      return (
        <svg {...shared}>
          <rect x="6" y="8" width="36" height="32" rx="4" fill="var(--card)" stroke="currentColor" strokeOpacity={0.32} strokeWidth={1.5} />
          <rect x="12" y="21" width="2.8" height="6" rx="1.4" fill="currentColor" fillOpacity={0.4} />
          <rect x="17.2" y="16" width="2.8" height="16" rx="1.4" fill="currentColor" fillOpacity={0.68} />
          <rect x="22.6" y="12.5" width="2.8" height="23" rx="1.4" fill="currentColor" />
          <rect x="28" y="17.5" width="2.8" height="13" rx="1.4" fill="currentColor" fillOpacity={0.7} />
          <rect x="33.2" y="20.5" width="2.8" height="7" rx="1.4" fill="currentColor" fillOpacity={0.42} />
        </svg>
      )

    case "video":
      return (
        <svg {...shared}>
          <rect x="5.5" y="9.5" width="37" height="29" rx="4" fill="var(--card)" stroke="currentColor" strokeOpacity={0.32} strokeWidth={1.5} />
          <rect x="8.5" y="12.5" width="31" height="23" rx="2.5" fill="currentColor" fillOpacity={0.1} />
          <circle cx="24" cy="24" r="7.5" fill="currentColor" fillOpacity={0.22} />
          <path d="M21.8 20.3 28.4 24l-6.6 3.7v-7.4Z" fill="currentColor" />
        </svg>
      )

    case "document":
      return (
        <svg {...shared}>
          <path
            d="M11 6.5A2.5 2.5 0 0 1 13.5 4h15.2a2.5 2.5 0 0 1 1.77.73l6.8 6.8a2.5 2.5 0 0 1 .73 1.77V41.5A2.5 2.5 0 0 1 35.5 44h-22A2.5 2.5 0 0 1 11 41.5v-35Z"
            fill="var(--card)"
            stroke="currentColor"
            strokeOpacity={0.32}
            strokeWidth={1.5}
          />
          <path d="M29.5 4.5V11a1.5 1.5 0 0 0 1.5 1.5h6.5" fill="currentColor" fillOpacity={0.14} />
          <path d="M29.5 4.5V11a1.5 1.5 0 0 0 1.5 1.5h6.5" stroke="currentColor" strokeOpacity={0.32} strokeWidth={1.5} />
          <rect x="15.5" y="16.5" width="12" height="2.6" rx="1.3" fill="currentColor" fillOpacity={0.72} />
          <rect x="15.5" y="22.5" width="17" height="2.2" rx="1.1" fill="currentColor" fillOpacity={0.34} />
          <rect x="15.5" y="27.5" width="17" height="2.2" rx="1.1" fill="currentColor" fillOpacity={0.34} />
          <rect x="15.5" y="32.5" width="11" height="2.2" rx="1.1" fill="currentColor" fillOpacity={0.24} />
        </svg>
      )

    case "file":
    default:
      return (
        <svg {...shared}>
          <path
            d="M11 6.5A2.5 2.5 0 0 1 13.5 4h15.2a2.5 2.5 0 0 1 1.77.73l6.8 6.8a2.5 2.5 0 0 1 .73 1.77V41.5A2.5 2.5 0 0 1 35.5 44h-22A2.5 2.5 0 0 1 11 41.5v-35Z"
            fill="var(--card)"
            stroke="currentColor"
            strokeOpacity={0.35}
            strokeWidth={1.5}
          />
          <path d="M29.5 4.5V11a1.5 1.5 0 0 0 1.5 1.5h6.5" fill="currentColor" fillOpacity={0.14} />
          <path d="M29.5 4.5V11a1.5 1.5 0 0 0 1.5 1.5h6.5" stroke="currentColor" strokeOpacity={0.35} strokeWidth={1.5} />
          <circle cx="24" cy="26.5" r="5" fill="currentColor" fillOpacity={0.16} stroke="currentColor" strokeOpacity={0.45} strokeWidth={1.5} />
        </svg>
      )
  }
}

/**
 * Type-aware visual fallback artwork filling a 120x120 (or picker) attachment card when no
 * raster preview exists yet (e.g. non-image files, pending PDF thumbnails, or fallback tiles).
 */
export const AttachmentFallbackBody = ({
  name,
  mediaType,
  subtitle,
  subtitleDestructive = false,
  badgeTrailing,
  compactBadgeOnly = false,
  className,
}: {
  readonly name: string
  readonly mediaType: string
  readonly subtitle?: string | undefined
  readonly subtitleDestructive?: boolean
  readonly badgeTrailing?: React.ReactNode
  readonly compactBadgeOnly?: boolean
  readonly className?: string | undefined
}) => {
  const kind = classifyAttachmentArtwork(name, mediaType)
  const label = attachmentExtensionLabel(name, mediaType)

  if (compactBadgeOnly) {
    return (
      <div
        data-slot="attachment-fallback-artwork"
        data-artwork-kind={kind}
        style={attachmentWashStyle(kind)}
        className={cn("flex size-full flex-col items-center justify-center gap-1.5 px-2.5 pb-6 pt-2 text-center", className)}
      >
        <AttachmentTypeGraphic kind={kind} className="size-12" />
        <span className="line-clamp-2 w-full break-words [overflow-wrap:anywhere] text-[10.5px] font-medium leading-tight text-foreground/85">
          {name}
        </span>
      </div>
    )
  }

  return (
    <div
      data-slot="attachment-fallback-artwork"
      data-artwork-kind={kind}
      style={attachmentWashStyle(kind)}
      className={cn("flex size-full flex-col justify-between overflow-hidden", className)}
    >
      <div className="flex flex-1 items-center justify-center pt-1.5">
        <AttachmentTypeGraphic kind={kind} className="size-10" />
      </div>
      <div className="flex min-w-0 flex-col gap-1 px-2.5 pb-2">
        <div className="flex min-w-0 flex-col">
          <span className="truncate text-[11px] font-medium leading-[14px] text-foreground">
            {name}
          </span>
          {subtitle !== undefined && (
            <span
              className={cn(
                "truncate text-[10px] leading-[13px]",
                subtitleDestructive ? "text-destructive" : "text-muted-foreground",
              )}
            >
              {subtitle}
            </span>
          )}
        </div>
        <div className="flex items-center justify-between gap-1">
          <span className="bg-card inline-flex max-w-full rounded-full shadow-xs">
            <span
              style={attachmentBadgeStyle(kind)}
              className="inline-flex h-[18px] max-w-full items-center gap-1 rounded-full px-2 text-[10px] font-medium uppercase tracking-wide"
            >
              <span className="truncate">{label}</span>
            </span>
          </span>
          {badgeTrailing}
        </div>
      </div>
    </div>
  )
}
