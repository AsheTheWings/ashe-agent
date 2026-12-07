import { CheckIcon, CopyIcon, ExternalLinkIcon, ImageIcon } from "lucide-react"
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import Markdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"
import { cn } from "cn"
import { Button } from "@/components/ui/button.tsx"
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard.ts"
import { highlightCode } from "./code-highlight.tsx"

const SAFE_URL = /^https?:\/\//i
const CONTENT_SCHEME = /^content:\/\/\S+$/i
const BLOCKED_SCHEME = /^(?:data:|javascript:|vbscript:|mailto:|tel:|blob:)/i

export type EmbeddedMarkdownImage = {
  readonly source: string
  readonly name: string
  readonly content: {
    readonly contentId: string
    readonly representationId: string
    readonly mediaType: string
  }
  readonly referenceId: string
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
}

const safeDecodeUrl = (value: string): string => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

const isLocalPathCandidate = (src: string): boolean => {
  const trimmed = src.trim()
  if (trimmed === "" || trimmed.startsWith("#")) return false
  if (/^file:\/\//i.test(trimmed)) return true
  if (SAFE_URL.test(trimmed) || BLOCKED_SCHEME.test(trimmed)) return false
  return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
}

export const safeMarkdownUrlTransform = (url: string, key: string): string => {
  const trimmed = url.trim()
  if (SAFE_URL.test(trimmed)) return trimmed
  if (key === "src" && (CONTENT_SCHEME.test(trimmed) || isLocalPathCandidate(trimmed))) return trimmed
  return ""
}

/** External images stay inert until their own Load control is used. */
export const ExternalImage = ({ alt, url }: { readonly alt: string; readonly url: string }) => {
  const [state, setState] = useState<"idle" | "loading" | "refused">("idle")
  const [src, setSrc] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortRef.current?.abort()
    }
  }, [])

  const load = () => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setState("loading")
    void fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", mode: "cors", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`the server answered ${response.status}`)
        const type = response.headers.get("content-type") ?? ""
        if (!/^image\/(png|jpeg|webp|gif)/.test(type)) throw new Error("the response is not a raster image")
        const limit = 10 * 1024 * 1024
        if (Number(response.headers.get("content-length") ?? 0) > limit) throw new Error("the image is too large")
        const reader = response.body?.getReader()
        if (reader === undefined) throw new Error("the image has no body")
        const chunks: Array<ArrayBuffer> = []
        let size = 0
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          size += value.byteLength
          if (size > limit) {
            await reader.cancel()
            throw new Error("the image is too large")
          }
          chunks.push(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer)
        }
        return new Blob(chunks, { type })
      })
      .then((blob) => {
        const objectUrl = URL.createObjectURL(blob)
        if (!mountedRef.current || controller.signal.aborted) {
          URL.revokeObjectURL(objectUrl)
          return
        }
        setSrc(objectUrl)
      })
      .catch(() => {
        if (mountedRef.current && !controller.signal.aborted) setState("refused")
      })
  }
  useEffect(() => () => {
    if (src !== null) URL.revokeObjectURL(src)
  }, [src])

  return (
    <span className="bg-muted/40 my-2 inline-flex max-w-full flex-col gap-1.5 rounded-lg border p-2.5 text-xs">
      <span className="flex items-center gap-1.5 font-medium text-foreground">
        <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate">External image: {alt || url}</span>
      </span>
      <span className="text-muted-foreground break-all font-mono text-[11px]">{url}</span>
      {src === null ? (
        <span className="flex items-center gap-2 pt-0.5">
          <Button type="button" size="xs" variant="outline" disabled={state === "loading"} onClick={load}>
            {state === "loading" ? "Loading…" : "Load"}
          </Button>
          {state === "refused" && (
            <a
              href={url}
              target="_blank"
              rel="noreferrer noopener"
              className="text-primary inline-flex items-center gap-1 underline underline-offset-2"
            >
              Open image instead
              <ExternalLinkIcon className="size-3" />
            </a>
          )}
        </span>
      ) : (
        <img src={src} alt={alt} className="max-h-96 max-w-full rounded-md border object-contain" />
      )}
    </span>
  )
}

