// Vercel DeepSec markdown findings parser — `report/src/parse-deepsec.js`.
// Pure function; covers severity tier mapping, confidence text →
// numeric mapping, the revalidation pass's verdict, recommendation
// extraction, and the `## SEVERITY (n)` + `### Title` two-level
// structure.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { deriveFindingId } from '../src/finding-id.js'
import { parseDeepsecFindings } from '../src/parse-deepsec.js'

const HEADER = [
  '# Vulnerability Scan Report',
  '',
  '| Project | example |',
  '',
  '## Summary',
  '',
  '| Total | 1 |',
  '',
].join('\n')

function build(severityHeader, findings) {
  return `${HEADER}## ${severityHeader}\n\n${findings}\n`
}

// The finding of a report that holds one block, of these lines.
const read = (...lines) => parseDeepsecFindings(build('HIGH (1)', lines.join('\n'))).findings[0]

describe('parseDeepsecFindings — format guard', () => {
  it('returns null when no `## SEVERITY (n)` header is present', () => {
    assert.equal(parseDeepsecFindings('plain text'), null)
    assert.equal(parseDeepsecFindings('# Title only'), null)
    assert.equal(parseDeepsecFindings('## Just a section\n\nbody'), null)
  })

  it('returns null when severity headers exist but no findings parse', () => {
    // Header but no `### title` blocks — findings array stays empty.
    assert.equal(parseDeepsecFindings(build('HIGH (0)', '')), null)
  })

  it('normalizes \\r\\n line endings', () => {
    const md = build('HIGH (1)', '### A finding\n\n- **File:** `src/x.js`\n- **Lines:** 1').replaceAll('\n', '\r\n')
    assert.deepEqual(parseDeepsecFindings(md).findings, [{ file: 'src/x.js', line: '1', severity: 'high', description: 'A finding' }])
  })
})

describe('parseDeepsecFindings — severity tier mapping', () => {
  for (const [src, expected] of [
    ['CRITICAL', 'critical'],
    ['HIGH',     'high'],
    ['MEDIUM',   'medium'],
    ['LOW',      'low'],
    ['HIGH_BUG', 'high_bug'],
    ['BUG',      'bug'],
    ['INFO',     'informational'],
    ['INFORMATIONAL', 'informational'],
    ['UNKNOWN',  'medium'], // fallback so an unrecognized tier still surfaces
  ]) {
    it(`maps ${src} → ${expected}`, () => {
      assert.equal(parseDeepsecFindings(build(`${src} (1)`, '### A finding')).findings[0].severity, expected)
    })
  }
})

// DeepSec's three self-rated words onto the 0—10 scale the app filters
// and sorts by. The rungs are where they are for what that scale means
// here — 8 clears every floor the opening auto-tune can pick, 6 sits
// on the lowest of them, 4 stays clear of the 0 a withdrawn claim
// reads as — which parse-deepsec.js sets out in full.
describe('parseDeepsecFindings — confidence mapping', () => {
  for (const [text, numeric] of [
    ['high', 8], ['medium', 6], ['low', 4],
    // The word, through whatever punctuation it arrives in.
    ['HIGH', 8], ['`medium`', 6], ['**Low**', 4], ['high.', 8],
    // A word the ladder does not know is the middle rung, and NOT
    // dropped: a finding carrying no confidence rides the TOP of the
    // scale, since an import carries none because its producer emits
    // none (ui filters.js confidenceOnScale). Dropping a rating we
    // couldn't read would put it above every finding that said `high`.
    ['uncertain', 6], ['very high', 6],
  ]) {
    it(`maps confidence "${text}" → ${numeric}`, () => {
      assert.equal(read('### A finding', '', `- **Confidence:** ${text}`).confidence, numeric)
    })
  }

  it('omits confidence when the block rated nothing', () => {
    assert.equal(read('### A finding', '', '- **Lines:** 1').confidence, undefined)
  })
})

