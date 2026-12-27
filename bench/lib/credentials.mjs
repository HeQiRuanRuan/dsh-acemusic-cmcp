/**
 * Read the ACE Music OAuth grant the same way the connector does — from DSH's
 * credential store — without ever printing or persisting the secret values.
 *
 * DSH's `.credentials.yaml` is a small YAML mapping. The repo carries no YAML
 * parser dependency, so this module implements the tiny subset needed for a
 * `records.<key>` block (nested mappings and scalar values; no anchors, no
 * multi-document streams, no block scalars). That is enough for DSH's own
 * credential file and keeps the benchmark dependency-free.
 *
 * The token can also be supplied through ACE_MUSIC_ACCESS_TOKEN /
 * ACE_MUSIC_EXPIRES_AT for a machine where the DSH credential store lives
 * elsewhere; the file route is the default.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_CREDENTIAL_FILE = join(homedir(), '.dsh', '.credentials.yaml')
export const ACE_RECORD_KEY = 'mcp-client/ace-music-dsh'

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function indentOf(line) {
  return line.length - line.trimStart().length
}

function parseScalar(raw) {
  const value = raw.trim()
  if (value === '') return ''
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try { return JSON.parse(value) } catch { return value.slice(1, -1) }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  if (value === 'true') return true
  if (value === 'false') return false
  if (value === 'null' || value === '~') return null
  if (/^-?\d+$/.test(value)) return Number(value)
  if (/^-?\d+\.\d+$/.test(value)) return Number(value)
  return value
}

/** Parse an indentation-structured mapping block (the record's children). */
function parseMapping(entries) {
  let index = 0

  function parse(indent) {
    const result = {}
    while (index < entries.length) {
      const entry = entries[index]
      if (entry.indent < indent) break
      if (entry.indent > indent) { index += 1; continue }
      const match = /^([^\s:][^:]*?):(?:\s+(.*))?$/.exec(entry.text)
      if (!match) { index += 1; continue }
      const key = match[1].trim()
      const rest = match[2] ?? ''
      index += 1
      if (rest.trim() === '') {
        if (index < entries.length && entries[index].indent > entry.indent) {
          result[key] = parse(entries[index].indent)
        } else {
          result[key] = null
        }
      } else {
        result[key] = parseScalar(rest)
      }
    }
    return result
  }

  return entries.length === 0 ? {} : parse(entries[0].indent)
}

/**
 * Extract and parse `records.<recordKey>` from the YAML text.
 * Returns null when the record is absent or malformed.
 */
export function extractRecordBlock(text, recordKey = ACE_RECORD_KEY) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n')
  const startPattern = new RegExp(`^  ${escapeRegExp(recordKey)}:\\s*$`)
  const startIndex = lines.findIndex(line => startPattern.test(line))
  if (startIndex < 0) return null
  const blockLines = []
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === '') { blockLines.push(line); continue }
    if (indentOf(line) <= 2) break
    blockLines.push(line)
  }
  const nonEmpty = blockLines.filter(line => line.trim() !== '' && !line.trimStart().startsWith('#'))
  if (nonEmpty.length === 0) return null
  const baseIndent = Math.min(...nonEmpty.map(indentOf))
  const entries = nonEmpty.map(line => ({ indent: indentOf(line) - baseIndent, text: line.trim() }))
  return parseMapping(entries)
}

/** Convert an extracted YAML record into the shape ctx.credentials.readRecord returns. */
export function grantFromYamlText(text, recordKey = ACE_RECORD_KEY) {
  const record = extractRecordBlock(text, recordKey)
  if (!record || record.kind !== 'grant') return null
  const payload = record.payload
  if (!payload || payload.type !== 'mcp-oauth-grant' || !payload.tokens || typeof payload.tokens.access_token !== 'string') return null
  return {
    kind: 'grant',
    payload: {
      version: payload.version,
      type: payload.type,
      id: payload.id,
      serverUrl: payload.serverUrl,
      issuer: payload.issuer,
      clientKey: payload.clientKey,
      clientId: payload.clientId,
      configuredScope: payload.configuredScope,
      resource: payload.resource,
      metadata: payload.metadata,
      tokens: {
        access_token: payload.tokens.access_token,
        refresh_token: payload.tokens.refresh_token,
        token_type: payload.tokens.token_type,
        expires_in: payload.tokens.expires_in,
        scope: payload.tokens.scope,
      },
      expiresAt: payload.expiresAt,
    },
  }
}

/**
 * readRecord-equivalent: read the credential file and extract the ACE grant.
 * This mirrors what ctx.credentials.readRecord(CREDENTIAL_KEY) does for the
 * connector; it is not DSH's own implementation (which may add caching).
 */
export function readGrantFromFile({ file = process.env.ACE_MUSIC_CREDENTIALS_FILE || DEFAULT_CREDENTIAL_FILE, key = ACE_RECORD_KEY } = {}) {
  return grantFromYamlText(readFileSync(file, 'utf8'), key)
}

/**
 * Resolve an access token and its metadata without ever exposing it in logs.
 * Precedence: ACE_MUSIC_ACCESS_TOKEN env var, then the DSH credential file.
 */
export function loadAccess({ file, key = ACE_RECORD_KEY, now = Date.now() } = {}) {
  const envToken = process.env.ACE_MUSIC_ACCESS_TOKEN
  if (typeof envToken === 'string' && envToken !== '') {
    const envExpires = Number(process.env.ACE_MUSIC_EXPIRES_AT)
    return {
      token: envToken,
      refreshToken: null,
      expiresAt: Number.isFinite(envExpires) && envExpires > 0 ? envExpires : null,
      expiresAtIso: Number.isFinite(envExpires) && envExpires > 0 ? new Date(envExpires).toISOString() : null,
      remainingMsAtStart: Number.isFinite(envExpires) && envExpires > 0 ? envExpires - now : null,
      source: 'environment:ACE_MUSIC_ACCESS_TOKEN',
      credentialFile: null,
      recordKind: 'grant',
      metadata: null,
      configuredScope: null,
      resource: null,
      clientId: null,
    }
  }
  const resolvedFile = file || process.env.ACE_MUSIC_CREDENTIALS_FILE || DEFAULT_CREDENTIAL_FILE
  const record = readGrantFromFile({ file: resolvedFile, key })
  if (!record) return null
  const payload = record.payload
  const expiresAt = typeof payload.expiresAt === 'number' ? payload.expiresAt : null
  return {
    token: payload.tokens.access_token,
    refreshToken: payload.tokens.refresh_token ?? null,
    expiresAt,
    expiresAtIso: expiresAt === null ? null : new Date(expiresAt).toISOString(),
    remainingMsAtStart: expiresAt === null ? null : expiresAt - now,
    source: `file:${resolvedFile}`,
    credentialFile: resolvedFile,
    recordKind: record.kind,
    metadata: payload.metadata ?? null,
    configuredScope: payload.configuredScope ?? null,
    resource: payload.resource ?? null,
    clientId: payload.clientId ?? null,
  }
}

/**
 * Remove secrets from any text that might be logged or written to results.
 * Applied to upstream error bodies and exception messages.
 */
export function redactSecrets(text, secrets = []) {
  let output = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 8) output = output.split(secret).join('[REDACTED]')
  }
  output = output.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
  output = output.replace(/("?(?:access_token|refresh_token|id_token|client_secret)"?\s*[:=]\s*"?)[^"\s,&}]+/gi, '$1[REDACTED]')
  return output.slice(0, 600)
}
