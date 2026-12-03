const ROBOTS_MAX_BYTES = 512 * 1024
const ROBOTS_MAX_RULES = 10_000
const ROBOTS_MAX_PATH_LENGTH = 8_192
const utf8Encoder = new TextEncoder()

export type RobotsRule = { directive: 'allow' | 'disallow'; pattern: string }
type RobotsGroup = { agents: string[]; rules: RobotsRule[] }

export type RobotsDecision =
  | { ok: true; allowed: boolean; matchedRule: RobotsRule | null }
  | { ok: false; reason: 'robots_too_large' | 'robots_too_complex' | 'invalid_product_token' | 'invalid_url' }

function normalizeUnreserved(value: string): string {
  return value.replace(/%([0-9a-f]{2})/gi, (escape, hex: string) => {
    const octet = Number.parseInt(hex, 16)
    const character = String.fromCharCode(octet)
    return /^[A-Za-z0-9._~-]$/.test(character) ? character : escape.toUpperCase()
  })
}

function normalizedPattern(pattern: string): string {
  let output = ''
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]
    if (character === '%' && /^[0-9a-f]{2}$/i.test(pattern.slice(index + 1, index + 3))) {
      output += normalizeUnreserved(pattern.slice(index, index + 3))
      index += 2
    } else if (character.codePointAt(0)! > 0x7f) {
      const codePoint = pattern.codePointAt(index)!
      const encoded = utf8Encoder.encode(String.fromCodePoint(codePoint))
      output += [...encoded].map(octet => `%${octet.toString(16).padStart(2, '0').toUpperCase()}`).join('')
      if (codePoint > 0xffff) index += 1
    } else {
      output += character
    }
  }
  return output
}

function patternMatches(path: string, rawPattern: string): boolean {
  const pattern = normalizedPattern(rawPattern)
  const anchored = pattern.endsWith('$')
  const value = anchored ? pattern.slice(0, -1) : pattern
  let patternIndex = 0
  let pathIndex = 0
  let lastWildcard = -1
  let wildcardMatch = 0

  while (pathIndex < path.length) {
    if (patternIndex >= value.length) return !anchored
    if (patternIndex < value.length && value[patternIndex] === path[pathIndex]) {
      patternIndex += 1
      pathIndex += 1
    } else if (patternIndex < value.length && value[patternIndex] === '*') {
      lastWildcard = patternIndex
      wildcardMatch = pathIndex
      patternIndex += 1
    } else if (lastWildcard >= 0) {
      patternIndex = lastWildcard + 1
      wildcardMatch += 1
      pathIndex = wildcardMatch
    } else {
      return false
    }
  }

  while (patternIndex < value.length && value[patternIndex] === '*') patternIndex += 1
  return patternIndex === value.length && (!anchored || pathIndex === path.length)
}

function specificity(pattern: string): number {
  const value = pattern.endsWith('$') ? pattern.slice(0, -1) : pattern
  let octets = 0
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]
    if (character === '*') continue
    if (character === '%' && /^[0-9a-f]{2}$/i.test(value.slice(index + 1, index + 3))) {
      octets += 1
      index += 2
    } else {
      const codePoint = value.codePointAt(index)!
      octets += utf8Encoder.encode(String.fromCodePoint(codePoint)).length
      if (codePoint > 0xffff) index += 1
    }
  }
  return octets
}

function parseGroups(text: string): RobotsGroup[] {
  const groups: RobotsGroup[] = []
  let current: RobotsGroup | null = null

  for (const rawLine of text.split(/\r\n|\n|\r/)) {
    const line = rawLine.split('#', 1)[0].trim()
    if (!line) continue
    const separator = line.indexOf(':')
    if (separator < 0) continue
    const key = line.slice(0, separator).trim().toLowerCase()
    const value = line.slice(separator + 1).trim()

    if (key === 'user-agent') {
      if (!value || !/^(?:\*|[a-z_-]+)$/i.test(value)) continue
      if (current === null) current = { agents: [], rules: [] }
      else if (current.rules.length > 0) {
        groups.push(current)
        current = { agents: [], rules: [] }
      }
      current.agents.push(value.toLowerCase())
      continue
    }

    if ((key === 'allow' || key === 'disallow') && current && value.startsWith('/')) {
      current.rules.push({ directive: key, pattern: value })
    }
  }

  if (current) groups.push(current)
  return groups
}

/** Evaluates a robots.txt body for one URL path and crawler product token. */
export function evaluateRobotsTxt(
  body: string,
  candidate: string | URL,
  productToken = 'OppserveBot',
): RobotsDecision {
  if (!/^[a-z_-]+$/i.test(productToken)) return { ok: false, reason: 'invalid_product_token' }
  if (new TextEncoder().encode(body).byteLength > ROBOTS_MAX_BYTES) return { ok: false, reason: 'robots_too_large' }

  let url: URL
  try { url = new URL(candidate) } catch { return { ok: false, reason: 'invalid_url' } }
  const path = normalizeUnreserved(url.pathname)
  if (path.length > ROBOTS_MAX_PATH_LENGTH) return { ok: false, reason: 'invalid_url' }
  const groups = parseGroups(body)
  const exactGroups = groups.filter(group => group.agents.includes(productToken.toLowerCase()))
  const applicableGroups = exactGroups.length > 0 ? exactGroups : groups.filter(group => group.agents.includes('*'))
  const selectedRules = applicableGroups.flatMap(group => group.rules)
  if (selectedRules.length > ROBOTS_MAX_RULES) return { ok: false, reason: 'robots_too_complex' }
  const rules = selectedRules.filter(rule => patternMatches(path, rule.pattern))
    .sort((left, right) => specificity(right.pattern) - specificity(left.pattern) || Number(right.directive === 'allow') - Number(left.directive === 'allow'))

  const matchedRule = rules[0] ?? null
  return { ok: true, allowed: matchedRule?.directive !== 'disallow', matchedRule }
}
