import { Schema } from "effect"
import {
  ModelId,
  NullablePath,
  PositiveInt,
  WebSocketUrl,
  configFileInput,
  configuration,
  homeInput,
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
    default: () => null,
  }),
  cliTokenFile: configuration({
    description: "Optional path of the protected file holding the API token the aa CLI authenticates with.",
    env: "ASHE_AGENT_CLI_TOKEN_FILE",
    codec: "string",
    schema: NullablePath,
    processes: cli,
    default: () => null,
  }),
  cliToken: {
    class: "protected",
    description: "API token the aa CLI authenticates with.",
    file: "cliTokenFile",
    schema: Schema.String,
    processes: cli,
  } satisfies ProtectedInput<typeof Schema.String, CliProcess>,
  cliHarnessBin: configuration({
    description: "Optional path of the ashe-agent executable spawned by `aa exec --local`.",
    env: "ASHE_AGENT_CLI_HARNESS_BIN",
    codec: "string",
    schema: NullablePath,
    processes: cli,
    default: () => null,
  }),
  cliDefaultModel: configuration({
    description: "Optional default <provider>/<model> id selected by the aa CLI when creating sessions.",
    env: "ASHE_AGENT_CLI_DEFAULT_MODEL",
    codec: "string",
    schema: Schema.NullOr(ModelId),
    processes: cli,
    default: () => null,
  }),
  cliDefaultTitle: configuration({
    description: "Optional default title key selected by the aa CLI when creating sessions.",
    env: "ASHE_AGENT_CLI_DEFAULT_TITLE",
    codec: "string",
    schema: Schema.NullOr(Schema.NonEmptyString),
    processes: cli,
    default: () => null,
  }),
  cliMaxCheckpointWindowSize: configuration({
    description: "Optional default maxCheckpointWindowSize selected by the aa CLI when creating sessions.",
    env: "ASHE_AGENT_CLI_MAX_CHECKPOINT_WINDOW_SIZE",
    codec: "json",
    schema: Schema.NullOr(PositiveInt),
    processes: cli,
    default: () => null,
  }),
} as const satisfies Record<string, Input<CliProcess>>

export type CliCatalog = typeof cliCatalog
