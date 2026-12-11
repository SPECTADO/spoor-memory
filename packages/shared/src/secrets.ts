/**
 * The write-time secret scanner (docs/design/auth-and-security.md section 19). Pure, no I/O: `scanSecrets(text)`
 * lists the credentials it finds as `{label, start, end}`. High precision only: every pattern needs the full token
 * shape (prefix plus the expected length and charset), so prose that names a prefix ("tokens start with ghp_")
 * does not match, and obvious placeholders (`xxxx`, `<token>`, `...`, `EXAMPLE`) never match. No entropy, e-mail or
 * card-number checks. The caller reports labels and field names only, never the matched text.
 */

export interface SecretMatch {
  /** What it looks like, e.g. `GitHub token`; safe to show (never the value). */
  label: string
  /** UTF-16 offsets into the scanned text: `text.slice(start, end)` is the match. */
  start: number
  end: number
}

/** Not part of a token on either side (letters, digits, `_` and `-` continue one). */
const B = '(?<![A-Za-z0-9_-])'
const E = '(?![A-Za-z0-9_-])'

const PLACEHOLDER_WORDS = [
  'example',
  'xxxx',
  'placeholder',
  'your_',
  'your-',
  'yourtoken',
  'yourkey',
  'dummy',
  'fake',
  'sample',
  'redacted',
  'changeme',
  'abcdefgh',
  '12345678',
  '****',
  '...',
  '…',
  '<',
  '>',
]

/** An obvious stand-in: a placeholder word, or too few distinct characters to be random. */
export function looksLikePlaceholder(s: string): boolean {
  const lower = s.toLowerCase()
  if (PLACEHOLDER_WORDS.some((w) => lower.includes(w))) return true
  return s.length >= 16 && new Set(s).size < 8
}

/** Upper case, lower case and a digit: random base62 keys always have all three, hyphenated words rarely. */
const mixed = (s: string) => /[A-Z]/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s)

interface Rule {
  label: string
  re: RegExp
  /** The random part to check for placeholders (default: the whole match). */
  part?: (m: RegExpExecArray) => string
  /** Extra shape check on the match. */
  ok?: (m: RegExpExecArray) => boolean
}

function decodeBase64Url(s: string): string | null {
  try {
    const b64 = s.replace(/-/g, '+').replace(/_/g, '/')
    return atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
  } catch {
    return null
  }
}

/** A JWT header: base64url of a JSON object that names its `alg`. */
function jwtHeaderOk(part: string): boolean {
  const json = decodeBase64Url(part)
  if (json === null) return false
  try {
    const h: unknown = JSON.parse(json)
    return typeof h === 'object' && h !== null && typeof (h as { alg?: unknown }).alg === 'string'
  } catch {
    return false
  }
}

const LOCAL_HOST_RE =
  /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0|[^.]+|.*\.(?:local|localhost|test|example|invalid)|(?:.*\.)?example\.(?:com|org|net))$/i

/**
 * `scheme://user:password@host` or `scheme://:password@host` (Redis): not a placeholder, not the user name again, not
 * a local or example host.
 */
function urlPasswordOk(m: RegExpExecArray): boolean {
  const user = m[1] as string
  const pass = m[2] as string
  const host = (m[3] as string).replace(/:\d+$/, '')
  if (pass === user || pass.length < 3) return false
  if (/^(?:pass(?:word|wd)?|pwd|secret|token|key|user|admin|root|test|changeme)$/i.test(pass)) return false
  if (/^[$%{[(<]|[}\])>]$/.test(pass)) return false
  if (looksLikePlaceholder(pass)) return false
  return !LOCAL_HOST_RE.test(host)
}

/**
 * The base64 body of a PEM block as pasted: literal `\n`/`\r` escapes (a key inside JSON or an .env value) become
 * line breaks, `\/` becomes `/`, a line-leading blockquote `>` or quote is dropped, then header lines (`Proc-Type:`)
 * and all whitespace go.
 */
