import m0001 from "../../migrations/0001_checkpoints.sql" with { type: "text" }
import m0002 from "../../migrations/0002_credentials.sql" with { type: "text" }
import m0003 from "../../migrations/0003_sessions.sql" with { type: "text" }
import m0004 from "../../migrations/0004_turn_windows.sql" with { type: "text" }
import m0005 from "../../migrations/0005_session_grants.sql" with { type: "text" }
import m0006 from "../../migrations/0006_agent_settings.sql" with { type: "text" }
import m0007 from "../../migrations/0007_session_directories.sql" with { type: "text" }
import m0008 from "../../migrations/0008_session_data.sql" with { type: "text" }
import m0009 from "../../migrations/0009_session_agents.sql" with { type: "text" }
import m0010 from "../../migrations/0010_reasoning_efforts.sql" with { type: "text" }
import m0011 from "../../migrations/0011_turn_causes.sql" with { type: "text" }
import m0012 from "../../migrations/0012_checkpoint_windows.sql" with { type: "text" }
import m0013 from "../../migrations/0013_first_message_columns.sql" with { type: "text" }
import m0014 from "../../migrations/0014_developer_components.sql" with { type: "text" }
import m0015 from "../../migrations/0015_waiting_input.sql" with { type: "text" }
import m0016 from "../../migrations/0016_sessions_without_windows.sql" with { type: "text" }
import m0017 from "../../migrations/0017_snapshots.sql" with { type: "text" }
import m0018 from "../../migrations/0018_pending_restores.sql" with { type: "text" }
import m0019 from "../../migrations/0019_session_generations.sql" with { type: "text" }
import m0020 from "../../migrations/0020_timeline_entries.sql" with { type: "text" }
import m0021 from "../../migrations/0021_chat_boundaries.sql" with { type: "text" }
import m0022 from "../../migrations/0022_context_turns.sql" with { type: "text" }
import m0023 from "../../migrations/0023_research_baseline_versions.sql" with { type: "text" }
import m0024 from "../../migrations/0024_password_removal.sql" with { type: "text" }
import m0025 from "../../migrations/0025_github_logins.sql" with { type: "text" }
import m0026 from "../../migrations/0026_turn_membership.sql" with { type: "text" }
import m0027 from "../../migrations/0027_context_workflows.sql" with { type: "text" }
import m0028 from "../../migrations/0028_semantic_history.sql" with { type: "text" }
import m0029 from "../../migrations/0029_tool_ownership.sql" with { type: "text" }
import m0030 from "../../migrations/0030_communication.sql" with { type: "text" }
import m0031 from "../../migrations/0031_subscription_operation_ownership.sql" with { type: "text" }
import m0032 from "../../migrations/0032_content_pipeline.sql" with { type: "text" }
import m0033 from "../../migrations/0033_model_provider_usage.sql" with { type: "text" }
import m0034 from "../../migrations/0034_input_receipts.sql" with { type: "text" }
import m0035 from "../../migrations/0035_history_operations.sql" with { type: "text" }
import m0036 from "../../migrations/0036_harness_identity.sql" with { type: "text" }
import m0037 from "../../migrations/0037_semantic_entry_kinds.sql" with { type: "text" }
import m0038 from "../../migrations/0038_model_call_usage_details.sql" with { type: "text" }
import m0039 from "../../migrations/0039_session_titles.sql" with { type: "text" }
import m0040 from "../../migrations/0040_subscription_bundled_cursor.sql" with { type: "text" }
import m0041 from "../../migrations/0041_coalesced_input_receipts.sql" with { type: "text" }
import m0042 from "../../migrations/0042_retry_turn_cause.sql" with { type: "text" }
import m0043 from "../../migrations/0043_subscription_notification_timeout.sql" with { type: "text" }
import m0044 from "../../migrations/0044_workflow_started.sql" with { type: "text" }
import m0045 from "../../migrations/0045_titles_and_model_selection.sql" with { type: "text" }
import m0046 from "../../migrations/0046_event_field_names.sql" with { type: "text" }
import m0047 from "../../migrations/0047_artifacts.sql" with { type: "text" }
import m0048 from "../../migrations/0048_client_primitives.sql" with { type: "text" }
import m0049 from "../../migrations/0049_remove_artifacts.sql" with { type: "text" }
import m0050 from "../../migrations/0050_remove_chat_boundaries.sql" with { type: "text" }
import m0051 from "../../migrations/0051_session_lifetime_usage.sql" with { type: "text" }
import m0052 from "../../migrations/0052_shared_memory.sql" with { type: "text" }
import m0053 from "../../migrations/0053_remove_browser_logins.sql" with { type: "text" }
import m0054 from "../../migrations/0054_sender_kind_remote.sql" with { type: "text" }
import m0055 from "../../migrations/0055_session_grant_action.sql" with { type: "text" }

