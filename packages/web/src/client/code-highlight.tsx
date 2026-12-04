import type { ReactNode } from "react"

export const HIGHLIGHT_MAX_CHARS = 50_000

const TS_KEYWORDS = new Set([
  "as",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "declare",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "from",
  "function",
  "get",
  "if",
  "implements",
  "import",
  "in",
  "infer",
  "instanceof",
  "interface",
  "is",
  "keyof",
  "let",
  "namespace",
  "new",
  "null",
  "of",
  "override",
  "private",
  "protected",
  "public",
  "readonly",
  "return",
  "satisfies",
  "set",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "var",
  "void",
  "while",
  "with",
  "yield",
])

const TS_BUILTIN_TYPES = new Set([
  "any",
  "Array",
  "bigint",
  "boolean",
  "Date",
  "Error",
  "Map",
  "never",
  "number",
  "object",
  "Partial",
  "Promise",
  "Readonly",
  "ReadonlyArray",
  "ReadonlyMap",
  "ReadonlySet",
  "Record",
  "Required",
  "Set",
  "string",
  "symbol",
  "Uint8Array",
  "unknown",
  "URL",
])

const TS_TOKEN_PATTERN =
  /(\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\b(?:0[xXbBoO][0-9a-fA-F_]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b|[{}[\]():;,|&?<>])/g

const JSDOC_TAG_PATTERN = /(@[A-Za-z][A-Za-z0-9_-]*)/g

const highlightComment = (comment: string, keyPrefix: number): ReactNode => {
  if (!comment.startsWith("/**")) {
    return (
      <span key={keyPrefix} className="text-muted-foreground italic">
        {comment}
      </span>
    )
  }
  const parts: Array<ReactNode> = []
  let last = 0
  let partKey = 0
  for (const match of comment.matchAll(JSDOC_TAG_PATTERN)) {
    const idx = match.index ?? 0
    if (idx > last) parts.push(comment.slice(last, idx))
    parts.push(
      <span key={partKey++} className="text-chart-4/85 not-italic">
        {match[0]}
      </span>,
    )
    last = idx + match[0].length
  }
  if (last < comment.length) parts.push(comment.slice(last))
  return (
    <span key={keyPrefix} className="text-muted-foreground italic">
      {parts}
    </span>
  )
}

const highlightTypeScript = (code: string): ReadonlyArray<ReactNode> => {
  const nodes: Array<ReactNode> = []
  let lastIndex = 0
  let key = 0
  for (const match of code.matchAll(TS_TOKEN_PATTERN)) {
    const index = match.index ?? 0
    if (index > lastIndex) nodes.push(code.slice(lastIndex, index))
    const token = match[0]
    if (token.startsWith("/*") || token.startsWith("//")) {
      nodes.push(highlightComment(token, key++))
    } else if (token.startsWith('"') || token.startsWith("'") || token.startsWith("`")) {
      nodes.push(
        <span key={key++} className="text-positive">
          {token}
        </span>,
      )
    } else if (/^\d/.test(token)) {
      nodes.push(
        <span key={key++} className="text-warning">
          {token}
        </span>,
      )
    } else if (TS_KEYWORDS.has(token)) {
      nodes.push(
        <span key={key++} className="text-chart-4 font-medium">
          {token}
        </span>,
      )
    } else if (TS_BUILTIN_TYPES.has(token)) {
      nodes.push(
        <span key={key++} className="text-chart-2">
          {token}
        </span>,
      )
    } else if (/^[{}[\]():;,|&?<>]$/.test(token)) {
      nodes.push(
        <span key={key++} className="text-muted-foreground">
          {token}
        </span>,
      )
    } else {
      const nextChar = code[index + token.length]
      if (nextChar === "(") {
        nodes.push(
          <span key={key++} className="text-brand font-medium">
            {token}
          </span>,
        )
      } else {
        nodes.push(token)
      }
    }
    lastIndex = index + token.length
  }
  if (lastIndex < code.length) nodes.push(code.slice(lastIndex))
  return nodes
}

const JSON_TOKEN_PATTERN =
  /("(?:\\u[0-9a-fA-F]{4}|\\[^u]|[^\\"])*"(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|[{}\[\]:,])/g

