import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { both, composeInputCatalogs, configuration, profileInput } from "../src/inputs/index.ts"
import { composeSignalCatalogs, type SignalSlice } from "../src/telemetry/index.ts"

describe("platform catalog composition", () => {
  test("composeInputCatalogs unions process lists for identical shared inputs and rejects collisions", () => {
    const sliceA = {
      profile: profileInput(["serve"]),
      alpha: configuration({
        description: "Alpha setting.",
        env: "APP_ALPHA",
        codec: "string",
        schema: Schema.String,
        processes: ["serve"],
        defaults: both(() => "a"),
      }),
    }
    const sliceB = {
      profile: profileInput(["webServe"]),
      beta: configuration({
        description: "Beta setting.",
        env: "APP_BETA",
        codec: "string",
        schema: Schema.String,
        processes: ["webServe"],
        defaults: both(() => "b"),
      }),
    }
    const composed = composeInputCatalogs([sliceA, sliceB])
    expect(composed.profile?.processes).toEqual(["serve", "webServe"])
    expect(Object.keys(composed)).toEqual(["profile", "alpha", "beta"])

    // Duplicate env var across distinct keys fails closed
    expect(() =>
      composeInputCatalogs([
        sliceA,
        {
          gamma: configuration({
            description: "Conflicting env.",
            env: "APP_ALPHA",
            codec: "string",
            schema: Schema.String,
            processes: ["webServe"],
            defaults: both(() => "g"),
          }),
        },
      ]),
    ).toThrow(/duplicate environment variable APP_ALPHA/)

    // Conflicting description for same key fails closed
    expect(() =>
      composeInputCatalogs([
        sliceA,
        {
          alpha: configuration({
            description: "Different description.",
            env: "APP_ALPHA",
            codec: "string",
            schema: Schema.String,
            processes: ["webServe"],
            defaults: both(() => "a"),
          }),
        },
      ]),
    ).toThrow(/conflicting input definition/)

    // Conflicting schema for same key fails closed
    expect(() =>
      composeInputCatalogs([
        sliceA,
        {
          alpha: configuration({
            description: "Alpha setting.",
            env: "APP_ALPHA",
            codec: "string",
            schema: Schema.Literals(["a", "b"]),
            processes: ["webServe"],
            defaults: both(() => "a" as const),
          }),
        },
      ]),
    ).toThrow(/conflicting input definition/)

    // Conflicting default value for same key fails closed
    expect(() =>
      composeInputCatalogs([
        sliceA,
        {
          alpha: configuration({
            description: "Alpha setting.",
            env: "APP_ALPHA",
            codec: "string",
            schema: Schema.String,
            processes: ["webServe"],
            defaults: both(() => "different"),
          }),
        },
      ]),
    ).toThrow(/conflicting input definition/)

    // Conflicting default profile scope (both vs developmentOnly) fails closed
    expect(() =>
      composeInputCatalogs([
        sliceA,
        {
          alpha: configuration({
            description: "Alpha setting.",
            env: "APP_ALPHA",
            codec: "string",
            schema: Schema.String,
            processes: ["webServe"],
            defaults: { development: () => "a" },
          }),
        },
      ]),
    ).toThrow(/conflicting input definition/)

    // Conflicting home-scoped path default fails closed
    expect(() =>
      composeInputCatalogs([
        {
          path: configuration({
            description: "Path setting.",
            env: "APP_PATH",
            codec: "string",
            schema: Schema.String,
            processes: ["serve"],
            defaults: both((dirs) => `${dirs.asheAgentHome ?? dirs.stateHome}/one`),
          }),
        },
        {
          path: configuration({
            description: "Path setting.",
            env: "APP_PATH",
            codec: "string",
            schema: Schema.String,
            processes: ["webServe"],
            defaults: both((dirs) => `${dirs.stateHome}/one`),
          }),
        },
      ]),
    ).toThrow(/conflicting input definition/)

    // Protected input referencing an unknown file key fails closed
    expect(() =>
      composeInputCatalogs([
        {
          secret: {
            class: "protected",
            description: "Secret token.",
            schema: Schema.String,
            file: "missingFileKey",
            processes: ["serve"],
          },
        },
      ]),
    ).toThrow(/references unknown configuration file key missingFileKey/)
  })

  test("composeSignalCatalogs merges distinct slices and fails closed on conflicts or duplicates", () => {
    const sliceA: SignalSlice = {
      errorClasses: ["internal", "err_a"],
      attributes: {
        "error.type": { type: "string", values: ["internal", "err_a"], description: "Error class." },
        "a.op": { type: "string", values: ["x"], description: "Op A." },
      },
      spans: { "a.span": { description: "Span A.", attributes: ["a.op", "error.type"] } },
      metrics: {},
      logs: {},
    }
    const sliceB: SignalSlice = {
      errorClasses: ["internal", "err_b"],
      attributes: {
        "error.type": { type: "string", values: ["internal", "err_b"], description: "Error class." },
        "b.op": { type: "string", values: ["y"], description: "Op B." },
      },
      spans: { "b.span": { description: "Span B.", attributes: ["b.op", "error.type"] } },
      metrics: {},
      logs: {},
    }
    const composed = composeSignalCatalogs(1, [sliceA, sliceB])
    expect(composed.errorClasses).toEqual(["internal", "err_a", "err_b"])
    expect(composed.attributes["error.type"]?.values).toEqual(["internal", "err_a", "err_b"])
    expect(Object.keys(composed.spans)).toEqual(["a.span", "b.span"])

    // Duplicate span name fails closed
    expect(() => composeSignalCatalogs(1, [sliceA, sliceA])).toThrow(/duplicate telemetry span/)

    // Conflicting attribute definition fails closed
    expect(() =>
      composeSignalCatalogs(1, [
        sliceA,
        {
          errorClasses: [],
          attributes: { "a.op": { type: "int", description: "Conflicting type." } },
          spans: {},
          metrics: {},
          logs: {},
        },
      ]),
    ).toThrow(/conflicting telemetry attribute/)
  })
})
