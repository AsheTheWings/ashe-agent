import { Schema } from "effect"
import { builtinTool, EmptyArgs, type Tool, type ToolResult } from "../../agent/tools.ts"
import {
  AgentDbError,
  agentDbPermissionSubject,
  validateAgentDbName,
  validateAgentSql,
} from "../../agent-dbs/sql.ts"
import type { AgentDbParams, AgentDbStatement, AgentDbStore } from "../../agent-dbs/store.ts"
import { endSpan, recordDuration, startSpan } from "../../telemetry/signals.ts"

const SqlScalar = Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null])

const SqlParams = Schema.Union([
  Schema.Array(SqlScalar),
  Schema.Record(Schema.String, SqlScalar),
]).annotate({
  description: "Optional positional parameter array or named parameter object (string, number, boolean, or null values).",
})

const StatementItem = Schema.Struct({
  sql: Schema.NonEmptyString.annotate({ description: "One SQL statement string." }),
  params: Schema.optionalKey(SqlParams),
})

const SchemaArgs = Schema.Struct({
  name: Schema.NonEmptyString.annotate({
    description: "Logical name of a managed agent database under <state-dir>/agent-dbs (not a file path; lowercase letters, digits, internal hyphens).",
  }),
})

const QueryArgs = Schema.Struct({
  name: Schema.NonEmptyString.annotate({
    description: "Logical name of a managed agent database under <state-dir>/agent-dbs (not a file path).",
  }),
  sql: Schema.NonEmptyString.annotate({ description: "One read-only SQL statement (SELECT, WITH, or VALUES)." }),
  params: Schema.optionalKey(SqlParams),
})

const ExecuteArgs = Schema.Struct({
  name: Schema.NonEmptyString.annotate({
    description: "Logical name of a managed agent database under <state-dir>/agent-dbs (not a file path; created when absent if within database limit).",
  }),
  sql: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: "One parameterized SQL statement (mutually exclusive with statements)." })),
  params: Schema.optionalKey(SqlParams),
  statements: Schema.optionalKey(
    Schema.Array(StatementItem).annotate({
      description: "Ordered non-empty array of parameterized SQL statements executed atomically in one transaction (mutually exclusive with sql).",
    }),
  ),
})

const DeleteArgs = Schema.Struct({
  name: Schema.NonEmptyString.annotate({
    description: "Logical name of a managed agent database under <state-dir>/agent-dbs to delete (not a file path).",
  }),
})

const jsonResult = (value: unknown): ToolResult => ({
  outcome: "success",
  content: JSON.stringify(value, null, 2),
})

const compactJsonResult = (value: unknown): ToolResult => ({
  outcome: "success",
  content: JSON.stringify(value),
})

const failResult = (error: unknown): ToolResult => {
  if (error instanceof AgentDbError) {
    return { outcome: "failed", content: `Agent database operation failed (${error.code}): ${error.message}` }
  }
  return { outcome: "failed", content: error instanceof Error ? error.message : String(error) }
}

const recordPrepareError = (operation: "schema" | "query" | "execute" | "delete", error: AgentDbError): ToolResult => {
  const span = startSpan("ashe_agent.agent_db.operation", {
    "ashe_agent.agent_db.operation": operation,
  })
  endSpan(span, {}, error.code)
  recordDuration("ashe_agent.agent_db.duration", 0, {
    "ashe_agent.agent_db.operation": operation,
    "error.type": error.code,
  })
  return failResult(error)
}

