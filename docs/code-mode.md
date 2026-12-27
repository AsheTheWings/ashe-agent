# Code mode

Code mode lets the model script MCP tools: it writes a JavaScript
program, the server runs it in a confined bytecode interpreter, and the
program calls tools and combines their results before anything returns to
the model. `packages/codemode` implements the tool runtime over
`psychoscript`, adapted from opencode v2.4.4 under its MIT licence.

## What code mode holds

The code mode inventory holds:

- the built-in `web` (`web_search`, `web_fetch`), `maps` (`maps_search`),
  `youtube` (`youtube_search`, `youtube_inspect`), `browser` (`browser_*`
  when `ASHE_AGENT_BROWSERCTL_URL` and `ASHE_AGENT_BROWSERCTL_TOKEN_FILE`
  are configured), and `db` (`db_list`, `db_schema`, `db_query`,
  `db_execute`, `db_delete`) tools;
- the tools of every MCP server whose entry does not set `codemode: false`;
- the tools of every Harness-Client namespace registered with
  `codemode: true` whose `toolset` is `null` or active on the session's
  current title.

The remaining built-in tools (`file`, `shell`, `image_gen`, `skill`,
`session`, and `context`), MCP servers with `codemode: false`, and
Harness-Client namespaces with `codemode` omitted or `false` are offered
to the model directly and are not callable from programs. The `session`
and `context` namespaces are always excluded from the inventory, its
catalog, search results, and executable tool table. A program calls a
tool as `tools.<namespace>.<tool>(input)`, with every character outside
`A-Z`, `a-z`, `0-9`, `_`, and `-` in either name replaced by `_`, as in
the tool's registered name.

The `execute` tool runs one program, `{ code }`. Each call is a fresh
program with no state carried over from earlier calls. It is offered
while the inventory holds at least one tool. Programs get no host
globals: there is no `fetch`, filesystem, process, timer, or module
access, and the global `search(...)` function finds tools in the
inventory using field-weighted BM25 ranking (accepting either a plain
string query or `{ query?, namespace?, limit?, offset? }`).

## The catalog

The code mode catalog component carries the catalog: each server's
namespace with its tool count, then one line per listed tool giving its
signature and the first line of its description. The component, its
heading, introduction, and the catalog's instructions included, is
rendered within 4,000 tokens, estimated at 4 characters per token with
each line, its newline included, rounded up. Every namespace is always
listed; tools are then added one per namespace in turn, shortest listing
first, while the budget lasts. When some tools are left out, the catalog
says it is partial and tells the model to find unlisted tools with
`search` instead of guessing names. A later change to the catalog
reaches the model as a state component, as
[model context](model-context.md) describes.

## Calls inside a program

Running a program is decided under the `execute` permission by the
subject `*`. Each tool call the program makes is then decided under that
tool's own permission, as a direct call would be. A denied call, or one
the user rejects with a reason, fails inside the program, which can catch
the error and go on. A plain reject ends the program and the turn, as it
does for a direct call, and its result keeps the images of earlier calls.
A call that succeeds returns its text to the program; its images join
the `execute` result after the program's output, in the order the calls
started.

Each finished call emits `PROGRAM_CALL_FINISHED` with the called tool's
registered name and outcome. When a restart interrupts a program, the
`execute` call's interrupted result lists those finished calls in order.

## The language

Programs are JavaScript run by the `psychoscript` bytecode VM, not by
the server's JavaScript engine, and they differ from ordinary JavaScript:

- A program is the body of an async function: top-level `await` and
  `return` work, and a final expression is its result.
- Values cross between the program and its tools as JSON (`toJson`), so
  functions and `undefined` properties vanish, `Uint8Array` asks for
  text encoding, and cyclic values throw.
- Programs get no host globals (`fetch`, timers, `process`, `Bun`), and
  their `require` global resolves only confined built-in globals and
  aliases (`url`, `util`, `buffer`, `crypto`, `console`) while refusing
  host and package modules; the code mode component
  test "code mode programs > get no fetch, timer, process, or module
  globals and cause no host effect" in
  `packages/harness/test/codemode.component.test.ts` checks this boundary.
- Classes, getters and setters, bounded BigInt, `ArrayBuffer`, `DataView`,
  `Uint8Array`, `Buffer`, and Node-style error stack traces are supported;
  dynamic code generation (`eval`, `Function`) and host modules are refused.

## Limits and confinement boundary

The code mode limits input bounds each program's tool calls and retained
output bytes; each limit is unlimited when absent. Images count toward
the output bytes by their encoded data: they are kept in order while they
fit, and the result says how many were left out. Notices of truncated
output or left-out images, and the headings of warnings and logs, are
added beyond the limit.

Program time is governed by the shared elapsed tool budget in
[tools](tools.md#execution-budget), not a separate code-mode wall-clock
limit. Permission waits count toward that budget. Each child call is
bounded by the earlier of its own exact-name deadline and the `execute`
call's remaining deadline. Canceling or timing out the parent interrupts
the program and its calls; late program callbacks do not settle again.

Code mode runs in-process inside the server process without an OS or
isolate memory sandbox. Known resource-accounting limits of the
in-process `psychoscript` runtime: `String.prototype.replace` and
`replaceAll` do not enforce the string-length cap before allocating,
`structuredClone` recurses on the host stack, `maxOutputBytes` truncates
collected logs at completion rather than during `console.*`, sparse
arrays allow indices up to `2^32 - 1`, and regular expression evaluation
uses the host engine on the main thread.
