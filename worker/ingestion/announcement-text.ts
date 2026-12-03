const MAX_ANNOUNCEMENT_TEXT = 24_000
const MAX_ANNOUNCEMENT_TEXT_BYTES = 24_000

/** Extracts transient HTML text for local evidence-quote validation; callers must not persist it. */
export async function extractAnnouncementText(html: string): Promise<string> {
  if (new TextEncoder().encode(html).byteLength > 2_000_000) throw new Error('Announcement page exceeds the text extraction limit')
  let text = ''
  const rewriter = new HTMLRewriter()
    .on('script, style, noscript, svg, nav, footer', { element(element) { element.remove() } })
    .on('body', { text(chunk) {
      if (text.length < MAX_ANNOUNCEMENT_TEXT) text += chunk.text.slice(0, MAX_ANNOUNCEMENT_TEXT - text.length) + ' '
    } })
  await rewriter.transform(new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })).text()
  const withoutControls = Array.from(text, character => {
    const codePoint = character.codePointAt(0) ?? 0
    return codePoint < 32 || codePoint === 127 ? ' ' : character
  }).join('')
  const normalized = withoutControls.replace(/\s+/g, ' ').trim()
  let byteLength = 0
  const bounded: string[] = []
  for (const character of normalized) {
    const codePoint = character.codePointAt(0) ?? 0
    const bytes = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4
    if (byteLength + bytes > MAX_ANNOUNCEMENT_TEXT_BYTES) break
    byteLength += bytes
    bounded.push(character)
  }
  return bounded.join('').trim()
}
