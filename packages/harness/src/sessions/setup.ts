import { ErrorCode } from "@ashe-agent/protocol"
import { untitledTitle } from "../titles/registry.ts"
import { ProtocolError } from "../server/websocket.ts"
import type { SessionSetup } from "./hub.ts"

/** Session setup with only the synthetic untitled title, no user instructions, and empty catalogs. */
export const noTitles: SessionSetup = {
  resolve: (title) => {
    if (title !== null) throw new ProtocolError({ code: ErrorCode.invalidInput, message: `no title ${title}` })
    return untitledTitle
  },
  userInstructions: () => null,
  catalogs: () => ({ skills: null, codeMode: null }),
  titles: () => ({ titles: [], defaultTitle: null }),
}