const CodeFence = ({
  language,
  text,
  compact = false,
}: {
  readonly language: string | null
  readonly text: string
  readonly compact?: boolean
}) => {
  const { isCopied, copyToClipboard } = useCopyToClipboard()
  const highlighted = useMemo(() => highlightCode(language, text), [language, text])
  return (
    <div
      data-slot="code-fence"
      data-language={language ?? undefined}
      data-highlighted={highlighted !== null ? "true" : undefined}
      className={cn("bg-muted/50 overflow-hidden rounded-lg border", compact ? "my-2" : "my-2.5")}
    >
      <div className="bg-muted/60 flex items-center justify-between border-b px-3 py-1 text-[11px] text-muted-foreground">
        <span className="font-mono">{language ?? "code"}</span>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="h-5 px-1.5 text-[11px]"
          onClick={() => copyToClipboard(text)}
        >
          {isCopied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
          {isCopied ? "Copied" : "Copy"}
        </Button>
      </div>
      <pre
        className={cn(
          "scrollbar-compact overflow-x-auto font-mono leading-relaxed",
          compact ? "p-2.5 text-[11px]" : "p-3 text-xs",
        )}
      >
        <code>{highlighted ?? text}</code>
      </pre>
    </div>
  )
}

const extractText = (node: ReactNode): string => {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(extractText).join("")
  if (node !== null && typeof node === "object" && "props" in node) {
    return extractText((node as { props?: { children?: ReactNode } }).props?.children)
  }
  return ""
}

const createMarkdownComponents = (
  compact: boolean,
  options?: {
    readonly embeddedBySource?: ReadonlyMap<string, EmbeddedMarkdownImage>
    readonly renderEmbeddedImage?: ((image: EmbeddedMarkdownImage, alt: string) => ReactNode) | undefined
    readonly streaming?: boolean
  },
): Components => ({
  p: ({ children }) => <p className={compact ? "mb-2 last:mb-0 leading-5" : "mb-2.5 last:mb-0 leading-6"}>{children}</p>,
  h1: ({ children }) => (
    <h1
      className={
        compact
          ? "mt-3.5 mb-1.5 text-[13px] font-semibold tracking-tight first:mt-0"
          : "mt-4 mb-2 text-lg font-semibold tracking-tight first:mt-0"
      }
    >
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2
      className={
        compact
          ? "mt-3 mb-1 text-xs font-semibold tracking-tight first:mt-0"
          : "mt-4 mb-2 text-base font-semibold tracking-tight first:mt-0"
      }
    >
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3
      className={
        compact
          ? "mt-2.5 mb-1 text-xs font-medium first:mt-0"
          : "mt-3 mb-1.5 text-sm font-semibold first:mt-0"
      }
    >
      {children}
    </h3>
  ),
  h4: ({ children }) => (
    <h4
      className={
        compact
          ? "mt-2 mb-0.5 text-[11px] font-semibold text-muted-foreground first:mt-0"
          : "mt-2.5 mb-1 text-xs font-semibold text-muted-foreground first:mt-0"
      }
    >
      {children}
    </h4>
  ),
  ul: ({ children }) => (
    <ul className={compact ? "mb-2 pl-4 list-disc space-y-0.5 last:mb-0" : "mb-2.5 pl-5 list-disc space-y-1 last:mb-0"}>
      {children}
    </ul>
  ),
  ol: ({ children }) => (
    <ol
      className={
        compact
          ? "mb-2 pl-7 list-decimal space-y-0.5 marker:tabular-nums last:mb-0"
          : "mb-2.5 pl-9 list-decimal space-y-1 marker:tabular-nums last:mb-0"
      }
    >
      {children}
    </ol>
  ),
  li: ({ children }) => <li className={compact ? "leading-5" : "leading-6"}>{children}</li>,
  blockquote: ({ children }) => (
    <blockquote
      className={cn(
        "border-primary/40 text-muted-foreground border-l-2 italic",
        compact ? "my-2 pl-2.5" : "my-2.5 pl-3",
      )}
    >
      {children}
    </blockquote>
  ),
  hr: () => <hr className={compact ? "my-3 border-border" : "my-4 border-border"} />,
  table: ({ children }) => (
    <div className={cn("scrollbar-compact overflow-x-auto rounded-lg border", compact ? "my-2" : "my-2.5")}>
      <table className="w-full border-collapse text-left text-xs">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-muted/60 border-b">{children}</thead>,
  th: ({ children }) => <th className="px-2.5 py-1.5 font-medium text-foreground">{children}</th>,
  td: ({ children }) => <td className="border-t px-2.5 py-1.5 align-top">{children}</td>,
  a: ({ href, children }) =>
    href !== undefined && SAFE_URL.test(href) ? (
      <a
        href={href}
        target="_blank"
        rel="noreferrer noopener"
        className="text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
      >
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  img: ({ src, alt }) => {
    if (src !== undefined) {
      const embedded =
        options?.embeddedBySource?.get(src) ??
        options?.embeddedBySource?.get(safeDecodeUrl(src))
      if (embedded !== undefined && options?.renderEmbeddedImage !== undefined) {
        return <>{options.renderEmbeddedImage(embedded, alt ?? "")}</>
      }
      if (SAFE_URL.test(src)) {
        return <ExternalImage alt={alt ?? ""} url={src} />
      }
      if (CONTENT_SCHEME.test(src) || isLocalPathCandidate(src)) {
        return (
          <span
            data-slot={options?.streaming ? "local-image-pending" : "local-image-unavailable"}
            className="bg-muted/40 text-muted-foreground my-1 inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-xs"
          >
            <ImageIcon className="size-3.5 shrink-0" />
            <span className="truncate">
              {options?.streaming ? `Loading image: ${alt || safeDecodeUrl(src)}` : `Image unavailable: ${safeDecodeUrl(src)}`}
            </span>
          </span>
        )
      }
    }
    return <span className="text-muted-foreground text-xs">[image: {alt ?? "blocked"}]</span>
  },
  pre: ({ children }) => {
    const child = Array.isArray(children) ? children[0] : children
    const props = (child !== null && typeof child === "object" && "props" in child
      ? (child as { props?: { className?: string; children?: ReactNode } }).props
      : undefined)
    const match = /language-([^\s]+)/.exec(props?.className ?? "")
    const text = extractText(props?.children ?? children).replace(/\n$/, "")
    return <CodeFence language={match?.[1] ?? null} text={text} compact={compact} />
  },
  code: ({ className, children }) => {
    if (className?.includes("language-")) {
      return <code className={className}>{children}</code>
    }
    return <code className="bg-muted rounded px-1 py-0.5 font-mono text-[0.85em]">{children}</code>
  },
})

const markdownComponents: Components = createMarkdownComponents(false)
const compactMarkdownComponents: Components = createMarkdownComponents(true)

const REFERENCE_DEF_PATTERN = /^\s{0,3}\[[^\]]+\]:\s/m
const FENCE_OPEN_PATTERN = /^\s{0,3}(`{3,}|~{3,})/
const LIST_ITEM_PATTERN = /^\s*(?:[-*+]|\d+[.)])\s/
const BLOCKQUOTE_PATTERN = /^\s{0,3}>/
const TABLE_ROW_PATTERN = /^\s*\|/

/**
 * Splits markdown into independent top-level blocks in O(n) so streaming updates only re-parse
 * the trailing active block while finalized blocks stay memoized. Falls back to a single block
 * when reference-style link definitions are present.
 */
export const splitMarkdownBlocks = (text: string): ReadonlyArray<string> => {
  if (text === "") return []
  if (REFERENCE_DEF_PATTERN.test(text)) return [text]

  const lines = text.split("\n")
  const blocks: Array<string> = []
  let current: Array<string> = []
  let openFenceChar: string | null = null
  let openFenceLen = 0

  const flush = () => {
    if (current.length === 0) return
    const block = current.join("\n")
    if (block.trim() !== "") blocks.push(block)
    current = []
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!

    if (openFenceChar !== null) {
      current.push(line)
      const trimmed = line.trimStart()
      if (
        line.length - trimmed.length <= 3 &&
        trimmed.startsWith(openFenceChar.repeat(openFenceLen)) &&
        trimmed.replaceAll(openFenceChar, "").trim() === ""
      ) {
        openFenceChar = null
        openFenceLen = 0
      }
      continue
    }

    const fenceMatch = FENCE_OPEN_PATTERN.exec(line)
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]!
      const char = marker[0]!
      // Backtick info strings cannot contain backticks; tilde fences always open.
      const rest = line.slice(fenceMatch.index + fenceMatch[0].length)
      if (char === "~" || !rest.includes("`")) {
        if (current.length > 0 && current.at(-1)?.trim() === "") flush()
        openFenceChar = char
        openFenceLen = marker.length
        current.push(line)
        continue
      }
    }

    if (line.trim() === "") {
      // Keep loose list items and multi-paragraph blockquotes together so list numbering and quotes stay intact.
      let nextIdx = i + 1
      while (nextIdx < lines.length && lines[nextIdx]!.trim() === "") nextIdx += 1
      const nextLine = nextIdx < lines.length ? lines[nextIdx]! : ""
      const prevNonEmpty = [...current].reverse().find((candidate) => candidate.trim() !== "") ?? ""
      const continuesList =
        (LIST_ITEM_PATTERN.test(prevNonEmpty) || /^\s{2,}\S/.test(prevNonEmpty)) &&
        (LIST_ITEM_PATTERN.test(nextLine) || /^\s{2,}\S/.test(nextLine))
      const continuesQuote = BLOCKQUOTE_PATTERN.test(prevNonEmpty) && BLOCKQUOTE_PATTERN.test(nextLine)
      const continuesTable = TABLE_ROW_PATTERN.test(prevNonEmpty) && TABLE_ROW_PATTERN.test(nextLine)

      if (continuesList || continuesQuote || continuesTable) {
        current.push(line)
      } else {
        flush()
      }
      continue
    }

    current.push(line)
  }

  flush()
  return blocks
}

