import { describe, expect, test } from "bun:test"
import { newToken, tokenKind } from "../src/auth/tokens.ts"
import { senderOwner } from "../src/sessions/hub-helpers.ts"

describe("tokens", () => {
  test("API tokens are recognized by prefix and shape", () => {
    expect(tokenKind(newToken("api"))).toBe("api")
    expect(tokenKind(`aaa_${"a".repeat(43)}`)).toBeNull()
    expect(tokenKind(`aar_${"a".repeat(43)}`)).toBeNull()
    expect(tokenKind("aat_short")).toBeNull()
    expect(tokenKind("")).toBeNull()
    expect(tokenKind(`xyz_${"a".repeat(43)}`)).toBeNull()
  })

  test("tokens are unique", () => {
    expect(newToken("api")).not.toBe(newToken("api"))
  })

  test("senderOwner maps token and named remote principals to distinct owner scopes", () => {
    expect(senderOwner({ kind: "token", tokenId: "tok-1", name: "cli" })).toBe("token:tok-1")
    expect(senderOwner({ kind: "remote", remoteId: "hr-1", label: "web" })).toBe("remote:default:hr-1")
    expect(senderOwner({ kind: "remote", remoteId: "hr-1", connectionName: "hub-a", label: "web" })).toBe("remote:hub-a:hr-1")
    expect(senderOwner({ kind: "remote", remoteId: "hr-1", connectionName: "hub-b", label: "web" })).toBe("remote:hub-b:hr-1")
  })
})
