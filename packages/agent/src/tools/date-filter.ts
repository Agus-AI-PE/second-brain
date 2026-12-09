const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * Parse an ISO date ("2026-11-27") or full ISO 8601 datetime string into a Date.
 * Date-only inputs resolve against Asia/Jakarta (+07:00), inclusive of the
 * start or end of day depending on `boundary`.
 */
export function parseOptionalDate(
  raw: string | undefined,
  boundary: 'start' | 'end'
): Date | undefined {
  if (!raw || !raw.trim()) return undefined
  const value = raw.trim()
  const normalized = DATE_ONLY_RE.test(value)
    ? `${value}${boundary === 'start' ? 'T00:00:00+07:00' : 'T23:59:59.999+07:00'}`
    : value
  const parsed = new Date(normalized)
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid date filter: ${raw}`)
  }
  return parsed
}
