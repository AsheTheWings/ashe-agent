import { useEffect, useState } from "react"
import { CheckIcon, CopyIcon, KeyboardIcon, PaletteIcon, SearchIcon, ShieldCheckIcon, Trash2Icon, XIcon } from "lucide-react"
import type { SessionSummary } from "@ashe-agent/protocol"
import { cn } from "cn"
import { useClient } from "@/app/client-context.tsx"
import { ThemeSettingsPanel } from "@/app/theme/ThemeDialog.tsx"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog.tsx"
import { Badge } from "@/components/ui/badge.tsx"
import { Button } from "@/components/ui/button.tsx"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog.tsx"
import { Kbd } from "@/components/ui/kbd.tsx"
import { Label } from "@/components/ui/label.tsx"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.tsx"
import { Switch } from "@/components/ui/switch.tsx"
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard.ts"
import type { SessionProjection } from "@/session/projection.ts"
import {
  formatAgentLabel,
  formatAltShortcut,
  formatPrimaryClickModifier,
  type SendWhileRunningMode,
  type ShortcutPreferences,
} from "./types.ts"

export type SettingsTab = "appearance" | "shortcuts" | "session"

const NAV_ITEMS: ReadonlyArray<{
  readonly id: SettingsTab
  readonly label: string
  readonly group: 0 | 1
  readonly keywords: string
  readonly icon: typeof PaletteIcon
}> = [
  {
    id: "appearance",
    label: "Appearance",
    group: 0,
    keywords: "appearance theme palette light dark system color import custom",
    icon: PaletteIcon,
  },
  {
    id: "shortcuts",
    label: "Shortcuts & Input",
    group: 0,
    keywords: "shortcuts keyboard input alt option ctrl cmd click compose focus keybindings",
    icon: KeyboardIcon,
  },
  {
    id: "session",
    label: "Session",
    group: 1,
    keywords: "session id agent model workspace forked permissions grants always allow",
    icon: ShieldCheckIcon,
  },
]

