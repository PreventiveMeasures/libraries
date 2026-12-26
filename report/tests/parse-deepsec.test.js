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

describe('parseDeepsecFindings — format guard', () => {
  it('returns null when no `## SEVERITY (n)` header is present', () => {
    assert.equal(parseDeepsecFindings('plain text'), null)
    assert.equal(parseDeepsecFindings('# Title only'), null)
    assert.equal(parseDeepsecFindings('## Just a section\n\nbody'), null)
  })

  it('returns null when severity headers exist but no findings parse', () => {
    // Header but no `### title` blocks — findings array stays empty.
    const md = build('HIGH (0)', '')
    assert.equal(parseDeepsecFindings(md), null)
  })

  it('normalizes \\r\\n line endings', () => {
    const md = `${HEADER.replaceAll('\n', '\r\n')}## HIGH (1)\r\n\r\n### A finding\r\n\r\n- **File:** \`src/x.js\`\r\n- **Lines:** 1\r\n`
    const parsed = parseDeepsecFindings(md)
    assert.equal(parsed.findings.length, 1)
    assert.equal(parsed.findings[0].severity, 'high')
  })
})

describe('parseDeepsecFindings — severity tier mapping', () => {
  const cases = [
    ['CRITICAL', 'critical'],
    ['HIGH',     'high'],
    ['MEDIUM',   'medium'],
    ['LOW',      'low'],
    ['HIGH_BUG', 'high_bug'],
    ['BUG',      'bug'],
    ['INFO',     'informational'],
    ['INFORMATIONAL', 'informational'],
    ['UNKNOWN',  'medium'], // fallback so an unrecognized tier still surfaces
  ]
  for (const [src, expected] of cases) {
    it(`maps ${src} → ${expected}`, () => {
      const md = build(`${src} (1)`, '### A finding\n\n- **File:** `x.js`\n- **Lines:** 1\n')
      const parsed = parseDeepsecFindings(md)
      assert.equal(parsed.findings[0].severity, expected)
    })
  }
})

// DeepSec's three self-rated words onto the 0—10 scale the app filters
// and sorts by. The rungs are where they are for what that scale means
// here — 8 clears every floor the opening auto-tune can pick, 6 sits
// on the lowest of them, 4 stays clear of the 0 a withdrawn claim
// reads as — which parse-deepsec.js sets out in full.
describe('parseDeepsecFindings — confidence mapping', () => {
  const confidenceOf = (value) => {
    const line = value === null ? '' : `- **Confidence:** ${value}\n`
    const md = build('HIGH (1)', `### A finding\n\n- **File:** \`x.js\`\n- **Lines:** 1\n${line}`)
    return parseDeepsecFindings(md).findings[0].confidence
  }

  const cases = [
    ['high',   8],
    ['medium', 6],
    ['low',    4],
  ]
  for (const [text, numeric] of cases) {
    it(`maps confidence "${text}" → ${numeric}`, () => {
      assert.equal(confidenceOf(text), numeric)
    })
  }

  it('reads the word through whatever punctuation it arrives in', () => {
    assert.equal(confidenceOf('HIGH'), 8)
    assert.equal(confidenceOf('`medium`'), 6)
    assert.equal(confidenceOf('**Low**'), 4)
    assert.equal(confidenceOf('high.'), 8)
  })

  it('omits confidence when the block rated nothing', () => {
    assert.equal(confidenceOf(null), undefined)
  })

  it('reads a word the ladder does not know as the middle rung', () => {
    // NOT dropped: a finding carrying no confidence rides the TOP of
    // the scale, since an import carries none because its producer
    // emits none (ui filters.js confidenceOnScale). Dropping a rating
    // we couldn't read would put it above every finding that said
    // `high`.
    assert.equal(confidenceOf('uncertain'), 6)
    assert.equal(confidenceOf('very high'), 6)
  })
})

