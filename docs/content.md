# Content

The server keeps original uploads, bounded model observations, and derived
attachment representations separately. [Storage](storage.md) owns their rows
and files; this page owns the routing and limits between them.

## Attachments

An owner upload is staged in fixed chunks and finalized only when its declared
size and SHA-256 match, or staged directly from a host or session-workspace
file path via `upload.stagePath` for supported non-text inputs (PNG, JPEG,
GIF, WebP, PDF, and non-text office/ebook documents recognized by magic bytes).
The original remains immutable. An input claim binds a retained attachment
identity to a session and input; forks and request manifests can refer to the
same original without copying its bytes. Host-path staged attachments carry
their resolved `sourcePath` into the `# User Attachments` brief.

Before each model call, the turn projects every current attachment for the
selected model's declared capabilities:

- An image reaches an image-capable model as a bounded model-facing
  representation derived in the conversion worker: originals already within
  the configured long-edge, pixel-area, and byte ceilings in a
  provider-supported format pass through unchanged; larger images are
  downscaled without upscaling and progressively compressed (keeping lossless
  PNG when compact, otherwise WebP) to fit within the per-image byte ceiling.
  Derived image representations are cached by the original attachment's
  identity and policy so later turns reuse them without reconversion, while
  the original remains immutable. A model without image input receives an
  explicit unavailable result.
- A PDF reaches a model with native PDF input as a sanitized `input_file`
  bounded to the first configured page window (default 8 pages), sliced in
  the conversion worker when the PDF has more pages. The projection never
  gives the provider a local path or the original filename.
- A PDF reaches a vision-only model (`imageInput` without `pdfInput`) as
  ordered bounded page images only (compact PNG or WebP, no extracted PDF text)
  from the first configured page window. Page numbers are one-based and
  rendering follows the byte order of the pages.
- A text-only model does not accept PDFs; current PDF attachments fail
  explicitly.

A current attachment that cannot be consumed fails that model call and keeps
the original. Text and document attachments enter the model with the configured
line and byte preview bounds. Each projected user message with attachments is
followed by a call-time `<developer>` `# User Attachments` brief reporting what
was attached, what was loaded for the active model, and how remaining pages or
content can be accessed via `file_read`. When an earlier turn is rendered as a
foreign `<Transcript>`, the transcript stays verbatim and a separate call-time
`<developer>` `# Retained Attachments` brief outside `<Transcript>` reports
what was actually loaded or omitted for the active model. Derived PDF page
windows and page images are stored by the original attachment's identity, so a
later projection reuses them before invoking conversion again.

Native PDF parts in retained tool results follow the same capability route
when a later model reads their history: a PDF-capable model receives the
bounded PDF window, a vision-only model receives rendered page images only,
and a text-only model receives an explicit unavailable placeholder. The
canonical tool result stays unchanged; only its model-facing projection
changes. A projected PDF window names its offset, limit, page range, total, and
how remaining pages can be read through the result's original path or
attachment handle. Page and window projections carry distinct representation
identities and renderer metadata. A historical result image reaches a later image-capable model through the
same bounded image representation pipeline; an incompatible later model
receives an explicit placeholder. Before every model call, the harness also
enforces a configured cumulative raw media byte budget across the active
checkpoint window: when combined images and PDFs exceed the budget, images
are first re-compressed under a tighter per-image byte and long-edge ceiling;
if the request still exceeds the budget, oldest historical media items are
omitted with explicit placeholders while keeping the current turn's media. If
the current turn's own media still exceeds the request media budget after
bounded compression, the turn fails explicitly. User and historical images
cross the Responses boundary as `input_image` content, and native PDF tool
results cross it as `input_file` content.

PDF-derived page images record the renderer and version, page window, one-based
page number, total, width, height, geometry, content digest, and a
representation identity. Each page and page-window transformation gets a
distinct identity even when two rendered pages have the same digest.

## Agent-rendered images and `content.store`

When an assistant message commits, the harness scans its Markdown outside code
spans and fenced code blocks for two kinds of inline image references:

- **Local or workspace paths (`![alt](path)` and `file://`):** Each target that
  passes `/dev`/`/proc` stream refusals, static `read` `deny` permission rules,
  raster magic-byte inspection (PNG, JPEG, GIF, WebP), and `maxImageBytes` is
  snapshotted into `contents` and recorded on the committed `agent-message`
  entry as a `media` part carrying its original `source` destination. Bytes are
  served through `GET /v1/content/<sessionId>/<contentId>/<entryId>`, survive
  later edits or deletion of the source file and `session.fork`, and are
  retained by content garbage collection until no kept `agent-message`
  references them.