// The same report carries the verdict of DeepSec's second, adversarial
// pass — its answer to the question the `Confidence:` line above it is
// the first pass's guess at, made before that pass ever saw the
// finding.
describe('parseDeepsecFindings — the revalidation pass', () => {
  const withVerdict = (verdict, reasoning = 'The route is behind auth.') => read(
    '### A finding',
    '',
    '- **Confidence:** high',
    `- **Revalidation:** ${verdict}`,
    `- **Reasoning:** ${reasoning}`,
    '',
    'prose body.',
  )

  for (const [text, kind] of [
    ['confirmed',          'confirmed'],
    ['~~false positive~~', 'refuted'],
    ['uncertain',          'unknown'],
  ]) {
    it(`maps the verdict "${text}" → ${kind}`, () => {
      const f = withVerdict(text)
      assert.equal(f.revalidate, kind)
      // Whose pass said so — the verdict travels onto findings from
      // other reports through dedup, where it would otherwise land
      // with no owner (ui group.js mergeDuplicateFields).
      assert.equal(f.revalidateSource, 'deepsec')
      // The verdict leaves the first pass's rating alone: the app is
      // what reads a ruled-out row as a 0 (ui filters.js
      // voidsConfidence), and it needs both to do it.
      assert.equal(f.confidence, 8)
    })
  }

  it('carries the reasoning as the pass\'s remark', () => {
    const f = withVerdict('confirmed', 'Reachable from **the** handler.')
    assert.equal(f.revalidateVerdict, 'Reachable from the handler.')
    assert.equal(f.description, 'A finding\n\nprose body.')
  })

  it('ignores a verdict word it does not know, reasoning and owner and all', () => {
    // Unlike confidence, there is no middle rung to fall back on: an
    // outcome the app hasn't got is one it can't stamp, and neither a
    // reasoning nor an owner says anything with no verdict over it.
    assert.deepEqual(withVerdict('mitigated'), { file: 'unknown', line: '?', severity: 'high', description: 'A finding\n\nprose body.', confidence: 8 })
  })
})

// The id a finding keeps is hashed from severity, description and
// location (finding-id.js) — never from the rating, and never from
// what the pass said. Reading a field this parser used to drop must
// not re-key anybody's stored triage, so the same finding has to hash
// the same with the pass's bullets and without them.
describe('parseDeepsecFindings — the id survives', () => {
  const body = (...extra) => read(
    '### A finding',
    '',
    '- **File:** `src/x.js`',
    '- **Lines:** 12',
    '- **Slug:** sql-injection',
    '- **Confidence:** high',
    ...extra,
    '',
    'The query is concatenated.',
    '',
    '**Recommendation:** parameterize it.',
  )

  it('is the same with the pass\'s bullets and without them', async () => {
    const plain = body()
    const stamped = body('- **Revalidation:** ~~false positive~~', '- **Reasoning:** The input is validated upstream.')
    // Every field but the pass's own, unmoved.
    assert.deepEqual(stamped, { ...plain, revalidate: 'refuted', revalidateSource: 'deepsec', revalidateVerdict: 'The input is validated upstream.' })
    assert.equal(await deriveFindingId(stamped), await deriveFindingId(plain))
  })
})

describe('parseDeepsecFindings — a finding\'s fields', () => {
  it('reads the bullets, the prose without its bold markers, and the inline **Recommendation:**', () => {
    // Nothing else: no verdict where the pass never ran, no `_idBasis`
    // where no fence hides a heading.
    assert.deepEqual(read(
      '### Use after free',
      '',
      '- **File:** `path/to/file.js`',
      '- **Lines:** 7',
      '- **Slug:** rule-foo',
      '- **Confidence:** medium',
      '',
      'The buffer **is freed** before the next read.',
      '',
      '**Recommendation:** swap the order of A and **B**.',
    ), {
      file: 'path/to/file.js',
      line: '7',
      severity: 'high',
      description: 'Use after free\n\nThe buffer is freed before the next read.',
      recommendation: 'swap the order of A and B.',
      confidence: 6,
      slug: 'rule-foo',
    })
  })

  // The id is golden, from when every bold bullet was a field and an empty one took the line under it.
  it('reads the list a finding opens on alone, and an empty value as none', async () => {
    const f = read(
      '### Missing auth', '',
      '- **File:**\u00A0`src/a.ts`', '- **Lines:** ', '- **Slug:** no-auth', '',
      'Two problems:', '- **No check**: anyone can call it.', '',
      '**Recommendation:** Patch both:', '- **File:** `src/b.ts` too',
    )
    assert.deepEqual([f.file, f.line, f.slug], ['src/a.ts', '?', 'no-auth'])
    assert.equal(f.description, 'Missing auth\n\nTwo problems:\n- No check: anyone can call it.')
    assert.equal(await deriveFindingId(f), '3bc5e768-3321-485d-bc03-1b38998576bc')
  })

  it('uses the first line from a comma-separated Lines value', () => {
    assert.equal(read('### F', '', '- **Lines:** 12, 24, 36').line, '12')
  })

  it('falls back to "unknown" and "?" when File and Lines are absent', () => {
    const f = read('### F', '', 'prose.')
    assert.equal(f.file, 'unknown')
    assert.equal(f.line, '?')
  })
})

