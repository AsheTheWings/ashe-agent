import { Schema } from "effect"
import {
  AbsolutePath,
  ModelId,
  NullablePath,
  Origin,
  PositiveInt,
  WebSocketUrl,
  both,
  configFileInput,
  configuration,
  homeInput,
  scoped,
  type Input,
  type ProtectedInput,
} from "@ashe-agent/platform/inputs"

export type CliProcess = "cli"

const cli: ReadonlyArray<CliProcess> = ["cli"]

export const cliCatalog = {
  home: homeInput(cli),
  cliConfigFile: configFileInput({
    env: "ASHE_AGENT_CLI_CONFIG_FILE",
    description: "Path of the aa CLI JSON config file, an overlay layer of CLI inputs.",
    defaultFileName: "cli.json",
    processes: cli,
  }),
  cliServerUrl: configuration({
    description: "WebSocket URL of the harness server the aa CLI connects to.",
    env: "ASHE_AGENT_CLI_SERVER_URL",
    codec: "string",
    schema: Schema.NullOr(WebSocketUrl),
    processes: cli,
    defaults: both(() => null),
  }),
  cliOrigin: configuration({
    description: "Optional HTTP origin header sent by the aa CLI during development-password sign-in.",
    env: "ASHE_AGENT_CLI_ORIGIN",
    codec: "string",
    schema: Schema.NullOr(Origin),
    processes: cli,
    defaults: both(() => null),
  }),
  cliTokenFile: configuration({
    description: "Optional path of the protected file holding the API token the aa CLI authenticates with.",
    env: "ASHE_AGENT_CLI_TOKEN_FILE",
    codec: "string",
    schema: NullablePath,
    processes: cli,
    defaults: both(() => null),
  }),
  cliToken: {
    class: "protected",
    description: "API token the aa CLI authenticates with.",
    file: "cliTokenFile",
    schema: Schema.String,
    processes: cli,
  } satisfies ProtectedInput<typeof Schema.String, CliProcess>,
  cliStateDir: configuration({
    description: "Directory holding the aa CLI's local client state such as development login credentials.",
    env: "ASHE_AGENT_CLI_STATE_DIR",
    codec: "string",
    schema: AbsolutePath,
    processes: cli,
    defaults: both((dirs) => scoped(dirs, "cli", `${dirs.stateHome}/ashe-agent/cli`)),
  }),
  cliHarnessBin: configuration({
    description: "Optional path of the ashe-agent executable spawned by `aa exec --local`.",
    env: "ASHE_AGENT_CLI_HARNESS_BIN",
    codec: "string",
    schema: NullablePath,
    processes: cli,
    defaults: both(() => null),
  }),
  cliDefaultModel: configuration({
    description: "Optional default <provider>/<model> id selected by the aa CLI when creating sessions.",
    env: "ASHE_AGENT_CLI_DEFAULT_MODEL",
    codec: "string",
    schema: Schema.NullOr(ModelId),
    processes: cli,
    defaults: both(() => null),
  }),
  cliDefaultTitle: configuration({
    description: "Optional default title key selected by the aa CLI when creating sessions.",
    env: "ASHE_AGENT_CLI_DEFAULT_TITLE",
    codec: "string",
    schema: Schema.NullOr(Schema.NonEmptyString),
    processes: cli,
    defaults: both(() => null),
  }),
  cliMaxCheckpointWindowSize: configuration({
    description: "Optional default maxCheckpointWindowSize selected by the aa CLI when creating sessions.",
    env: "ASHE_AGENT_CLI_MAX_CHECKPOINT_WINDOW_SIZE",
    codec: "json",
    schema: Schema.NullOr(PositiveInt),
    processes: cli,
    defaults: both(() => null),
  }),
} as const satisfies Record<string, Input<CliProcess>>

export type CliCatalog = typeof cliCatalog