/** The 5 built-in `db_*` tools registered on `SessionHub`, offered via Code Mode. */
export const dbTools = (store: AgentDbStore): ReadonlyArray<Tool> => [
  builtinTool({
    namespace: "db",
    name: "list",
    permission: "db",
    codemode: true,
    description:
      "List managed owner-scoped SQLite databases under <state-dir>/agent-dbs with byte size, table count, and modified timestamp. Does not access arbitrary filesystem database files.",
    args: EmptyArgs,
    prepare: () => {
      const subject = agentDbPermissionSubject("list")
      return {
        check: { permission: "db", subjects: [subject], patterns: [subject] },
        plan: undefined,
      }
    },
    run: async () => {
      try {
        return jsonResult({ databases: store.list() })
      } catch (error) {
        return failResult(error)
      }
    },
  }),

  builtinTool({
    namespace: "db",
    name: "schema",
    permission: "db",
    codemode: true,
    description:
      "Inspect tables, columns, indexes, views, and foreign keys of an existing managed database under <state-dir>/agent-dbs without creating it. For arbitrary filesystem SQLite files, use shell tools instead.",
    args: SchemaArgs,
    prepare: (args) => {
      try {
        const name = validateAgentDbName(args.name)
        const subject = agentDbPermissionSubject("read", name)
        return {
          check: { permission: "db", subjects: [subject], patterns: [subject] },
          plan: { name },
        }
      } catch (error) {
        if (error instanceof AgentDbError) return recordPrepareError("schema", error)
        return failResult(error)
      }
    },
    run: async (_args, _run, plan) => {
      try {
        return jsonResult(store.schema(plan.name))
      } catch (error) {
        return failResult(error)
      }
    },
  }),

  builtinTool({
    namespace: "db",
    name: "query",
    permission: "db",
    codemode: true,
    description:
      "Execute one read-only parameterized SQL query (SELECT, WITH, or VALUES) against an existing managed database under <state-dir>/agent-dbs with bounded rows and result bytes. Not for arbitrary filesystem SQLite files; use shell tools for those.",
    args: QueryArgs,
    prepare: (args) => {
      try {
        const name = validateAgentDbName(args.name)
        const sql = validateAgentSql(args.sql, "query")
        const subject = agentDbPermissionSubject("read", name)
        return {
          check: { permission: "db", subjects: [subject], patterns: [subject] },
          plan: { name, sql },
        }
      } catch (error) {
        if (error instanceof AgentDbError) return recordPrepareError("query", error)
        return failResult(error)
      }
    },
    run: async (args, _run, plan) => {
      try {
        return compactJsonResult(store.query(plan.name, plan.sql, args.params as AgentDbParams | undefined))
      } catch (error) {
        return failResult(error)
      }
    },
  }),

  builtinTool({
    namespace: "db",
    name: "execute",
    permission: "db",
    codemode: true,
    description:
      "Execute one parameterized SQL statement or an ordered array of statements atomically in a BEGIN IMMEDIATE transaction against a managed database under <state-dir>/agent-dbs (creating it when absent if within limits). Not for arbitrary filesystem SQLite files.",
    args: ExecuteArgs,
    prepare: (args) => {
      try {
        const name = validateAgentDbName(args.name)
        const hasSql = args.sql !== undefined
        const hasStatements = args.statements !== undefined
        if (hasSql === hasStatements) {
          return {
            outcome: "failed",
            content: "db_execute requires either `sql` or `statements`, not both or neither",
          }
        }
        if (hasStatements && args.params !== undefined) {
          return {
            outcome: "failed",
            content: "db_execute accepts top-level `params` only with `sql`; pass per-statement `params` inside `statements`",
          }
        }
        const statements: ReadonlyArray<AgentDbStatement> = hasSql
          ? [{ sql: args.sql!, ...(args.params === undefined ? {} : { params: args.params as AgentDbParams }) }]
          : args.statements!.map((item) => ({
              sql: item.sql,
              ...(item.params === undefined ? {} : { params: item.params as AgentDbParams }),
            }))
        if (statements.length === 0) {
          return {
            outcome: "failed",
            content: "db_execute `statements` array must be non-empty",
          }
        }
        for (const stmt of statements) {
          validateAgentSql(stmt.sql, "execute")
        }
        const subject = agentDbPermissionSubject("write", name)
        return {
          check: { permission: "db", subjects: [subject], patterns: [subject] },
          plan: { name, statements },
        }
      } catch (error) {
        if (error instanceof AgentDbError) return recordPrepareError("execute", error)
        return failResult(error)
      }
    },
    run: async (_args, _run, plan) => {
      try {
        return jsonResult(store.execute(plan.name, plan.statements))
      } catch (error) {
        return failResult(error)
      }
    },
  }),

  builtinTool({
    namespace: "db",
    name: "delete",
    permission: "db",
    codemode: true,
    description:
      "Delete an existing managed SQLite database and its WAL/SHM sidecars under <state-dir>/agent-dbs. Does not operate on arbitrary filesystem database files.",
    args: DeleteArgs,
    prepare: (args) => {
      try {
        const name = validateAgentDbName(args.name)
        const subject = agentDbPermissionSubject("delete", name)
        return {
          check: { permission: "db", subjects: [subject], patterns: [subject] },
          plan: { name },
        }
      } catch (error) {
        if (error instanceof AgentDbError) return recordPrepareError("delete", error)
        return failResult(error)
      }
    },
    run: async (_args, _run, plan) => {
      try {
        return jsonResult(store.delete(plan.name))
      } catch (error) {
        return failResult(error)
      }
    },
  }),
]