describe('parseDeepsecFindings — multi-finding + multi-section', () => {
  it('reads every finding of every section into one report', () => {
    const md = build('CRITICAL (2)', [
      '### Finding A',
      '',
      '- **File:** `a.js`',
      '- **Lines:** 1',
      '',
      '---',
      '',
      '### Finding B',
      '',
      '- **File:** `b.js`',
      '- **Lines:** 2',
      '',
      '## LOW (1)',
      '',
      '### Low',
      '',
      '- **File:** `l.js`',
      '- **Lines:** 1',
    ].join('\n'))
    assert.deepEqual(parseDeepsecFindings(md), { type: 'security', source: 'deepsec', findings: [
      { file: 'a.js', line: '1', severity: 'critical', description: 'Finding A' },
      { file: 'b.js', line: '2', severity: 'critical', description: 'Finding B' },
      { file: 'l.js', line: '1', severity: 'low', description: 'Low' },
    ] })
  })
})

// A `### ` line in a fenced snippet — a markdown example — is code. Read
// as a heading, it ended the finding there and opened a fabricated one
// that took the real one's recommendation. The ids below are golden,
// captured from the fence-blind parser before the split read fences:
// the finding it cut short keeps the id its triage is stored under.
describe('parseDeepsecFindings — a `### ` line in fenced code', () => {
  // The one finding of a one-finding report, and no fabricated second.
  const only = (header, ...lines) => {
    const { findings } = parseDeepsecFindings(build(header, lines.join('\n')))
    assert.equal(findings.length, 1)
    return findings[0]
  }
  const fenced = (title, file) => [
    `### ${title}`,
    '',
    `- **File:** \`${file}\``,
    '- **Lines:** 12',
    '',
    'A crafted README injects script:',
    '',
    '```md',
    '### <img src=x onerror=alert(1)>',
    '```',
    '',
    '**Recommendation:** Sanitize the HTML.',
  ]

  it('stays in its finding, recommendation and all, under the id the fence-blind split gave it', async () => {
    const high = only('HIGH (1)', ...fenced('XSS in README renderer', 'src/render.js'))
    assert.equal(high.file, 'src/render.js')
    assert.equal(high.description, 'XSS in README renderer\n\nA crafted README injects script:\n\n```md\n### <img src=x onerror=alert(1)>\n```')
    assert.equal(high.recommendation, 'Sanitize the HTML.')
    assert.equal(await deriveFindingId(high), 'a9b4c515-7936-44b7-8d2e-74df408b4ecc')
  })

  // An informative finding's id already rides an `_idBasis` (severity.js)
  // — the earlier cut's, not the whole block's.
  it('keeps that id through the informative tier too', async () => {
    const info = only('INFORMATIVE (1)', ...fenced('Debug flag', 'src/a.js'))
    assert.equal(info.severity, 'informational')
    assert.equal(await deriveFindingId(info), '1c596741-8e16-46ec-aad9-a51e00e1c3a1')
  })

  // The title line is never a cut: the fence-blind split never cut a
  // heading's own text, even one that opens on `### ` again.
  it('keeps the id of a finding whose title opens on `### `', async () => {
    const f = only('HIGH (1)', '### ### Title', '', '- **File:** `src/a.js`', '- **Lines:** 3', '', '```md', '### in the snippet', '```')
    assert.equal(await deriveFindingId(f), '27697093-087f-4a81-997f-27ea6174d04a')
  })

  it('takes a line opening on inline code for text, not a fence', () => {
    const md = build('HIGH (2)', ['### A', '', '- **File:** `a.js`', '', '```x``` is called on input.', '', '---', '', '### B', '', '- **File:** `b.js`'].join('\n'))
    assert.deepEqual(parseDeepsecFindings(md).findings.map((f) => f.file), ['a.js', 'b.js'])
  })

  it('ends a snippet that starts on its label\'s line with its fence, or with its finding where it has none', () => {
    for (const value of [
      '**Recommendation:** ```md\n### Usage\n```', '**Recommendation:** - ```md\n  ### Usage\n  ```',
      '- **Reasoning:** ~~~\nhit(x)\n~~~', '**Recommendation:** ```js\nescape(x)',
    ]) {
      const { findings } = parseDeepsecFindings(build('HIGH (2)', `### A\n\n${value}\n\n---\n\n### B`))
      assert.deepEqual(findings.map((f) => f.description.split('\n')[0]), ['A', 'B'], value)
    }
  })
})