const MarkdownBlock = memo(
  ({
    text,
    compact = false,
    components,
  }: {
    readonly text: string
    readonly compact?: boolean
    readonly components?: Components | undefined
  }) => (
    <Markdown
      remarkPlugins={[remarkGfm]}
      skipHtml
      urlTransform={safeMarkdownUrlTransform}
      components={components ?? (compact ? compactMarkdownComponents : markdownComponents)}
    >
      {text}
    </Markdown>
  ),
)

const HARNESS_BLOCK_TAG_PATTERN = /<(\/?)(system|developer|user|agent|tool_call|tool_result)(?=[\s>])/g
const CODE_MODE_TOOLS_HEADING = /^#{2,6}\s+Code Mode tools\b/i
const CODE_MODE_NAMESPACE_LINE = /^- ([^(\n]+?)\s*\((\d+\s+tools?(?:,\s*(?:none|\d+)\s+shown)?)\)\s*$/

const backtickFenceFor = (text: string): string => {
  let maxRun = 2
  for (const match of text.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length
  }
  return "`".repeat(maxRun + 1)
}

const findClosingBacktickRun = (line: string, from: number, runLen: number): number => {
  let pos = from
  while (pos < line.length) {
    const next = line.indexOf("`", pos)
    if (next === -1) return -1
    let end = next
    while (end < line.length && line[end] === "`") end += 1
    if (end - next === runLen) return next
    pos = end
  }
  return -1
}

/** Escapes harness block XML tags outside inline backtick code spans so `skipHtml` renders them verbatim. */
const escapeHarnessTagsOutsideInlineCode = (line: string): string => {
  if (!line.includes("<")) return line
  let out = ""
  let index = 0
  while (index < line.length) {
    const tickStart = line.indexOf("`", index)
    if (tickStart === -1) {
      out += line.slice(index).replace(HARNESS_BLOCK_TAG_PATTERN, "\\<$1$2")
      break
    }
    if (tickStart > index) {
      out += line.slice(index, tickStart).replace(HARNESS_BLOCK_TAG_PATTERN, "\\<$1$2")
    }
    let tickEnd = tickStart
    while (tickEnd < line.length && line[tickEnd] === "`") tickEnd += 1
    const runLen = tickEnd - tickStart
    const close = findClosingBacktickRun(line, tickEnd, runLen)
    if (close === -1) {
      out += line.slice(tickStart, tickEnd)
      index = tickEnd
      continue
    }
    out += line.slice(tickStart, close + runLen)
    index = close + runLen
  }
  return out
}

/**
 * Normalizes Session system/developer markdown so Code Mode TypeScript signatures render in
 * fenced `ts` code blocks and literal harness XML delimiters remain visible under `skipHtml`.
 */
export const prepareSessionMarkdown = (text: string): string => {
  if (text === "") return ""
  const lines = text.split("\n")
  const out: Array<string> = []
  let openFenceChar: string | null = null
  let openFenceLen = 0
  let inCodeModeTools = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!

    if (openFenceChar !== null) {
      out.push(line)
      const trimmed = line.trimStart()
      if (
        line.length - trimmed.length <= 3 &&
        trimmed.startsWith(openFenceChar.repeat(openFenceLen)) &&
        trimmed.replaceAll(openFenceChar, "").trim() === ""
      ) {
        openFenceChar = null
        openFenceLen = 0
      }
      continue
    }

    const fenceMatch = FENCE_OPEN_PATTERN.exec(line)
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]!
      const char = marker[0]!
      const rest = line.slice(fenceMatch.index + fenceMatch[0].length)
      if (char === "~" || !rest.includes("`")) {
        openFenceChar = char
        openFenceLen = marker.length
        out.push(line)
        continue
      }
    }

    if (CODE_MODE_TOOLS_HEADING.test(line)) {
      inCodeModeTools = true
      out.push(escapeHarnessTagsOutsideInlineCode(line))
      continue
    }

    if (inCodeModeTools && /^#{1,3}\s/.test(line)) {
      inCodeModeTools = false
    }

    if (inCodeModeTools) {
      const nsMatch = CODE_MODE_NAMESPACE_LINE.exec(line)
      if (nsMatch !== null) {
        const nsName = nsMatch[1]!.trim()
        const nsMeta = nsMatch[2]!.trim()
        const toolEntries: Array<string> = []
        let currentTool: Array<string> | null = null
        let j = i + 1
        while (j < lines.length) {
          const next = lines[j]!
          if (next.trim() === "" || /^#{1,6}\s/.test(next) || CODE_MODE_NAMESPACE_LINE.test(next)) break
          if (next.startsWith("  - ")) {
            if (currentTool !== null) toolEntries.push(currentTool.join("\n"))
            currentTool = [next.slice(4)]
          } else if (currentTool !== null) {
            currentTool.push(next)
          } else {
            break
          }
          j += 1
        }
        if (currentTool !== null) toolEntries.push(currentTool.join("\n"))

        if (toolEntries.length === 0) {
          out.push(`- **${nsName}** (${nsMeta})`)
        } else {
          const hasMultiline = toolEntries.some((entry) => entry.includes("\n"))
          const code = toolEntries.join(hasMultiline ? "\n\n" : "\n")
          const fence = backtickFenceFor(code)
          if (out.length > 0 && out.at(-1)?.trim() !== "") out.push("")
          out.push(`#### ${nsName} (${nsMeta})`, "", `${fence}ts`, code, fence, "")
        }
        i = j - 1
        continue
      }
    }

    out.push(escapeHarnessTagsOutsideInlineCode(line))
  }

  return out.join("\n")
}