export const SettingsDialog = ({
  open,
  onOpenChange,
  initialTab = "appearance",
  shortcuts,
  onShortcutsChange,
  activeSessionId,
  session,
  projection,
  onNotify,
}: {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly initialTab?: SettingsTab
  readonly shortcuts: ShortcutPreferences
  readonly onShortcutsChange: (next: ShortcutPreferences) => void
  readonly activeSessionId: string | null
  readonly session: SessionSummary | undefined
  readonly projection: SessionProjection | undefined
  readonly onNotify: (message: string) => void
}) => {
  const client = useClient()
  const { isCopied, copyToClipboard } = useCopyToClipboard()
  const [tab, setTab] = useState<SettingsTab>(initialTab)
  const [search, setSearch] = useState("")
  const [grants, setGrants] = useState<ReadonlyArray<{ agentTitle: string; permission: string; pattern: string }>>([])
  const [grantTitle, setGrantTitle] = useState<string | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)

  useEffect(() => {
    if (open) {
      setTab(initialTab)
      setSearch("")
    }
  }, [initialTab, open])

  useEffect(() => {
    setGrants([])
    setGrantTitle(activeSessionId === null ? null : (session?.selection.agentTitle ?? "untitled"))
  }, [activeSessionId, session?.selection.agentTitle])

  useEffect(() => {
    if (!open || activeSessionId === null) return
    let cancelled = false
    void client
      .grants(activeSessionId)
      .then((loaded) => {
        if (cancelled) return
        setGrants(loaded)
        setGrantTitle((current) => current ?? (session?.selection.agentTitle ?? "untitled"))
      })
      .catch(() => {
        if (!cancelled) onNotify("Permissions could not be loaded")
      })
    return () => {
      cancelled = true
    }
  }, [activeSessionId, client, onNotify, open, session?.selection.agentTitle])

  const normalizedSearch = search.trim().toLowerCase()
  const visibleNavItems =
    normalizedSearch === ""
      ? NAV_ITEMS
      : NAV_ITEMS.filter(
          (item) =>
            item.label.toLowerCase().includes(normalizedSearch) || item.keywords.includes(normalizedSearch),
        )

  useEffect(() => {
    if (visibleNavItems.length > 0 && !visibleNavItems.some((item) => item.id === tab)) {
      setTab(visibleNavItems[0]!.id)
    }
  }, [tab, visibleNavItems])

  const grantTitles = [...new Set([grantTitle, ...grants.map((grant) => grant.agentTitle)].filter((value): value is string => value !== null))]
  const filteredGrants = grants.filter((grant) => grant.agentTitle === grantTitle)
  const clickMod = formatPrimaryClickModifier()

  const clearGrants = () => {
    if (activeSessionId === null || grantTitle === null) return
    setConfirmClear(false)
    void client
      .clearGrants(activeSessionId, grantTitle)
      .then((cleared) => {
        setGrants((current) => current.filter((grant) => grant.agentTitle !== grantTitle))
        onNotify(`Cleared ${cleared} grant(s) for ${formatAgentLabel(grantTitle)}`)
      })
      .catch(() => onNotify("Grants could not be cleared"))
  }

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          showCloseButton={false}
          className="bg-popover text-popover-foreground flex h-[min(654px,85svh)] w-full max-w-[min(960px,calc(100vw-2rem))] flex-col gap-0 overflow-hidden rounded-2xl border border-border/80 p-0 shadow-xl sm:max-w-[min(960px,calc(100vw-2rem))]"
        >
          <div className="flex h-11 shrink-0 items-center justify-between border-b border-border/75 px-4 pe-2">
            <DialogTitle className="text-[15px] font-semibold tracking-tight text-foreground">Settings</DialogTitle>
            <DialogDescription className="sr-only">
              Configure appearance, keyboard shortcuts, and active session permissions.
            </DialogDescription>
            <button
              type="button"
              aria-label="Close settings"
              onClick={() => onOpenChange(false)}
              className="text-muted-foreground hover:bg-accent/60 hover:text-foreground focus-visible:ring-ring/50 inline-flex size-7 items-center justify-center rounded-lg outline-none transition-colors focus-visible:ring-2"
            >
              <XIcon className="size-4" />
            </button>
          </div>

          <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
            <nav
              aria-label="Settings sections"
              className="flex shrink-0 flex-col border-b border-border/70 p-3 sm:w-[212px] sm:border-e sm:border-b-0"
            >
              <div className="bg-muted/65 mb-2.5 flex h-7 items-center gap-2 rounded-lg px-2">
                <SearchIcon className="text-muted-foreground size-3.5 shrink-0" />
                <input
                  type="search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Search"
                  aria-label="Search settings"
                  className="placeholder:text-muted-foreground w-full min-w-0 bg-transparent text-[13px] text-foreground outline-none"
                />
              </div>

              <div className="flex flex-row gap-1 overflow-x-auto sm:flex-col sm:overflow-visible">
                {visibleNavItems.length === 0 ? (
                  <p className="text-muted-foreground px-2 py-2 text-xs">No matching settings</p>
                ) : (
                  visibleNavItems.map((item, index) => {
                    const Icon = item.icon
                    const prev = visibleNavItems[index - 1]
                    const showDivider = prev !== undefined && prev.group !== item.group
                    const active = tab === item.id
                    return (
                      <div key={item.id} className="contents sm:block">
                        {showDivider && <div className="my-2 hidden border-t border-border/60 sm:block" />}
                        <button
                          type="button"
                          role="tab"
                          aria-selected={active}
                          onClick={() => setTab(item.id)}
                          className={cn(
                            "flex h-8 shrink-0 items-center gap-2.5 rounded-lg px-2 text-[13.5px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 sm:w-full",
                            active
                              ? "bg-accent text-foreground font-medium"
                              : "text-foreground/80 hover:bg-accent/50 hover:text-foreground",
                          )}
                        >
                          <Icon className="size-4 shrink-0 opacity-80" />
                          <span className="truncate">{item.label}</span>
                        </button>
                      </div>
                    )
                  })
                )}
              </div>
            </nav>

            <div className="scrollbar-compact min-h-0 flex-1 overflow-y-auto px-6 py-5 sm:px-8">
              {tab === "appearance" && (
                <div className="flex flex-col gap-5">
                  <h3 className="text-[15px] font-semibold text-foreground">Appearance</h3>
                  <ThemeSettingsPanel />
                </div>
              )}

              {tab === "shortcuts" && (
                <div className="flex flex-col">
                  <h3 className="mb-1 text-[15px] font-semibold text-foreground">Shortcuts &amp; Input</h3>

                  <div className="divide-y divide-border/60">
                    <div className="flex items-center justify-between gap-6 py-3.5">
                      <div className="space-y-0.5">
                        <Label htmlFor="type-to-compose-switch" className="text-[13.5px] font-normal text-foreground">
                          Type to compose
                        </Label>
                        <p className="text-muted-foreground text-xs">
                          Typing printable characters anywhere outside an input automatically focuses the message box.
                        </p>
                      </div>
                      <Switch
                        id="type-to-compose-switch"
                        checked={shortcuts.typeToFocus}
                        onCheckedChange={(checked) => onShortcutsChange({ ...shortcuts, typeToFocus: checked })}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-6 py-3.5">
                      <div className="space-y-0.5">
                        <Label htmlFor="send-while-running-select" className="text-[13.5px] font-normal text-foreground">
                          Send while agent is working
                        </Label>
                        <p className="text-muted-foreground text-xs">
                          Choose whether Enter steers immediately or queues behind the current turn.
                        </p>
                      </div>
                      <Select
                        value={shortcuts.sendWhileRunning}
                        onValueChange={(value) => {
                          if (value === "steer-on-enter" || value === "queue-on-enter") {
                            onShortcutsChange({ ...shortcuts, sendWhileRunning: value as SendWhileRunningMode })
                          }
                        }}
                      >
                        <SelectTrigger id="send-while-running-select" size="sm" className="w-[240px] shrink-0 text-xs">
                          <SelectValue>
                            {shortcuts.sendWhileRunning === "queue-on-enter"
                              ? `Enter queue · ${clickMod}+Enter steer`
                              : `Enter steer · ${clickMod}+Enter queue`}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent align="end">
                          <SelectItem value="steer-on-enter">
                            Enter steer · {clickMod}+Enter queue
                          </SelectItem>
                          <SelectItem value="queue-on-enter">
                            Enter queue · {clickMod}+Enter steer
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  <h4 className="mt-6 mb-1 text-[14px] font-semibold text-foreground">Keyboard shortcuts</h4>
                  <div className="divide-y divide-border/60 text-[13px]">
                    <div className="flex items-center justify-between gap-4 py-3">
                      <span className="text-foreground/90">Toggle Chat / Session view</span>
                      <Kbd>{formatAltShortcut("I")}</Kbd>
                    </div>
                    <div className="flex items-center justify-between gap-4 py-3">
                      <span className="text-foreground/90">New session</span>
                      <Kbd>{formatAltShortcut("N")}</Kbd>
                    </div>
                    <div className="flex items-center justify-between gap-4 py-3">
                      <span className="text-foreground/90">Open settings</span>
                      <Kbd>{formatAltShortcut("S")}</Kbd>
                    </div>
                    <div className="flex items-center justify-between gap-4 py-3">
                      <span className="text-foreground/90">Toggle secondary window</span>
                      <Kbd>{formatAltShortcut(".")}</Kbd>
                    </div>
                    <div className="flex items-center justify-between gap-4 py-3">
                      <span className="text-foreground/90">Return to Chat view</span>
                      <Kbd>Esc</Kbd>
                    </div>
                    <div className="flex items-center justify-between gap-4 py-3">
                      <span className="text-foreground/90">Inspect window snapshot</span>
                      <span className="text-muted-foreground text-xs">
                        <Kbd>{clickMod}+Click</Kbd> on agent output
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-4 py-3">
                      <span className="text-foreground/90">Open sender session</span>
                      <span className="text-muted-foreground text-xs">
                        <Kbd>{clickMod}+Click</Kbd> on peer message
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-4 py-3">
                      <span className="text-foreground/90">Steer / Queue while working</span>
                      <span className="flex items-center gap-1">
                        <Kbd>{shortcuts.sendWhileRunning === "queue-on-enter" ? `${clickMod}+Enter` : "Enter"}</Kbd>
                        {" / "}
                        <Kbd>{shortcuts.sendWhileRunning === "queue-on-enter" ? "Enter" : `${clickMod}+Enter`}</Kbd>
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-4 py-3">
                      <span className="text-foreground/90">New line in composer</span>
                      <Kbd>Shift+Enter</Kbd>
                    </div>
                  </div>
                </div>
              )}

              {tab === "session" && (
                <div className="flex flex-col">
                  <h3 className="mb-1 text-[15px] font-semibold text-foreground">Session</h3>
                  {activeSessionId === null ? (
                    <p className="text-muted-foreground py-10 text-sm">
                      Open a session to inspect its details and manage permission grants.
                    </p>
                  ) : (
                    <>
                      <div className="divide-y divide-border/60 text-[13px]">
                        <div className="flex items-center justify-between gap-4 py-3">
                          <span className="text-foreground/90">Session ID</span>
                          <div className="flex items-center gap-1.5">
                            <code className="text-muted-foreground font-mono text-xs">{activeSessionId}</code>
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              aria-label="Copy session ID"
                              onClick={() => copyToClipboard(activeSessionId)}
                            >
                              {isCopied ? <CheckIcon /> : <CopyIcon />}
                            </Button>
                          </div>
                        </div>
                        <div className="flex items-center justify-between gap-4 py-3">
                          <span className="text-foreground/90">Applied agent</span>
                          <Badge variant="secondary" className="font-mono text-[11px]">
                            {formatAgentLabel(projection?.agentTitle ?? session?.selection.agentTitle)}
                          </Badge>
                        </div>
                        <div className="flex items-center justify-between gap-4 py-3">
                          <span className="text-foreground/90">Applied model</span>
                          <span className="text-muted-foreground truncate font-mono text-xs">
                            {projection?.model ?? session?.selection.modelSettings.modelId ?? "none"}
                          </span>
                        </div>
                        {projection?.sessionDir && (
                          <div className="flex items-center justify-between gap-4 py-3">
                            <span className="text-foreground/90 shrink-0">Workspace</span>
                            <span className="text-muted-foreground truncate font-mono text-xs" title={projection.sessionDir}>
                              {projection.sessionDir}
                            </span>
                          </div>
                        )}
                        {projection?.forkedFrom && (
                          <div className="flex items-center justify-between gap-4 py-3">
                            <span className="text-foreground/90 shrink-0">Forked from</span>
                            <span className="text-muted-foreground truncate font-mono text-xs">
                              {projection.forkedFrom.sessionId}
                            </span>
                          </div>
                        )}
                      </div>

                      <div className="mt-6 flex flex-wrap items-center justify-between gap-3 pb-3">
                        <div className="space-y-0.5">
                          <h4 className="text-[14px] font-semibold text-foreground">Persisted permission grants</h4>
                          <p className="text-muted-foreground text-xs">
                            Always-allow approvals stored per agent profile.
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <Select value={grantTitle ?? ""} onValueChange={(value) => setGrantTitle(value)}>
                            <SelectTrigger size="sm" className="w-36 text-xs">
                              <SelectValue placeholder="Agent">
                                {grantTitle !== null ? formatAgentLabel(grantTitle) : "Agent"}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              {grantTitles.map((title) => (
                                <SelectItem key={title} value={title}>
                                  {formatAgentLabel(title)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            className="text-destructive hover:text-destructive"
                            disabled={grantTitle === null || filteredGrants.length === 0}
                            onClick={() => setConfirmClear(true)}
                          >
                            <Trash2Icon className="size-3" />
                            Clear all
                          </Button>
                        </div>
                      </div>

                      {filteredGrants.length === 0 ? (
                        <p className="text-muted-foreground border-t border-border/60 py-4 text-xs">
                          No persisted grants for {grantTitle !== null ? formatAgentLabel(grantTitle) : "this agent"}.
                        </p>
                      ) : (
                        <ul className="divide-y divide-border/60 border-t border-border/60">
                          {filteredGrants.map((grant, index) => (
                            <li
                              key={index}
                              className="flex items-center justify-between gap-3 py-2.5 font-mono text-xs"
                            >
                              <Badge variant="secondary" className="text-[11px]">
                                {grant.permission}
                              </Badge>
                              <span className="text-muted-foreground min-w-0 flex-1 truncate text-right">
                                {grant.pattern}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <AlertDialog open={confirmClear} onOpenChange={setConfirmClear}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Clear permission grants?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes every persisted “Always allow” approval for “{formatAgentLabel(grantTitle)}”. Future tool calls will prompt for permission again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={clearGrants}>
              Clear grants
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
