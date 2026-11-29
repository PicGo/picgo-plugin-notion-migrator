const HEX32 = /^[0-9a-f]{32}$/i
const DASHED_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TRAILING_HEX32 = /(?:^|[^0-9a-f])([0-9a-f]{32})$/i

/**
 * Formats a 32-hex Notion id as the dashed UUID form the API returns.
 */
export const toDashedId = (hex: string): string => {
  const h = hex.replace(/-/g, '').toLowerCase()
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

export const compactId = (id: string): string => id.replace(/-/g, '').toLowerCase()

const fromBareId = (value: string): string | null => {
  if (HEX32.test(value) || DASHED_UUID.test(value)) {
    return toDashedId(value)
  }
  return null
}

const fromSegment = (segment: string): string | null => {
  const bare = fromBareId(segment)
  if (bare) {
    return bare
  }
  const match = TRAILING_HEX32.exec(segment)
  return match ? toDashedId(match[1]) : null
}

/**
 * Extracts a page or database id from what a user is likely to paste:
 * a bare id (with or without dashes), a notion.so / notion.site / notion.com URL with the id at the end of the slug,
 * or a database URL opened in peek mode (`?p=<pageId>`), where the opened page wins.
 * Returns null when no id can be found.
 */
export const parseNotionId = (input: string): string | null => {
  const value = input.trim()
  if (!value) {
    return null
  }
  const bare = fromBareId(value)
  if (bare) {
    return bare
  }
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`)
  } catch {
    return fromSegment(value)
  }
  const peek = url.searchParams.get('p')
  if (peek) {
    const id = fromBareId(peek)
    if (id) {
      return id
    }
  }
  const segments = url.pathname.split('/').filter(Boolean)
  for (let i = segments.length - 1; i >= 0; i--) {
    let segment = segments[i]
    try {
      segment = decodeURIComponent(segment)
    } catch {
      // keep the raw segment
    }
    const id = fromSegment(segment)
    if (id) {
      return id
    }
  }
  // A bare slug such as `My-Page-<id>` parses as a host name.
  return value.includes('/') ? null : fromSegment(value)
}

/**
 * Splits a free-form list (commas, whitespace or newlines) and parses each entry.
 */
export const parseNotionIdList = (input: string | string[] | undefined): { ids: string[], invalid: string[] } => {
  const raw = Array.isArray(input) ? input : (input ?? '').split(/[\s,]+/)
  const ids: string[] = []
  const invalid: string[] = []
  for (const entry of raw.map(item => item.trim()).filter(Boolean)) {
    const id = parseNotionId(entry)
    if (id) {
      if (!ids.includes(id)) {
        ids.push(id)
      }
    } else {
      invalid.push(entry)
    }
  }
  return { ids, invalid }
}

export const notionPageUrl = (id: string): string => `https://www.notion.so/${compactId(id)}`
