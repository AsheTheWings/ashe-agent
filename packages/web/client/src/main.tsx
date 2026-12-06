import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { App } from "./client/App.tsx"
import { ClientProvider } from "./app/client-context.tsx"
import { initTheme } from "./app/theme/useTheme.ts"
import { browserPorts } from "./session/browser-ports.ts"
import { SessionClient } from "./session/client.ts"
import { serverEndpoint } from "./session/server-endpoint.ts"
import "./index.css"

initTheme()

const client = new SessionClient(browserPorts(serverEndpoint(window.location.origin)))
client.resume()

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ClientProvider client={client}>
      <App />
    </ClientProvider>
  </StrictMode>,
)