function pemBody(s: string): string {
  return (
    s
      // a run of backslashes counts as one, collapsed first so every pattern here is linear in the input
      .replace(/\\{2,}/g, '\\')
      .replace(/\\[nr]/g, '\n')
      .replace(/\\\//g, '/')
      .replace(/^[\s>"']+/gm, '')
      .replace(/^[A-Za-z-]+:.*$/gm, '')
      .replace(/\s+/g, '')
  )
}

const RULES: Rule[] = [
  {
    label: 'GitHub token',
    re: new RegExp(`${B}gh[pousr]_([A-Za-z0-9]{36,251})${E}`, 'g'),
    part: (m) => m[1] as string,
  },
  {
    label: 'GitHub token',
    re: new RegExp(`${B}github_pat_([A-Za-z0-9]{22}_[A-Za-z0-9]{59})${E}`, 'g'),
    part: (m) => m[1] as string,
  },
  {
    label: 'AWS access key id',
    re: /(?<![A-Za-z0-9])(?:AKIA|ASIA)([A-Z0-9]{16})(?![A-Za-z0-9])/g,
    part: (m) => m[1] as string,
  },
  {
    label: 'Slack token',
    re: new RegExp(`${B}xox[baprs]-([0-9]{6,}-[A-Za-z0-9-]{20,})${E}`, 'g'),
    part: (m) => m[1] as string,
  },
  {
    label: 'Anthropic API key',
    re: new RegExp(`${B}sk-ant-[a-z]+[0-9]{2}-([A-Za-z0-9_-]{80,})${E}`, 'g'),
    part: (m) => m[1] as string,
    ok: (m) => mixed(m[1] as string),
  },
  {
    label: 'OpenAI API key',
    re: new RegExp(`${B}sk-(?!ant-)(?:(?:proj|svcacct|admin)-)?([A-Za-z0-9_-]{40,})${E}`, 'g'),
    part: (m) => m[1] as string,
    ok: (m) => mixed(m[1] as string),
  },
  {
    label: 'Stripe live key',
    re: new RegExp(`${B}(?:sk|rk)_live_([A-Za-z0-9]{24,})${E}`, 'g'),
    part: (m) => m[1] as string,
  },
  {
    label: 'Google API key',
    re: new RegExp(`${B}AIza([0-9A-Za-z_-]{35})${E}`, 'g'),
    part: (m) => m[1] as string,
  },
  { label: 'npm token', re: new RegExp(`${B}npm_([A-Za-z0-9]{36})${E}`, 'g'), part: (m) => m[1] as string },
  {
    label: 'private key',
    re: /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY( BLOCK)?-----([\s\S]{0,8192}?)(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
    part: (m) => pemBody(m[3] as string),
    // the base64 body: at least 64 characters of it, and nothing else
    ok: (m) => /^[A-Za-z0-9+/=]{64,}$/.test(pemBody(m[3] as string)),
  },
  {
    label: 'JWT',
    re: new RegExp(`${B}(eyJ[A-Za-z0-9_-]{8,})\\.(eyJ[A-Za-z0-9_-]{8,})\\.([A-Za-z0-9_-]{16,})${E}`, 'g'),
    part: (m) => m[3] as string,
    ok: (m) => jwtHeaderOk(m[1] as string),
  },
  {
    label: 'URL with a password',
    re: /\b[a-z][a-z0-9+.-]{1,20}:\/\/([^\s/:@'"<>]{0,128}):([^\s/@'"<>]{1,256})@([^\s/?#'"<>]+)/gi,
    part: () => '',
    ok: urlPasswordOk,
  },
  {
    label: 'Spoor token',
    re: new RegExp(`${B}sprs?_([A-Za-z0-9_-]{43})${E}`, 'g'),
    part: (m) => m[1] as string,
  },
  {
    label: 'Spoor invite',
    re: new RegExp(`${B}spi_([A-Za-z0-9_-]{43})${E}`, 'g'),
    part: (m) => m[1] as string,
  },
]

/**
 * The credentials in `text`, in text order, overlapping matches dropped (the earlier one wins). Labels only are
 * safe to show; the offsets let a caller cut the match out, never print it.
 */
export function scanSecrets(text: string): SecretMatch[] {
  const found: SecretMatch[] = []
  for (const rule of RULES) {
    rule.re.lastIndex = 0
    for (let m = rule.re.exec(text); m !== null; m = rule.re.exec(text)) {
      if (m[0].length === 0) {
        rule.re.lastIndex++
        continue
      }
      if (rule.ok && !rule.ok(m)) continue
      const part = rule.part ? rule.part(m) : m[0]
      if (part !== '' && looksLikePlaceholder(part)) continue
      found.push({ label: rule.label, start: m.index, end: m.index + m[0].length })
    }
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end)
  const out: SecretMatch[] = []
  for (const f of found) {
    const last = out[out.length - 1]
    if (last && f.start < last.end) continue
    out.push(f)
  }
  return out
}

/** The distinct labels of `scanSecrets(text)`, in first-seen order. */
export function secretLabels(text: string): string[] {
  return [...new Set(scanSecrets(text).map((m) => m.label))]
}