const JSONC_TOKEN_PATTERN =
  /(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\u[0-9a-fA-F]{4}|\\[^u]|[^\\"])*"(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|[{}\[\]:,])/g

const highlightJsonCode = (code: string, allowComments = false): ReadonlyArray<ReactNode> => {
  const nodes: Array<ReactNode> = []
  let lastIndex = 0
  let key = 0
  const pattern = allowComments ? JSONC_TOKEN_PATTERN : JSON_TOKEN_PATTERN
  for (const match of code.matchAll(pattern)) {
    const index = match.index ?? 0
    if (index > lastIndex) nodes.push(code.slice(lastIndex, index))
    const token = match[0]
    if (token.startsWith("//") || token.startsWith("/*")) {
      nodes.push(
        <span key={key++} className="text-muted-foreground italic">
          {token}
        </span>,
      )
    } else if (token.startsWith('"') && token.endsWith(":")) {
      const colonIndex = token.lastIndexOf(":")
      nodes.push(
        <span key={key++} className="text-chart-2 font-medium">
          {token.slice(0, colonIndex)}
        </span>,
      )
      nodes.push(
        <span key={key++} className="text-muted-foreground">
          {token.slice(colonIndex)}
        </span>,
      )
    } else if (token.startsWith('"')) {
      nodes.push(
        <span key={key++} className="text-positive">
          {token}
        </span>,
      )
    } else if (token === "true" || token === "false" || token === "null") {
      nodes.push(
        <span key={key++} className="text-chart-4 font-medium">
          {token}
        </span>,
      )
    } else if (/^[{}\[\]:,]$/.test(token)) {
      nodes.push(
        <span key={key++} className="text-muted-foreground">
          {token}
        </span>,
      )
    } else {
      nodes.push(
        <span key={key++} className="text-warning">
          {token}
        </span>,
      )
    }
    lastIndex = index + token.length
  }
  if (lastIndex < code.length) nodes.push(code.slice(lastIndex))
  return nodes
}

const highlightDiff = (code: string): ReadonlyArray<ReactNode> => {
  const lines = code.split("\n")
  return lines.map((line, index) => {
    const suffix = index < lines.length - 1 ? "\n" : ""
    if (line.startsWith("+++") || line.startsWith("---")) {
      return (
        <span key={index} className="text-muted-foreground font-medium">
          {line}
          {suffix}
        </span>
      )
    }
    if (line.startsWith("@@")) {
      return (
        <span key={index} className="text-chart-2">
          {line}
          {suffix}
        </span>
      )
    }
    if (line.startsWith("+")) {
      return (
        <span key={index} className="text-positive">
          {line}
          {suffix}
        </span>
      )
    }
    if (line.startsWith("-")) {
      return (
        <span key={index} className="text-destructive">
          {line}
          {suffix}
        </span>
      )
    }
    return `${line}${suffix}`
  })
}

/** Theme-tokenized syntax highlighting for fenced code blocks; returns null when unhighlighted. */
export const highlightCode = (language: string | null, code: string): ReadonlyArray<ReactNode> | null => {
  if (language === null || code.length > HIGHLIGHT_MAX_CHARS) return null
  const normalized = language.trim().toLowerCase()
  if (
    normalized === "ts" ||
    normalized === "typescript" ||
    normalized === "tsx" ||
    normalized === "js" ||
    normalized === "javascript" ||
    normalized === "jsx"
  ) {
    return highlightTypeScript(code)
  }
  if (normalized === "json" || normalized === "jsonc") {
    return highlightJsonCode(code, normalized === "jsonc")
  }
  if (normalized === "diff" || normalized === "patch") {
    return highlightDiff(code)
  }
  return null
}
