import { FileIcon, FolderIcon, Loader2Icon } from "lucide-react"
import type { PathCompletionItem } from "@ashe-agent/protocol"
import { cn } from "cn"
import { truncatePathMiddle } from "./path-input.ts"

const HighlightedPath = ({
  path,
  indices,
}: {
  readonly path: string
  readonly indices: ReadonlyArray<number>
}) => {
  const display = truncatePathMiddle(path, 72, indices)
  const chars = Array.from(display.text)
  const highlighted = new Set(display.indices)
  const trailingSlash = display.text.endsWith("/")
  const searchEnd = trailingSlash ? chars.length - 1 : chars.length
  let lastSlash = -1
  for (let i = searchEnd - 1; i >= 0; i -= 1) {
    if (chars[i] === "/") {
      lastSlash = i
      break
    }
  }

  return (
    <span className="min-w-0 truncate font-mono text-xs leading-5">
      {chars.map((ch, idx) => {
        const isBasename = idx > lastSlash
        const isMatch = highlighted.has(idx)
        return (
          <span
            key={idx}
            className={cn(
              isMatch
                ? "font-semibold text-foreground underline decoration-ring/60 underline-offset-2"
                : isBasename
                  ? "text-foreground"
                  : "text-muted-foreground",
            )}
          >
            {ch}
          </span>
        )
      })}
    </span>
  )
}

export const PathAutocompletePopup = ({
  id,
  items,
  selectedIndex,
  loading,
  emptyHint,
  placement = "above",
  onSelect,
  onHoverIndex,
}: {
  readonly id: string
  readonly items: ReadonlyArray<PathCompletionItem>
  readonly selectedIndex: number
  readonly loading: boolean
  readonly emptyHint: string
  readonly placement?: "above" | "below"
  readonly onSelect: (item: PathCompletionItem, mode: "accept" | "drill") => void
  readonly onHoverIndex: (index: number) => void
}) => (
  <div
    id={id}
    role="listbox"
    aria-label="Host and workspace path completions"
    data-slot="path-autocomplete-popup"
    className={cn(
      "bg-popover text-popover-foreground border-border/80 absolute inset-x-0 z-30 overflow-hidden rounded-xl border shadow-lg",
      placement === "above" ? "bottom-full mb-1.5" : "top-full mt-1.5",
    )}
  >
    <div className="scrollbar-compact max-h-[264px] overflow-y-auto p-1">
      {items.length === 0 ? (
        <div
          data-slot="path-autocomplete-empty"
          className="text-muted-foreground flex items-center gap-2 px-2.5 py-2 text-xs"
        >
          {loading && <Loader2Icon className="size-3.5 shrink-0 animate-spin" />}
          <span>{loading ? "Searching paths…" : emptyHint}</span>
        </div>
      ) : (
        items.map((item, index) => {
          const selected = index === selectedIndex
          return (
            <button
              key={item.path}
              id={`${id}-option-${index}`}
              type="button"
              role="option"
              aria-selected={selected}
              data-slot="path-autocomplete-item"
              data-kind={item.kind}
              onMouseDown={(event) => {
                // Keep textarea focus intact while completing.
                event.preventDefault()
              }}
              onMouseEnter={() => onHoverIndex(index)}
              onClick={() => onSelect(item, item.kind === "directory" ? "drill" : "accept")}
              className={cn(
                "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-start transition-colors outline-none",
                selected ? "bg-accent text-accent-foreground" : "hover:bg-accent/55",
              )}
            >
              {item.kind === "directory" ? (
                <FolderIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <FileIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
              )}
              <HighlightedPath path={item.path} indices={item.indices} />
              {item.kind === "directory" && (
                <span className="text-muted-foreground/75 ml-auto shrink-0 text-[10px] font-medium">
                  dir
                </span>
              )}
            </button>
          )
        })
      )}
    </div>
    <div className="border-border/60 bg-muted/35 text-muted-foreground flex flex-wrap items-center justify-between gap-2 border-t px-2.5 py-1 text-[11px]">
      <span>↑↓ navigate · Tab open/insert · Enter select · Esc close</span>
      {loading && items.length > 0 && <Loader2Icon className="size-3 animate-spin" />}
    </div>
  </div>
)