/**
 * The migration directory `packages/harness/migrations`, embedded so a
 * compiled binary carries it. A conformance test keeps this list equal to
 * the directory's files.
 */
export const migrationFiles: ReadonlyArray<{ readonly file: string; readonly sql: string }> = [
  { file: "0001_checkpoints.sql", sql: m0001 },
  { file: "0002_credentials.sql", sql: m0002 },
  { file: "0003_sessions.sql", sql: m0003 },
  { file: "0004_turn_windows.sql", sql: m0004 },
  { file: "0005_session_grants.sql", sql: m0005 },
  { file: "0006_agent_settings.sql", sql: m0006 },
  { file: "0007_session_directories.sql", sql: m0007 },
  { file: "0008_session_data.sql", sql: m0008 },
  { file: "0009_session_agents.sql", sql: m0009 },
  { file: "0010_reasoning_efforts.sql", sql: m0010 },
  { file: "0011_turn_causes.sql", sql: m0011 },
  { file: "0012_checkpoint_windows.sql", sql: m0012 },
  { file: "0013_first_message_columns.sql", sql: m0013 },
  { file: "0014_developer_components.sql", sql: m0014 },
  { file: "0015_waiting_input.sql", sql: m0015 },
  { file: "0016_sessions_without_windows.sql", sql: m0016 },
  { file: "0017_snapshots.sql", sql: m0017 },
  { file: "0018_pending_restores.sql", sql: m0018 },
  { file: "0019_session_generations.sql", sql: m0019 },
  { file: "0020_timeline_entries.sql", sql: m0020 },
  { file: "0021_chat_boundaries.sql", sql: m0021 },
  { file: "0022_context_turns.sql", sql: m0022 },
  { file: "0023_research_baseline_versions.sql", sql: m0023 },
  { file: "0024_password_removal.sql", sql: m0024 },
  { file: "0025_github_logins.sql", sql: m0025 },
  { file: "0026_turn_membership.sql", sql: m0026 },
  { file: "0027_context_workflows.sql", sql: m0027 },
  { file: "0028_semantic_history.sql", sql: m0028 },
  { file: "0029_tool_ownership.sql", sql: m0029 },
  { file: "0030_communication.sql", sql: m0030 },
  { file: "0031_subscription_operation_ownership.sql", sql: m0031 },
  { file: "0032_content_pipeline.sql", sql: m0032 },
  { file: "0033_model_provider_usage.sql", sql: m0033 },
  { file: "0034_input_receipts.sql", sql: m0034 },
  { file: "0035_history_operations.sql", sql: m0035 },
  { file: "0036_harness_identity.sql", sql: m0036 },
  { file: "0037_semantic_entry_kinds.sql", sql: m0037 },
  { file: "0038_model_call_usage_details.sql", sql: m0038 },
  { file: "0039_session_titles.sql", sql: m0039 },
  { file: "0040_subscription_bundled_cursor.sql", sql: m0040 },
  { file: "0041_coalesced_input_receipts.sql", sql: m0041 },
  { file: "0042_retry_turn_cause.sql", sql: m0042 },
  { file: "0043_subscription_notification_timeout.sql", sql: m0043 },
  { file: "0044_workflow_started.sql", sql: m0044 },
  { file: "0045_titles_and_model_selection.sql", sql: m0045 },
  { file: "0046_event_field_names.sql", sql: m0046 },
  { file: "0047_artifacts.sql", sql: m0047 },
  { file: "0048_client_primitives.sql", sql: m0048 },
  { file: "0049_remove_artifacts.sql", sql: m0049 },
  { file: "0050_remove_chat_boundaries.sql", sql: m0050 },
  { file: "0051_session_lifetime_usage.sql", sql: m0051 },
  { file: "0052_shared_memory.sql", sql: m0052 },
  { file: "0053_remove_browser_logins.sql", sql: m0053 },
  { file: "0054_sender_kind_remote.sql", sql: m0054 },
  { file: "0055_session_grant_action.sql", sql: m0055 },
]
