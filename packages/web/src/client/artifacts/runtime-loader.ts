/**
 * Loads and caches the pre-bundled curated browser runtime modules served from
 * `/artifact-runtime/` alongside the `@ashe-agent/artifact-sdk` ESM source used
 * inside sandboxed custom app iframes.
 */
export type CuratedRuntimeModules = {
  readonly react: string
  readonly jsxRuntime: string
  readonly reactDomClient: string
  readonly lucideReact: string
  readonly artifactSdk: string
}

/**
 * Pure ESM source for `@ashe-agent/artifact-sdk`, importing only `"react"` so it
 * shares the exact same React instance as the sandboxed custom app and `react-dom/client`.
 */
export const ARTIFACT_SDK_MODULE_SOURCE = `
import { useEffect, useState } from "react";

function getBridge() {
  const b = window.__ASHE_ARTIFACT_BRIDGE__;
  if (!b) throw new Error("Artifact runtime bridge is not initialized");
  return b;
}

export function getArtifactSdk() {
  return getBridge().sdk;
}

export function useArtifact() {
  const sdk = getArtifactSdk();
  const [snapshot, setSnapshot] = useState(() => sdk.getSnapshot());
  useEffect(() => {
    setSnapshot(sdk.getSnapshot());
    return sdk.subscribe(() => setSnapshot(sdk.getSnapshot()));
  }, [sdk]);
  return {
    artifactId: snapshot.artifactId,
    title: snapshot.title,
    description: snapshot.description,
    revision: snapshot.revision,
    state: snapshot.state,
    stateVersion: snapshot.stateVersion,
    theme: snapshot.theme,
    setState: sdk.setState,
    patchState: sdk.patchState,
    emitEvent: sdk.emitEvent,
    onState: sdk.onState,
    onCommand: sdk.onCommand,
    registerCommand: sdk.registerCommand,
  };
}

export function useArtifactState(initialFallback) {
  const art = useArtifact();
  const value = art.state === undefined ? initialFallback : art.state;
  return [value, art.setState, art.patchState, art.stateVersion];
}

export default {
  getArtifactSdk,
  useArtifact,
  useArtifactState,
};
`.trim()

let cachedRuntimePromise: Promise<CuratedRuntimeModules> | null = null

const fetchRuntimeModule = async (path: string): Promise<string> => {
  const response = await fetch(path, { credentials: "same-origin" })
  if (!response.ok) {
    throw new Error(`Failed to load artifact runtime module ${path} (${response.status})`)
  }
  return await response.text()
}

export const loadCuratedRuntimeModules = (): Promise<CuratedRuntimeModules> => {
  if (cachedRuntimePromise !== null) return cachedRuntimePromise
  const pending = Promise.all([
    fetchRuntimeModule("/artifact-runtime/react.mjs"),
    fetchRuntimeModule("/artifact-runtime/react-jsx-runtime.mjs"),
    fetchRuntimeModule("/artifact-runtime/react-dom-client.mjs"),
    fetchRuntimeModule("/artifact-runtime/lucide-react.mjs"),
  ])
    .then(([react, jsxRuntime, reactDomClient, lucideReact]) => ({
      react,
      jsxRuntime,
      reactDomClient,
      lucideReact,
      artifactSdk: ARTIFACT_SDK_MODULE_SOURCE,
    }))
    .catch((error) => {
      if (cachedRuntimePromise === pending) cachedRuntimePromise = null
      throw error
    })
  cachedRuntimePromise = pending
  return pending
}

export const clearCuratedRuntimeCache = () => {
  cachedRuntimePromise = null
}