/** Safe GFM Markdown renderer: block-memoized for O(1) trailing updates at high TPS, no raw HTML evaluation. */
export const MarkdownText = memo(
  ({
    text,
    className,
    compact = false,
    embeddedImages,
    renderEmbeddedImage,
    streaming = false,
  }: {
    readonly text: string
    readonly className?: string
    readonly compact?: boolean
    readonly embeddedImages?: ReadonlyArray<EmbeddedMarkdownImage> | undefined
    readonly renderEmbeddedImage?: ((image: EmbeddedMarkdownImage, alt: string) => ReactNode) | undefined
    readonly streaming?: boolean
  }) => {
    const blocks = useMemo(() => splitMarkdownBlocks(text), [text])
    const customComponents = useMemo(() => {
      if ((embeddedImages === undefined || embeddedImages.length === 0) && !streaming) return undefined
      const bySource = new Map<string, EmbeddedMarkdownImage>()
      for (const image of embeddedImages ?? []) {
        bySource.set(image.source, image)
        bySource.set(safeDecodeUrl(image.source), image)
      }
      return createMarkdownComponents(compact, {
        embeddedBySource: bySource,
        renderEmbeddedImage,
        streaming,
      })
    }, [compact, embeddedImages, renderEmbeddedImage, streaming])
    return (
      <div
        className={cn(
          "min-w-0 break-words [contain:layout_style]",
          compact ? "text-xs leading-5" : "text-sm",
          className,
        )}
      >
        {blocks.map((block, index) => (
          <MarkdownBlock key={index} text={block} compact={compact} components={customComponents} />
        ))}
      </div>
    )
  },
)

const mediaPattern = /!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g

/** Plain-text renderer preserving whitespace and turning markdown image links into consent placeholders. */
export const PlainText = ({ text, className }: { readonly text: string; readonly className?: string }) => {
  const parts: Array<ReactNode> = []
  let offset = 0
  for (const match of text.matchAll(mediaPattern)) {
    const index = match.index ?? 0
    if (index > offset) parts.push(text.slice(offset, index))
    parts.push(<ExternalImage key={`${index}:${match[2]}`} alt={match[1] ?? ""} url={match[2]!} />)
    offset = index + match[0].length
  }
  if (offset < text.length) parts.push(text.slice(offset))
  return <div className={cn("whitespace-pre-wrap break-words", className)}>{parts.length === 0 ? text : parts}</div>
}
