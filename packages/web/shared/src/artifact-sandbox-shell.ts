/**
 * Pure shared builder for the opaque-origin custom app artifact sandbox HTML
 * shell served at `/v1/web/artifact-sandbox` with a per-request HTTP CSP header.
 *
 * Serving the sandbox shell as a real same-origin HTTP document (framed with
 * `sandbox="allow-scripts"` and no `allow-same-origin`) gives the iframe its own
 * HTTP `Content-Security-Policy` header instead of inheriting the parent web
 * shell's restrictive `script-src` / `connect-src` directives, while keeping the
 * iframe in an opaque (`null`) origin with zero access to parent storage or DOM.
 */

import {
  validateArtifactNetworkAllowlist,
  validateArtifactNetworkOrigin,
} from "@ashe-agent/protocol"

export const WEB_ARTIFACT_SANDBOX_PATH = "/v1/web/artifact-sandbox"

const SAFE_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/
const MAX_SANDBOX_ALLOWLIST_ORIGINS = 32

/** Validates one canonical public `https://<host>[:<port>]` origin for sandbox CSP allowlisting. */
export const validateArtifactSandboxOrigin = validateArtifactNetworkOrigin

/** Validates and deduplicates `?allow=` origins passed to `/v1/web/artifact-sandbox`. */
export const validateArtifactSandboxAllowlist = (
  entries: ReadonlyArray<string>,
): { readonly ok: true; readonly origins: ReadonlyArray<string> } | { readonly ok: false; readonly reason: string } => {
  if (entries.length > MAX_SANDBOX_ALLOWLIST_ORIGINS) {
    return { ok: false, reason: `at most ${MAX_SANDBOX_ALLOWLIST_ORIGINS} allowed origins are permitted` }
  }
  const result = validateArtifactNetworkAllowlist(entries)
  return result.ok ? { ok: true, origins: result.origins } : { ok: false, reason: result.reason }
}

