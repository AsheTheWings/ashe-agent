import { describe, expect, test } from "bun:test"
import Ajv2020 from "ajv/dist/2020"
import { Arbitrary, Effect, Result, Schema } from "effect"
import { jsonSchemaRoots, toJsonSchema } from "../src/json-schema.ts"

/**
 * The generated JSON Schema and the Effect decoder must accept and reject
 * the same values. Valid values come from each schema's Arbitrary; invalid
 * candidates replace one node of a valid value, chosen uniformly among all
 * its nodes, with a boundary value or arbitrary JSON, or delete one object
 * key. ASHE_AGENT_TEST_SEED reproduces a run.
 */
declare const ASHE_AGENT_TEST_SEED: string | undefined

/** The task runner defines the seed at build time, so the test reads no process configuration. */
const seed = Number(
  typeof ASHE_AGENT_TEST_SEED === "undefined" ? Math.floor(Math.random() * 2 ** 31) : ASHE_AGENT_TEST_SEED,
)
const validRuns = 25
const corruptSamples = 20
const corruptionsPerSample = 3

const boundaryValues: ReadonlyArray<unknown> = [0, -1, 1, 1.5, -0.5, 2 ** 53, "", " ", "x", null, true, false, [], {}, ["x"], { x: 1 }]

const shallowPrimitive = Schema.Union([Schema.Null, Schema.Boolean, Schema.Finite, Schema.String])
const shallowReplacement = Schema.Union([
  shallowPrimitive,
  Schema.Array(shallowPrimitive).check(Schema.isMaxLength(3)),
  Schema.Record(Schema.String, shallowPrimitive),
])

type Path = ReadonlyArray<string | number>

/** Pick one node path uniformly from `value` without allocating intermediate path arrays. */
const pickPath = (value: unknown, pick: number): Path => {
  const stack: Array<string | number> = []
  let chosen: Array<string | number> = []
  let count = 0
  let state = (pick | 0) ^ 0x9e3779b9
  const nextRand = () => {
    state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x297a2d39) | 0
    return (state >>> 0) % count
  }
  const visit = (node: unknown): void => {
    count++
    if (count === 1 || nextRand() === 0) chosen = stack.slice()
    if (typeof node !== "object" || node === null) return
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        stack.push(i)
        visit(node[i])
        stack.pop()
      }
      return
    }
    for (const key of Object.keys(node)) {
      stack.push(key)
      visit((node as Record<string, unknown>)[key])
      stack.pop()
    }
  }
  visit(value)
  return chosen
}

const update = (value: unknown, path: Path, change: (parent: any, key: string | number) => void): unknown => {
  if (path.length === 0) return value
  const copy: any = Array.isArray(value) ? [...(value as Array<unknown>)] : { ...(value as object) }
  const [key, ...rest] = path as [string | number, ...Array<string | number>]
  if (rest.length === 0) change(copy, key)
  else copy[key] = update(copy[key], rest, change)
  return copy
}

/** One corruption of `value`, selected by `pick` and `replacement`. */
const corrupt = (value: unknown, replacement: unknown, pick: number): unknown => {
  const path = pickPath(value, pick)
  const swap = (pick >> 8) % 2 === 0 ? boundaryValues[(pick >> 9) % boundaryValues.length] : replacement
  if (path.length === 0) return swap
  const removeKey = (pick >> 12) % 4 === 0 && typeof path[path.length - 1] === "string"
  return update(value, path, (parent, key) => {
    if (removeKey) delete parent[key]
    else parent[key] = swap
  })
}

const ajv = new Ajv2020({ strict: false, allErrors: false })
const replacementArbitrary = Arbitrary.schema(shallowReplacement)
const pickArbitrary = Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 ** 30 })))

describe(`protocol JSON Schema and decoder agree (seed ${seed})`, () => {
  for (const [name, schema] of Object.entries(jsonSchemaRoots())) {
    const validate = ajv.compile(toJsonSchema(schema))
    const decode = Schema.decodeUnknownResult(schema as Schema.Codec<unknown, unknown>, { onExcessProperty: "error" })
    const agree = (value: unknown) => Result.isSuccess(decode(value)) === validate(value)
    const values = Arbitrary.schema(schema as Schema.Codec<unknown, unknown>)

    test(`${name} accepts generated values`, async () => {
      const result = await Effect.runPromise(
        Arbitrary.checkEffect(values, (value) => Result.isSuccess(decode(value)) && validate(value), {
          runs: validRuns,
          seed,
        }),
      )
      expect(Arbitrary.formatCheckFailure(result) ?? "passed", `seed ${seed}`).toBe("passed")
    }, 20_000)

    test(`${name} rejects corrupted values the same way`, async () => {
      const candidates = Arbitrary.all([values, replacementArbitrary, pickArbitrary])
      const result = await Effect.runPromise(
        Arbitrary.checkEffect(
          candidates,
          ([value, replacement, pick]) => {
            for (let i = 0; i < corruptionsPerSample; i++) {
              const stepPick = (pick + Math.imul(i, 2654435761)) & 0x3fffffff
              if (!agree(corrupt(value, replacement, stepPick))) return false
            }
            return true
          },
          { runs: corruptSamples, seed },
        ),
      )
      expect(Arbitrary.formatCheckFailure(result) ?? "passed", `seed ${seed}`).toBe("passed")
    }, 20_000)
  }
})