- **Harness-Client stored images (`![alt](content://<storedContentId>)`):** An
  authenticated owner Harness Client can store a validated raster image
  (PNG, JPEG, GIF, WebP within `maxImageBytes`) with optional opaque JSON
  `metadata` (up to 4 KiB UTF-8) for one session via `content.store` (capped at
  256 entries per session in `session_stored_contents`, copied on
  `session.fork`). Each call returns a unique `storedContentId` distinct from
  the blob SHA-256 so identical bytes can carry distinct metadata. When an
  assistant message references `content://<storedContentId>`, it resolves
  strictly within the owning `sessionId` into an `agent-message` `media` part
  carrying `contentId`, `referenceId = storedContentId`, and `metadata`, served
  strictly to the owning session at
  `GET /v1/content/<sessionId>/<contentId>/<storedContentId>` and retained by
  content garbage collection while in `session_stored_contents` or referenced
  by a kept `agent-message`.

## Measurements

The shared `ashe-agent-estimator` estimates text at four characters per token
and canonical JSON for structured input. Images default to 1,500 tokens and
native PDFs to 2,000; the profile can set either allowance. A native PDF's
provider page expansion is recorded as unavailable coverage, so a measurement
that includes one is partial rather than pretending that expansion is zero.

Every request manifest records the measurement used for its analysis.
Pre-call checkpoint window sizing anchors on the provider-reported input and
output tokens of the latest committed same-model call in the active checkpoint
window (when no clearing occurred since) plus estimated delta items, and every
completed session model call must report provider token usage; a provider's
context error still enters the context management workflow at the limit. A
measurement names its purpose, execution or analysis, and the command, user,
assistant, attachment, and tool-definition representation identities that
contributed. Encrypted provider replay state whose expansion is opaque is
recorded as unavailable coverage. Provider input, output, and total usage are
stored separately on each model call.

## Tool output

A tool that captures output may report bytes its producer already omitted and
the full captured text. Output beyond the configured observation preview is
replaced by a bounded beginning of the captured text with line and byte totals.
When the result is history-owned, the full captured text is written under the session's
`references/` directory and named by the tool result. The model receives the
reference path and can page it with `file_read`.

The shell producer has its own head-and-tail collection and model-facing
truncation. Its retained capture remains available through the same
reference path even when the model received only the beginning and end of
the command output.

A multi-part result with a distinct producer capture retains that capture, not
just the text parts of its model observation. Its text preview comes from the
capture while image and file parts stay in their original order.

A retention failure does not undo the tool's effect or replace its outcome. The
result and turn event record the loss explicitly. `file_read` pages its own
result and is not windowed a second time.

A fork copies the source's retained reference files. A rewind removes reference
rows of removed entries and deletes only files no kept entry owns, so a fork's
copy remains readable after the source is rewound. The final reference's
removal deletes its retained file and removes the empty reference directory.

## Media conversion

PDF page slicing, fallback PDF page rendering, and bounded image optimization
run in a short-lived worker process. The server starts it through util-linux
`prlimit`, which verifies the worker's `RLIMIT_DATA` (bounding virtual
private-data reservations including the runtime's JIT and WebAssembly pools)
before PDFium or `Bun.Image` parses the untrusted input. Direct unbounded
worker starts fail closed.

Configuration bounds worker data, stack, CPU, wall time, stdin, stdout, and
stderr. The configured active-worker count defaults to two and the queued-job
count to sixteen. A queued job's input bytes are loaded only after it acquires
an active slot. The worker receives its expected limits as arguments, verifies
them before opening or parsing the stdin request, and carries no limits in that
request. Cancellation, timeout, output overflow, process exit, and completion
kill and reap the worker process group. There is no in-process conversion
fallback: a failed worker fails the current attachment projection explicitly.
`file_read` and turn projection share the same bounded worker for native-PDF
page slicing and fallback PDF page rendering, while turn projection also uses
it for bounded image optimization of user attachments, rendered PDF pages, and
tool-result images; a declared type that does not identify a PDF is overridden
by a `%PDF-` prefix.

Page geometry bounds DPI, long edge, pixel count, and page-window size. The
worker slices PDF page windows or renders bounded page images in page order
(keeping compact pages as lossless PNG and compressing larger pages to WebP
within the configured image byte ceiling); it does not extract PDF text or
perform OCR. Upload and worker limits are configuration, not extensions of a
model's request.

## Third-party notices

The conversion worker embeds `@hyzyla/pdfium` 3.0.0 and `pngjs` 7.0.0, both MIT,
with a PDFium WebAssembly build under the PDFium license. Exact versions and
notices are in `packages/harness/src/content/NOTICE`, `PDFIUM_LICENSE`,
`PDFIUM_THIRD_PARTY_NOTICES`, and the harness package manifest. The notice
also records lockfile and WebAssembly digests and the lockfile advisory review;
refresh that review with `bun audit` when dependencies change.