/** Builds the strict HTTP `Content-Security-Policy` header for `/v1/web/artifact-sandbox`. */
export const buildArtifactSandboxCsp = (
  nonce: string,
  networkAllowlist: ReadonlyArray<string>,
): string => {
  if (!SAFE_TOKEN_RE.test(nonce)) {
    throw new Error("Invalid CSP nonce token")
  }
  const validated = validateArtifactSandboxAllowlist(networkAllowlist)
  if (!validated.ok) {
    throw new Error(`Invalid sandbox origin allowlist: ${validated.reason}`)
  }
  const allowedOrigins = validated.origins
  const imgSrc = allowedOrigins.length > 0 ? `data: blob: ${allowedOrigins.join(" ")}` : "data: blob:"
  const connectSrc = allowedOrigins.length > 0 ? allowedOrigins.join(" ") : "'none'"
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' blob:`,
    "style-src 'unsafe-inline'",
    `img-src ${imgSrc}`,
    `connect-src ${connectSrc}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join("; ")
}

/**
 * Builds the same-origin sandbox iframe URL. The per-mount `channelId` lives in
 * the URL fragment (`#channel=...`) so it never crosses HTTP requests or logs.
 */
export const buildArtifactSandboxUrl = (
  networkAllowlist: ReadonlyArray<string>,
  channelId: string,
  cacheBust: string,
): string => {
  if (!SAFE_TOKEN_RE.test(channelId)) {
    throw new Error("Invalid bridge channelId token")
  }
  const params = new URLSearchParams()
  for (const origin of networkAllowlist) params.append("allow", origin)
  params.set("v", cacheBust)
  return `${WEB_ARTIFACT_SANDBOX_PATH}?${params.toString()}#channel=${encodeURIComponent(channelId)}`
}

/** Generates a 128-bit cryptographic hex nonce. */
export const randomSandboxNonce = (): string => {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")
}

/**
 * Builds the static HTML shell served by `/v1/web/artifact-sandbox`.
 * Contains zero artifact source code or user data; compiled app module bytes
 * arrive strictly as base64 over the `channelId`-authenticated `postMessage`
 * handshake and execute from an in-iframe `Blob` URL resolved against a nonced
 * curated import map.
 */
export const buildArtifactSandboxShellHtml = (nonce: string): string => {
  if (!SAFE_TOKEN_RE.test(nonce)) {
    throw new Error("Invalid CSP nonce token")
  }
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Artifact Sandbox</title>
<style>
:root {
  color-scheme: light dark;
}
*, *::before, *::after { box-sizing: border-box; }
html, body, #root {
  margin: 0;
  padding: 0;
  width: 100%;
  min-height: 100%;
  background: var(--background, transparent);
  color: var(--foreground, inherit);
  font-family: var(--font-sans, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
body { overflow-x: hidden; }
.ashe-artifact-error {
  padding: 16px;
  margin: 12px;
  border-radius: 10px;
  border: 1px solid var(--destructive, #dc2626);
  background: color-mix(in srgb, var(--destructive, #dc2626) 8%, transparent);
  color: var(--foreground, #18181b);
  font-size: 13px;
}
.ashe-artifact-error h3 { margin: 0 0 6px; font-size: 13px; font-weight: 600; }
.ashe-artifact-error pre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
}
</style>
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}">
(function () {
  var NONCE = ${JSON.stringify(nonce)};
  var hashParams = new URLSearchParams((window.location.hash || "").replace(/^#/, ""));
  var CHANNEL_ID = hashParams.get("channel") || "";
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(CHANNEL_ID)) {
    return;
  }

  var booted = false;
  var bootTimer = null;
  var pendingRequests = new Map();
  var reqSeq = 0;
  var listeners = new Set();
  var stateListeners = new Set();
  var commandHandlers = [];
  var namedCommands = new Map();
  var snapshot = {
    artifactId: "",
    title: "",
    description: "",
    revision: 0,
    state: {},
    stateVersion: 0,
    theme: "light",
  };

  function post(payload) {
    window.parent.postMessage(Object.assign({ channelId: CHANNEL_ID }, payload), "*");
  }

  function notifyListeners(stateChanged) {
    listeners.forEach(function (fn) {
      try { fn(); } catch (_) {}
    });
    if (stateChanged) {
      stateListeners.forEach(function (fn) {
        try { fn(snapshot.state, snapshot.stateVersion); } catch (_) {}
      });
    }
  }

  function applyTheme(theme, cssVars) {
    var root = document.documentElement;
    if (theme === "dark") root.classList.add("dark");
    else root.classList.remove("dark");
    root.setAttribute("data-theme", theme);
    root.style.colorScheme = theme;
    if (cssVars && typeof cssVars === "object") {
      Object.keys(cssVars).forEach(function (key) {
        if (/^--[A-Za-z0-9_-]+$/.test(key) && typeof cssVars[key] === "string") {
          root.style.setProperty(key, cssVars[key]);
        }
      });
    }
    snapshot = Object.assign({}, snapshot, { theme: theme });
    notifyListeners(false);
  }

  function sendRequest(type, payload) {
    return new Promise(function (resolve, reject) {
      var requestId = "r_" + (++reqSeq);
      pendingRequests.set(requestId, { resolve: resolve, reject: reject });
      post(Object.assign({ type: type, requestId: requestId }, payload));
    });
  }

  var sdk = {
    get artifactId() { return snapshot.artifactId; },
    get title() { return snapshot.title; },
    get description() { return snapshot.description; },
    get revision() { return snapshot.revision; },
    get state() { return snapshot.state; },
    get stateVersion() { return snapshot.stateVersion; },
    get theme() { return snapshot.theme; },
    getSnapshot: function () { return snapshot; },
    subscribe: function (listener) {
      listeners.add(listener);
      return function () { listeners.delete(listener); };
    },
    onState: function (listener) {
      stateListeners.add(listener);
      return function () { stateListeners.delete(listener); };
    },
    setState: function (nextState) {
      return sendRequest("state_set", { mode: "replace", state: nextState, expectedStateVersion: snapshot.stateVersion });
    },
    patchState: function (patch) {
      return sendRequest("state_set", { mode: "patch", state: patch, expectedStateVersion: snapshot.stateVersion });
    },
    emitEvent: function (input) {
      var ev = input && typeof input === "object" ? input : {};
      return sendRequest("event_emit", {
        eventType: String(ev.eventType || "event"),
        summary: String(ev.summary || ""),
        payload: ev.payload === undefined ? null : ev.payload,
        delivery: ev.delivery === "queue" ? "queue" : "steer",
      });
    },
    onCommand: function (handler) {
      if (typeof handler !== "function") return function () {};
      commandHandlers.push(handler);
      return function () {
        var idx = commandHandlers.indexOf(handler);
        if (idx >= 0) commandHandlers.splice(idx, 1);
      };
    },
    registerCommand: function (name, handler) {
      if (typeof name !== "string" || typeof handler !== "function") return function () {};
      namedCommands.set(name, handler);
      return function () {
        if (namedCommands.get(name) === handler) namedCommands.delete(name);
      };
    },
  };

  window.asheArtifact = sdk;
  window.__ASHE_ARTIFACT_BRIDGE__ = {
    sdk: sdk,
    reportReady: function () { post({ type: "ready" }); },
    reportError: function (message) { post({ type: "runtime_error", message: String(message) }); },
  };

  function renderFatal(titleText, detailText) {
    var root = document.getElementById("root");
    if (!root) return;
    root.textContent = "";
    var box = document.createElement("div");
    box.className = "ashe-artifact-error";
    var heading = document.createElement("h3");
    heading.textContent = titleText;
    var pre = document.createElement("pre");
    pre.textContent = detailText;
    box.appendChild(heading);
    box.appendChild(pre);
    root.appendChild(box);
  }

  function decodeBase64Bytes(b64) {
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function moduleBlobUrl(source) {
    return URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  }

  async function executeIncomingCommand(requestId, command, args) {
    try {
      var named = namedCommands.get(command);
      if (named) {
        var val = await named(args);
        post({ type: "command_result", requestId: requestId, result: { ok: true, value: val === undefined ? null : val } });
        return;
      }
      if (commandHandlers.length > 0) {
        var handler = commandHandlers[commandHandlers.length - 1];
        var res = await handler(command, args);
        post({ type: "command_result", requestId: requestId, result: { ok: true, value: res === undefined ? null : res } });
        return;
      }
      post({
        type: "command_result",
        requestId: requestId,
        result: { ok: false, code: "unknown_command", message: "No handler registered for command " + JSON.stringify(command) },
      });
    } catch (err) {
      post({
        type: "command_result",
        requestId: requestId,
        result: { ok: false, code: "command_failed", message: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var msg = event.data;
    if (!msg || typeof msg !== "object" || msg.channelId !== CHANNEL_ID) return;

    if (msg.type === "runtime_init" && !booted) {
      booted = true;
      if (bootTimer !== null) {
        clearInterval(bootTimer);
        bootTimer = null;
      }
      try {
        var meta = msg.meta && typeof msg.meta === "object" ? msg.meta : {};
        snapshot = Object.assign({}, snapshot, {
          artifactId: typeof meta.artifactId === "string" ? meta.artifactId : "",
          title: typeof meta.title === "string" ? meta.title : "",
          description: typeof meta.description === "string" ? meta.description : "",
          revision: typeof meta.revision === "number" ? meta.revision : 0,
          state: msg.initialState !== undefined ? msg.initialState : {},
          stateVersion: typeof msg.stateVersion === "number" ? msg.stateVersion : 0,
        });
        if (snapshot.title) document.title = snapshot.title;
        if (msg.theme) applyTheme(msg.theme === "dark" ? "dark" : "light", msg.cssVars);

        if (typeof msg.bundleBase64 !== "string" || !/^[A-Za-z0-9+/=]*$/.test(msg.bundleBase64)) {
          throw new Error("Compiled artifact bundle must be pure base64");
        }
        var modules = msg.modules;
        var reactUrl = moduleBlobUrl(modules.react);
        var jsxUrl = moduleBlobUrl(modules.jsxRuntime);
        var domUrl = moduleBlobUrl(modules.reactDomClient);
        var lucideUrl = moduleBlobUrl(modules.lucideReact);
        var sdkUrl = moduleBlobUrl(modules.artifactSdk);
        var appBytes = decodeBase64Bytes(msg.bundleBase64);
        var appUrl = URL.createObjectURL(new Blob([appBytes], { type: "text/javascript" }));

        var importMap = document.createElement("script");
        importMap.type = "importmap";
        importMap.nonce = NONCE;
        importMap.textContent = JSON.stringify({
          imports: {
            "react": reactUrl,
            "react/jsx-runtime": jsxUrl,
            "react-dom/client": domUrl,
            "lucide-react": lucideUrl,
            "@ashe-agent/artifact-sdk": sdkUrl,
          },
        });
        document.head.appendChild(importMap);

        var loader = document.createElement("script");
        loader.type = "module";
        loader.nonce = NONCE;
        loader.textContent = [
          'import React from "react";',
          'import { createRoot } from "react-dom/client";',
          'const bridge = window.__ASHE_ARTIFACT_BRIDGE__;',
          'class ArtifactErrorBoundary extends React.Component {',
          '  constructor(props) { super(props); this.state = { error: null }; }',
          '  static getDerivedStateFromError(error) { return { error }; }',
          '  componentDidCatch(error) { bridge.reportError(error instanceof Error ? error.message : String(error)); }',
          '  render() {',
          '    if (this.state.error) {',
          '      return React.createElement("div", { className: "ashe-artifact-error" },',
          '        React.createElement("h3", null, "Artifact runtime error"),',
          '        React.createElement("pre", null, this.state.error instanceof Error ? this.state.error.message : String(this.state.error))',
          '      );',
          '    }',
          '    return this.props.children;',
          '  }',
          '}',
          '(async () => {',
          '  try {',
          '    const mod = await import(' + JSON.stringify(appUrl) + ');',
          '    const Component = mod.default || mod.App;',
          '    if (typeof Component !== "function") throw new Error("Custom artifact module must export a default React component");',
          '    const root = createRoot(document.getElementById("root"));',
          '    root.render(React.createElement(ArtifactErrorBoundary, null, React.createElement(Component, { artifact: bridge.sdk })));',
          '    bridge.reportReady();',
          '  } catch (err) {',
          '    const text = err instanceof Error ? err.message : String(err);',
          '    bridge.reportError(text);',
          '    const el = document.getElementById("root");',
          '    if (el) {',
          '      el.textContent = "";',
          '      const box = document.createElement("div");',
          '      box.className = "ashe-artifact-error";',
          '      const h = document.createElement("h3");',
          '      h.textContent = "Failed to mount artifact";',
          '      const p = document.createElement("pre");',
          '      p.textContent = text;',
          '      box.appendChild(h); box.appendChild(p); el.appendChild(box);',
          '    }',
          '  }',
          '})();',
        ].join("\\n");
        document.body.appendChild(loader);
      } catch (err) {
        var detail = err instanceof Error ? err.message : String(err);
        renderFatal("Failed to bootstrap artifact", detail);
        post({ type: "runtime_error", message: detail });
      }
      return;
    }

    if (msg.type === "state_update") {
      if (typeof msg.stateVersion === "number" && msg.stateVersion >= snapshot.stateVersion) {
        snapshot = Object.assign({}, snapshot, { state: msg.state, stateVersion: msg.stateVersion });
        notifyListeners(true);
      }
      return;
    }

    if (msg.type === "meta_update") {
      snapshot = Object.assign({}, snapshot, {
        title: typeof msg.title === "string" ? msg.title : snapshot.title,
        description: typeof msg.description === "string" ? msg.description : snapshot.description,
      });
      if (snapshot.title) document.title = snapshot.title;
      notifyListeners(false);
      return;
    }

    if (msg.type === "theme_update") {
      applyTheme(msg.theme === "dark" ? "dark" : "light", msg.cssVars);
      return;
    }

    if (msg.type === "response" && typeof msg.requestId === "string") {
      var waiter = pendingRequests.get(msg.requestId);
      if (waiter) {
        pendingRequests.delete(msg.requestId);
        if (msg.ok) waiter.resolve(msg.value);
        else waiter.reject(new Error(msg.error || "Request failed"));
      }
      return;
    }

    if (msg.type === "command" && typeof msg.requestId === "string" && typeof msg.command === "string") {
      void executeIncomingCommand(msg.requestId, msg.command, msg.args);
    }
  });

  var bootAttempts = 0;
  function signalBoot() {
    if (booted || bootAttempts >= 200) {
      if (bootTimer !== null) {
        clearInterval(bootTimer);
        bootTimer = null;
      }
      return;
    }
    bootAttempts += 1;
    post({ type: "bootstrap_ready" });
  }
  signalBoot();
  bootTimer = setInterval(signalBoot, 50);
})();
</script>
</body>
</html>`
}
