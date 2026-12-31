/**
 * Error classification for DSH Safe Mode.
 * The categories drive which safe repair strategy is chosen.
 */

export const CATEGORIES = ['transient', 'import', 'syntax', 'config', 'conflict', 'code', 'unknown']

// Network error codes must match as whole tokens: otherwise ENOTFOUND matches
// inside "ModuleNotFoundError" and a broken import is misread as a transient outage.
const TRANSIENT = /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE)\b|socket hang up|fetch failed|getaddrinfo|network error|network request failed|timed out|request timeout|timeout exceeded|rate limit|too many requests|(?:HTTP\s*)?\b429\b/i

const IMPORT = /ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|ERR_PACKAGE_IMPORT_NOT_DEFINED|ERR_UNKNOWN_FILE_EXTENSION|ERR_REQUIRE_ESM|Cannot find (?:module|package)|MODULE_NOT_FOUND|does not provide an export(?: named)?|Failed to resolve (?:module|import)|Unknown file extension/i

const SYNTAX = /SyntaxError|Unexpected token|Unexpected identifier|Invalid or unexpected token|Unexpected end of (?:input|JSON)/i

const CONFIG_EXPLICIT = /ValidationError|invalid config|config(?:uration)? (?:is )?invalid|config validation|failed to validate config|invalid (?:config|option|value) for|schema validation failed/i

const CONFLICT = /already (?:registered|exists|provided)|duplicate (?:plugin|service|tool|id|registration)|conflicts? with/i

const CODE = /TypeError|ReferenceError|RangeError|is not a function|is not defined|is not a constructor|Cannot read propert|Cannot set propert|Cannot access '|without inject|cannot get property|not a constructor|Maximum call stack size exceeded|ERR_INVALID_ARG_TYPE/i

const CONFIG_WEAK = /must be (?:a|an|one of|of type|string|number|boolean|object|array)|expected .{0,60}(?:got|received)|invalid value|schema/i

const MODULE_LOAD_HINT = /node_modules|file:\/\/|imported from|at async import|ERR_MODULE|ERR_PACKAGE|Cannot find package|Cannot find module/i

const TRANSIENT_CODE_HINT = /TypeError|ReferenceError|RangeError/i

export function classifyError(input = '') {
  const text = String(input ?? '')
  if (!text.trim()) return 'unknown'
  if (TRANSIENT.test(text) && !(TRANSIENT_CODE_HINT.test(text) && /Cannot read propert|is not a function|is not defined/.test(text))) return 'transient'
  if (IMPORT.test(text)) return 'import'
  if (SYNTAX.test(text)) return 'syntax'
  if (CONFIG_EXPLICIT.test(text)) return 'config'
  if (CONFLICT.test(text)) return 'conflict'
  if (CODE.test(text)) return 'code'
  if (CONFIG_WEAK.test(text)) return 'config'
  return 'unknown'
}

export function isTransientError(input) {
  return classifyError(input) === 'transient'
}

/** True when the text looks like a plugin module that failed to import. */
export function isModuleLoadError(input = '') {
  const text = String(input ?? '')
  if (!text) return false
  if (IMPORT.test(text)) return true
  return SYNTAX.test(text) && MODULE_LOAD_HINT.test(text)
}

/** Render an Error (including a short cause chain) or arbitrary value as bounded text. */
export function formatError(value, maxChars = 8000) {
  const text = renderValue(value, 0)
  if (text.length > maxChars) return `${text.slice(0, maxChars)}\n… (${text.length - maxChars} more characters truncated)`
  return text
}

function renderValue(value, depth) {
  if (value === undefined) return ''
  if (value === null) return 'null'
  if (typeof value === 'string') return value
  if (value instanceof Error) {
    const head = value.stack?.trim() || `${value.name || 'Error'}: ${value.message || ''}`.trim()
    if (value.cause !== undefined && depth < 2) {
      const cause = renderValue(value.cause, depth + 1)
      if (cause && !head.includes(cause)) return `${head}\nCaused by: ${cause}`
    }
    return head
  }
  if (typeof value === 'object') {
    try {
      const json = JSON.stringify(value)
      if (json && json !== '{}') return json
    } catch { /* fall through */ }
    try { return String(value) } catch { return '[unprintable error]' }
  }
  return String(value)
}

/** Logger args are util.format-like: the first Error/string carries the detail. */
export function formatLogArgs(args, maxChars = 8000) {
  if (!Array.isArray(args) || args.length === 0) return ''
  const parts = []
  for (const arg of args) {
    if (typeof arg === 'string') parts.push(arg)
    else parts.push(renderValue(arg, 0))
  }
  const text = parts.filter(Boolean).join(' ').trim()
  if (text.length > maxChars) return `${text.slice(0, maxChars)}\n… (${text.length - maxChars} more characters truncated)`
  return text
}

export function truncate(text, max = 500) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/** Compile a simple `*` wildcard pattern to an anchored regular expression. */
export function patternMatcher(pattern) {
  if (pattern instanceof RegExp) return pattern
  const escaped = String(pattern).replace(/[|\\{}()[\]^$+?.]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`)
}

export function matchesAny(value, patterns) {
  return patterns.some((pattern) => patternMatcher(pattern).test(String(value ?? '')))
}