// The same report carries the verdict of DeepSec's second, adversarial
// pass — its answer to the question the `Confidence:` line above it is
// the first pass's guess at, made before that pass ever saw the
// finding.
describe('parseDeepsecFindings — the revalidation pass', () => {
  const withVerdict = (verdict, reasoning = 'The route is behind auth.') => build('HIGH (1)', [
    '### A finding',
    '',
    '- **File:** `x.js`',
    '- **Lines:** 1',
    '- **Confidence:** high',
    `- **Revalidation:** ${verdict}`,
    `- **Reasoning:** ${reasoning}`,
    '',
    'prose body.',
  ].join('\n'))

  const cases = [
    ['confirmed',          'confirmed'],
    ['~~false positive~~', 'refuted'],
    ['uncertain',          'unknown'],
  ]
  for (const [text, kind] of cases) {
    it(`maps the verdict "${text}" → ${kind}`, () => {
      const f = parseDeepsecFindings(withVerdict(text)).findings[0]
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
    const f = parseDeepsecFindings(withVerdict('confirmed', 'Reachable from **the** handler.')).findings[0]
    assert.equal(f.revalidateVerdict, 'Reachable from the handler.')
    assert.doesNotMatch(f.description, /Reachable from/u)
  })

  it('leaves the fields off a report the pass never ran over', () => {
    const md = build('HIGH (1)', '### A finding\n\n- **File:** `x.js`\n- **Lines:** 1\n- **Confidence:** high\n')
    const f = parseDeepsecFindings(md).findings[0]
    assert.equal(f.revalidate, undefined)
    assert.equal(f.revalidateVerdict, undefined)
    assert.equal(f.revalidateSource, undefined)
  })

  it('ignores a verdict word it does not know, reasoning and owner and all', () => {
    // Unlike confidence, there is no middle rung to fall back on: an
    // outcome the app hasn't got is one it can't stamp, and neither a
    // reasoning nor an owner says anything with no verdict over it.
    const f = parseDeepsecFindings(withVerdict('mitigated')).findings[0]
    assert.equal(f.revalidate, undefined)
    assert.equal(f.revalidateVerdict, undefined)
    assert.equal(f.revalidateSource, undefined)
  })
})

// The id a finding keeps is hashed from severity, description and
// location (finding-id.js) — never from the rating, and never from
// what the pass said. Reading a field this parser used to drop must
// not re-key anybody's stored triage, so the same finding has to hash
// the same with the pass's bullets and without them.
describe('parseDeepsecFindings — the id survives', () => {
  const body = (extra) => build('HIGH (1)', [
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
  ].join('\n'))

  it('is the same with the pass\'s bullets and without them', async () => {
    const plain = parseDeepsecFindings(body([])).findings[0]
    const stamped = parseDeepsecFindings(body([
      '- **Revalidation:** ~~false positive~~',
      '- **Reasoning:** The input is validated upstream.',
    ])).findings[0]
    assert.equal(stamped.revalidate, 'refuted')
    // Every field the fingerprint reads, unmoved.
    assert.equal(stamped.severity, plain.severity)
    assert.equal(stamped.description, plain.description)
    assert.equal(stamped.file, plain.file)
    assert.equal(stamped.line, plain.line)
    assert.equal(await deriveFindingId(stamped), await deriveFindingId(plain))
  })
})

describe('parseDeepsecFindings — file/line extraction', () => {
  it('strips backticks from file paths', () => {
    const md = build('HIGH (1)', '### F\n\n- **File:** `path/to/file.js`\n- **Lines:** 5\n')
    const parsed = parseDeepsecFindings(md)
    assert.equal(parsed.findings[0].file, 'path/to/file.js')
  })

  // DeepSec's schema allows no line numbers, and its report prints the
  // label all the same.
  it('reads an empty Lines as unknown, and the Slug under it as the slug', async () => {
    const md = build('HIGH (1)', '### F\n\n- **File:** `x.js`\n- **Lines:** \n- **Slug:** auth-bypass\n- **Confidence:** high\n\nBody.\n')
    const f = parseDeepsecFindings(md).findings[0]
    assert.equal(f.line, '?')
    assert.equal(f.slug, 'auth-bypass')
    // Golden, from when the slug's bullet was read as the line.
    assert.equal(await deriveFindingId(f), '0c4c47ca-0f33-4752-8b79-31c378679d05')
  })

  it('reads a value behind a no-break space', () => {
    const f = parseDeepsecFindings(build('HIGH (1)', '### F\n\n- **File:**\u00A0`x.js`\n- **Lines:**\u00A05\n')).findings[0]
    assert.deepEqual([f.file, f.line], ['x.js', '5'])
  })

  it('uses the first line from a comma-separated Lines value', () => {
    const md = build('HIGH (1)', '### F\n\n- **File:** `x.js`\n- **Lines:** 12, 24, 36\n')
    const parsed = parseDeepsecFindings(md)
    assert.equal(parsed.findings[0].line, '12')
  })

  it('falls back to "?" when Lines is absent', () => {
    const md = build('HIGH (1)', '### F\n\n- **File:** `x.js`\n')
    const parsed = parseDeepsecFindings(md)
    assert.equal(parsed.findings[0].line, '?')
  })

  it('falls back to "unknown" when File is absent', () => {
    const md = build('HIGH (1)', '### F\n\n- **Lines:** 1\n')
    const parsed = parseDeepsecFindings(md)
    assert.equal(parsed.findings[0].file, 'unknown')
  })
})

describe('parseDeepsecFindings — description + recommendation', () => {
  it('preserves the title line and prose body', () => {
    const md = build('HIGH (1)', [
      '### Use after free',
      '',
      '- **File:** `src/x.js`',
      '- **Lines:** 1',
      '',
      'The buffer is freed before the next read.',
      '',
    ].join('\n'))
    const f = parseDeepsecFindings(md).findings[0]
    assert.match(f.description, /Use after free/u)
    assert.match(f.description, /buffer is freed/u)
  })

  it('extracts recommendation from inline **Recommendation:** marker', () => {
    const md = build('MEDIUM (1)', [
      '### Title',
      '',
      '- **File:** `x.js`',
      '- **Lines:** 1',
      '',
      'prose body line.',
      '',
      '**Recommendation:** swap the order of A and B.',
    ].join('\n'))
    const f = parseDeepsecFindings(md).findings[0]
    assert.equal(f.recommendation, 'swap the order of A and B.')
    assert.doesNotMatch(f.description, /Recommendation/u)
  })

  it('strips bullet metadata lines from description', () => {
    const md = build('LOW (1)', [
      '### T',
      '',
      '- **File:** `x.js`',
      '- **Lines:** 7',
      '- **Slug:** rule-foo',
      '- **Confidence:** medium',
      '',
      'narrative.',
    ].join('\n'))
    const f = parseDeepsecFindings(md).findings[0]
    assert.doesNotMatch(f.description, /\*\*File:\*\*/u)
    assert.doesNotMatch(f.description, /\*\*Slug:\*\*/u)
    assert.match(f.description, /narrative\./u)
  })

  // DeepSec prints the fields, a blank line, then what the model wrote as
  // it is. The bullets below the blank line were read as fields too: out
  // of the description, and over the finding's own file and confidence.
  // The ids are golden, captured from the parser that did.
  it('keeps the bold bullets a report writes below the fields', async () => {
    const md = build('HIGH (1)', [
      '### Missing auth',
      '',
      '- **File:** `src/a.ts`',
      '- **Lines:** 10, 12',
      '- **Confidence:** high',
      '',
      'Two problems:',
      '',
      '- **No auth check**: anyone can call it.',
      '- **Rate limit:** none.',
      '',
      '**Recommendation:** Patch both:',
      '',
      '- **File:** `src/other.ts` needs the same check',
      '- **Confidence:** low that this is complete',
    ].join('\n'))
    const f = parseDeepsecFindings(md).findings[0]
    assert.equal(f.file, 'src/a.ts')
    assert.equal(f.confidence, 8)
    assert.equal(f.description, 'Missing auth\n\nTwo problems:\n\n- No auth check: anyone can call it.\n- Rate limit: none.')
    assert.match(f.recommendation, /^- File: `src\/other\.ts` needs the same check$/mu)
    assert.equal(await deriveFindingId(f), '46ccd1e2-ac98-4f8e-81b4-efcdf2097746')
  })

  it('strips ** bold markers from description', () => {
    const md = build('LOW (1)', [
      '### T',
      '',
      '- **File:** `x.js`',
      '- **Lines:** 1',
      '',
      'this **is bold** text',
    ].join('\n'))
    const f = parseDeepsecFindings(md).findings[0]
    assert.doesNotMatch(f.description, /\*\*/u)
    assert.match(f.description, /this is bold text/u)
  })

  it('captures the slug field', () => {
    const md = build('HIGH (1)', '### T\n\n- **File:** `x.js`\n- **Lines:** 1\n- **Slug:** sql-injection\n')
    const f = parseDeepsecFindings(md).findings[0]
    assert.equal(f.slug, 'sql-injection')
  })
})

describe('parseDeepsecFindings — multi-finding + multi-section', () => {
  it('handles multiple findings inside one severity section', () => {
    const md = build('HIGH (2)', [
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
    ].join('\n'))
    const parsed = parseDeepsecFindings(md)
    assert.equal(parsed.findings.length, 2)
    assert.equal(parsed.findings[0].file, 'a.js')
    assert.equal(parsed.findings[1].file, 'b.js')
  })

  it('handles multiple severity sections', () => {
    const md = `${HEADER}${[
      '## CRITICAL (1)',
      '',
      '### Crit',
      '',
      '- **File:** `c.js`',
      '- **Lines:** 1',
      '',
      '## LOW (1)',
      '',
      '### Low',
      '',
      '- **File:** `l.js`',
      '- **Lines:** 1',
    ].join('\n')}\n`
    const parsed = parseDeepsecFindings(md)
    assert.equal(parsed.findings.length, 2)
    assert.equal(parsed.findings[0].severity, 'critical')
    assert.equal(parsed.findings[1].severity, 'low')
  })

  it('returned shape carries `type: security` and `source: deepsec`', () => {
    const md = build('HIGH (1)', '### T\n\n- **File:** `x.js`\n- **Lines:** 1\n')
    const parsed = parseDeepsecFindings(md)
    assert.equal(parsed.type, 'security')
    assert.equal(parsed.source, 'deepsec')
  })
})

// A `### ` line in a fenced snippet — a markdown example — is code. Read
// as a heading, it ended the finding there and opened a fabricated one
// that took the real one's recommendation. The ids below are golden,
// captured from the fence-blind parser before the split read fences:
// the finding it cut short keeps the id its triage is stored under.
describe('parseDeepsecFindings — a `### ` line in fenced code', () => {
  const finding = (title, file) => [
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
  ].join('\n')

  it('stays in its finding, recommendation and all', () => {
    const { findings } = parseDeepsecFindings(build('HIGH (1)', finding('XSS in README renderer', 'src/render.js')))
    assert.equal(findings.length, 1)
    assert.equal(findings[0].file, 'src/render.js')
    assert.match(findings[0].description, /^### <img src=x onerror=alert\(1\)>$/mu)
    assert.equal(findings[0].recommendation, 'Sanitize the HTML.')
  })

  it('keeps the id the fence-blind split gave it', async () => {
    const [high] = parseDeepsecFindings(build('HIGH (1)', finding('XSS in README renderer', 'src/render.js'))).findings
    assert.equal(await deriveFindingId(high), 'a9b4c515-7936-44b7-8d2e-74df408b4ecc')
    // Through the informative tier too, whose id already rides an
    // `_idBasis` (severity.js) — the earlier cut's, not the whole block's.
    const [info] = parseDeepsecFindings(build('INFORMATIVE (1)', finding('Debug flag', 'src/a.js'))).findings
    assert.equal(info.severity, 'informational')
    assert.equal(await deriveFindingId(info), '1c596741-8e16-46ec-aad9-a51e00e1c3a1')
  })

  // The title line is never a cut: the fence-blind split never cut a
  // heading's own text, even one that opens on `### ` again.
  it('keeps the id of a finding whose title opens on `### `', async () => {
    const md = build('HIGH (1)', ['### ### Title', '', '- **File:** `src/a.js`', '- **Lines:** 3', '', '```md', '### in the snippet', '```'].join('\n'))
    const { findings } = parseDeepsecFindings(md)
    assert.equal(findings.length, 1)
    assert.equal(await deriveFindingId(findings[0]), '27697093-087f-4a81-997f-27ea6174d04a')
  })

  it('takes a line opening on inline code for text, not a fence', () => {
    const md = build('HIGH (2)', ['### A', '', '- **File:** `a.js`', '', '```x``` is called on input.', '', '---', '', '### B', '', '- **File:** `b.js`'].join('\n'))
    assert.deepEqual(parseDeepsecFindings(md).findings.map((f) => f.file), ['a.js', 'b.js'])
  })

  // DeepSec writes `**Recommendation:** ${recommendation}`, so the opening fence is behind the label.
  it('keeps a snippet that a recommendation or a reasoning opens on in its finding', async () => {
    const plain = (title) => [`### ${title}`, '', `- **File:** \`${title}.js\``, '', `${title} text`]
    const end = ['', '---', '']
    for (const fence of ['```', '~~~~']) {
      const md = build('HIGH (4)', [
        ...plain('A'), '', `**Recommendation:** ${fence}md`, '### Usage', fence, '', 'Then **test** it.', ...end,
        '### B', '', '- **File:** `B.js`', '- **Revalidation:** confirmed', `- **Reasoning:** ${fence}js`, 'hit(x)', fence, '', 'B text', ...end,
        ...plain('C'), '', '**Recommendation:** ```x``` it.', ...end,
        ...plain('D'), '', '**Recommendation:** Escape.', ...end,
      ].join('\n'))
      const { findings } = parseDeepsecFindings(md)
      assert.deepEqual(findings.map((f) => f.file), ['A.js', 'B.js', 'C.js', 'D.js'])
      assert.equal(findings[0].recommendation, `${fence}md\n### Usage\n${fence}\n\nThen test it.`)
      assert.equal(findings[2].recommendation, '```x``` it.')
      const [alone] = parseDeepsecFindings(build('HIGH (1)', plain('A').join('\n'))).findings
      assert.equal(await deriveFindingId(findings[0]), await deriveFindingId(alone))
    }
  })

  it('keeps a snippet that the first item of a list opens on in its finding', () => {
    for (const [marker, indent] of [['-', '  '], ['1.', '   ']]) {
      const recommendation = `${marker} \`\`\`md\n${indent}### Usage\n${indent}\`\`\``
      const md = build('HIGH (2)', `### A\n\n- **File:** \`a.js\`\n\n**Recommendation:** ${recommendation}\n\n---\n\n### B\n\n- **File:** \`b.js\``)
      const { findings } = parseDeepsecFindings(md)
      assert.deepEqual(findings.map((f) => f.file), ['a.js', 'b.js'])
      assert.equal(findings[0].recommendation, recommendation)
    }
  })

  it('keeps the findings after a recommendation whose snippet is never closed', () => {
    const md = build('HIGH (3)', ['a', 'b', 'c'].map((name) => `### ${name}\n\n- **File:** \`${name}.js\`\n\n**Recommendation:** ${name === 'a' ? '```js\nescape(x)' : 'Escape.'}\n`).join('\n---\n\n'))
    assert.deepEqual(parseDeepsecFindings(md).findings.map((f) => f.file), ['a.js', 'b.js', 'c.js'])
  })

  it('stamps nothing on a finding the fence-blind split read whole', () => {
    const [f] = parseDeepsecFindings(build('HIGH (1)', '### Plain\n\n- **File:** `src/b.js`\n\nNothing fenced.')).findings
    assert.equal(f._idBasis, undefined)
  })
})
