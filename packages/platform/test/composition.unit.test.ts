import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { both, composeInputCatalogs, configuration, profileInput } from "../src/inputs/index.ts"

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
})
