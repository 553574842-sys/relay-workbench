// Never persist a claimed excerpt. Store only verified links to the local version.
export function verifyCitations(sent, reported, claims, live) {
  const result = { verified: [], invalid: 0, supplied: Array.isArray(claims) }
  if (!result.supplied) return result
  result.invalid = Math.max(0, claims.length - 15)
  const seen = new Set()
  for (const claim of claims.slice(0,15)) {
    const hit = sent.find(item => item.kind === 'memory' && item.id === claim?.id)
    const quote = typeof claim?.quote === 'string' ? claim.quote.trim() : ''
    const source = hit?.sources.find(item => item.kind === claim.kind && item.id === claim.source)
    if (!source || !reported?.includes(hit.id) || hit.version !== claim.version || quote.length < Math.min(4,hit.title.length)
        || quote.length > 160 || !hit.title.includes(quote) || !live(hit,source)) {
      result.invalid++
      continue
    }
    const key = [hit.id,source.kind,source.id].join('/')
    if (!seen.has(key)) result.verified.push({id:hit.id,version:hit.version,kind:source.kind,source:source.id})
    seen.add(key)
  }
  return result
}
