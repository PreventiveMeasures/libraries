// Frozen: the id fingerprint of a DeepSec finding, a second parse of its block as parse-deepsec.js read it before it
// held the fields to the list a block opens on, with every bold bullet in the block a field. Every byte is in stored
// uuids: change nothing, share nothing with parse-deepsec.js; tests/parse-deepsec.test.js pins it.

export function frozenIdBasis(block, severity) {
  const nl = block.indexOf('\n')
  const title = (nl === -1 ? block : block.slice(0, nl)).trim()
  const body = (nl === -1 ? '' : block.slice(nl + 1)).replace(/\n---\s*$/u, '').trim()

  const fields = Object.create(null)
  for (const m of body.matchAll(/^- \*\*([^:*]+):\*\*\s*(.+)$/gmu)) fields[m[1].trim().toLowerCase()] = m[2].trim()

  const recommendation = /^\*\*Recommendation:\*\*\s*/mu.exec(body)
  const description = body.slice(0, recommendation?.index)
    .split('\n')
    .filter((line) => !/^\s*- \*\*/u.test(line))
    .join('\n')
    .replaceAll('**', '')
    .trim()

  return {
    severity,
    description: [title, description].filter(Boolean).join('\n\n'),
    file: (fields.file || 'unknown').replace(/^`(.*)`$/u, '$1'),
    line: (fields.lines || '').split(',').map((s) => s.trim()).find(Boolean) || '?',
  }
}
