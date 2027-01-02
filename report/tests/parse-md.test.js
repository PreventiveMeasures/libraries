// Markdown findings parser — `report/src/parse-md.js`. Pure function; the
// only globals it touches are RegExp / String prototype methods, so
// every branch is testable directly.
//
// Format reminder (one finding shown):
//
//   # <Title>
//
//   ## Details
//   <Details>
//
//   ## Evidence
//   1. [<name>](<url>)
//      <Description>
//   2. [<name>](<url>)
//      <Description>
//
//   …other optional sections…
//
// Older reports carry `## Location` ([<name>](<url>)) instead; both
// paths are pinned below.
//
//   ---
//   **Severity:** <critical|high|medium|low>
//   **Status:** Open
//   **Category:** <category>
//   **Repository:** <owner/repo>
//   **Branch:** <branch>
//   **Date created:** <YYYY-MM-DD>

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { parseMarkdownFindings } from '../src/parse-md.js'

// What a report reads as, but for what its ids are hashed from
// (finding-id-md.test.js).
function read(md) {
  const data = parseMarkdownFindings(md)
  for (const f of data.findings) delete f._idBasis
  return data
}
const first = (md) => read(md).findings[0]

// A finding cited by nothing but its `## Location`.
const assertLocated = (ref, at) => {
  assert.deepEqual(first(`# T\n\n## Location\n${ref}\n\n---\n**Severity:** medium`), { ...at, severity: 'medium', description: 'T' })
}

// A finding with these lines for its `## Evidence`, between two sections.
const evidenced = (...lines) => first([
  '# T', '',
  '## Details', 'Something is wrong.', '',
  '## Evidence', ...lines, '',
  '## Impact', 'Bad.', '',
  '---', '**Severity:** high',
].join('\n'))

// Its evidence, and its own location: the first row's.
function assertEvidence(lines, evidence) {
  const f = evidenced(...lines)
  assert.deepEqual(f.evidence, evidence)
  assert.deepEqual([f.file, f.line, f.location], [evidence[0].file, evidence[0].line, evidence[0].url])
}

describe('parseMarkdownFindings — format guards', () => {
  for (const [name, md] of [
    ['empty input', ''],
    ['plain text without an h1', 'not a finding\nfoo bar'],
    ['h2-only input (must start with h1)', '## Subhead\n\ncontent'],
    // Just an h1 with no title text → block returns null → findings=[].
    ['a document no block of which is a finding', '# \n\n'],
  ]) {
    it(`returns null for ${name}`, () => {
      assert.equal(parseMarkdownFindings(md), null)
    })
  }

  it('normalizes \\r\\n line endings', () => {
    assert.deepEqual(first('# Title\r\n\r\n---\r\n**Severity:** high\r\n'), { file: 'unknown', line: '?', severity: 'high', description: 'Title' })
  })
})

describe('parseMarkdownFindings — single finding', () => {
  it('extracts title and severity, with default file/line and nothing the report left out', () => {
    assert.deepEqual(read('# Title here\n\n---\n**Severity:** critical\n'), {
      type: 'security',
      source: 'claude-security',
      findings: [{ file: 'unknown', line: '?', severity: 'critical', description: 'Title here' }],
    })
  })

  const severityOf = (meta) => first(`# T\n\n---\n${meta}\n`).severity

  it('defaults severity to medium when missing or unrecognized', () => {
    assert.equal(severityOf('**Status:** Open'), 'medium')
    assert.equal(severityOf('**Severity:** spicy'), 'medium')
  })

  it('accepts every documented severity tier, lowercased', () => {
    for (const sev of ['critical', 'high', 'medium', 'low', 'high_bug', 'bug', 'informational']) {
      assert.equal(severityOf(`**Severity:** ${sev}`), sev)
    }
    assert.equal(severityOf('**Severity:** HIGH'), 'high')
  })
})

describe('parseMarkdownFindings — sections', () => {
  // The two narrative sections a Claude Security report names, the
  // reproduction and the fix, go to the two slots a native dump fills, so
  // the card draws both the same way it draws a dump's — each its own
  // collapsible section (render-finding.js), not a paragraph in the
  // description, which the card can only draw open.
  //
  // The renderer turns `**bold**` into real <strong> emphasis, so the
  // report's own markers are kept rather than stripped — as are the
  // `**Label:**` prefixes this parser adds.
  it('builds description from title + Details + Impact, reproduction and recommendation their own fields', () => {
    assert.deepEqual(first([
      '# Bad thing',
      '',
      '## Details',
      'This **is bold** text.',
      '',
      '## Impact',
      'Things broke.',
      '',
      '## Reproduction steps',
      'Step 1.',
      '',
      '## Recommended fix',
      'Use **safeMerge()**.',
      '',
      '---',
      '**Severity:** high',
    ].join('\n')), {
      file: 'unknown',
      line: '?',
      severity: 'high',
      description: 'Bad thing\n\nThis **is bold** text.\n\n**Impact:** Things broke.',
      reproduction: 'Step 1.',
      recommendation: 'Use **safeMerge()**.',
    })
  })

  it('starts an Impact opening on a snippet on a line of its own', () => {
    assert.equal(first('# T\n\n## Impact\n```sh\nls\n```\n').description, 'T\n\n**Impact:**\n```sh\nls\n```')
  })
})

describe('parseMarkdownFindings — location parsing', () => {
  it('extracts file + line from a markdown link with #L<n> anchor', () => {
    assertLocated('[src/foo.js](https://github.com/o/r/blob/HEAD/src/foo.js#L42)', { file: 'src/foo.js', line: '42', location: 'https://github.com/o/r/blob/HEAD/src/foo.js#L42' })
  })

  it('extracts line from a `:42` suffix on the file path', () => {
    assertLocated('[src/foo.js:99](https://example.com/src/foo.js)', { file: 'src/foo.js', line: '99', location: 'https://example.com/src/foo.js' })
  })

  it('prefers #L<n> anchor over `:<n>` suffix when both are present', () => {
    assertLocated('[src/foo.js:99](https://example.com/src/foo.js#L7)', { file: 'src/foo.js', line: '7', location: 'https://example.com/src/foo.js#L7' })
  })

  it('unescapes a path the report escaped for markdown', () => {
    // The URL is left exactly as written — it is the id discriminator.
    assertLocated('[a/b/\\_cc\\_cc/index.js:10](https://example.com/a.ts#L10)', { file: 'a/b/_cc_cc/index.js', line: '10', location: 'https://example.com/a.ts#L10' })
  })

  it('falls back to raw text when no markdown link is present', () => {
    assertLocated('src/foo.js', { file: 'src/foo.js', line: '?', location: 'src/foo.js' })
  })
})

// `## Evidence` — the newer Claude Security layout, a numbered list
// where each row cites one site and notes what it shows. The FIRST row
// is the finding's location; every row lands on `finding.evidence` as
// structured data (the card renders it as a list, and the text surfaces
// rebuild the markdown from it), so the description does NOT repeat it.
describe('parseMarkdownFindings — evidence section', () => {
  it('takes the location from the first row, and lands every row on `evidence`, ref + note apart', () => {
    assert.deepEqual(evidenced(
      '1. [libs/libraries/a.ts:10–20](https://github.com/o/r/blob/abc123/libs/libraries/a.ts#L10-L20)',
      '   Entry point that parses the payload.',
      '2. [libs/libraries/b.ts:30](https://github.com/o/r/blob/abc123/libs/libraries/b.ts#L30)',
      '   The sink.',
    ), {
      file: 'libs/libraries/a.ts',
      line: '10-20',
      location: 'https://github.com/o/r/blob/abc123/libs/libraries/a.ts#L10-L20',
      severity: 'high',
      description: 'T\n\nSomething is wrong.\n\n**Impact:** Bad.',
      evidence: [
        {
          file: 'libs/libraries/a.ts',
          line: '10-20',
          url: 'https://github.com/o/r/blob/abc123/libs/libraries/a.ts#L10-L20',
          text: 'Entry point that parses the payload.',
        },
        {
          file: 'libs/libraries/b.ts',
          line: '30',
          url: 'https://github.com/o/r/blob/abc123/libs/libraries/b.ts#L30',
          text: 'The sink.',
        },
      ],
    })
  })

  const A10 = '[src/a.ts:10](https://example.com/a.ts#L10)'
  const CITED = { file: 'src/a.ts', line: '10', url: 'https://example.com/a.ts#L10' }

  for (const [name, lines, evidence] of [
    ['keeps a single-line reference single', [`1. ${A10}`], [CITED]],
    ['left-trims a note and keeps its own line breaks', [`1. ${A10}`, '   First note line.', '      Second note line.'],
      [{ ...CITED, text: 'First note line.\nSecond note line.' }]],
    ['normalizes an en-dashed line range to a plain hyphen', ['1. [src/a.ts:10–20](https://example.com/a.ts)'],
      [{ file: 'src/a.ts', line: '10-20', url: 'https://example.com/a.ts' }]],
    ['reads a range from a `#L10-L20` anchor', ['1. [src/a.ts](https://example.com/a.ts#L10-L20)'],
      [{ file: 'src/a.ts', line: '10-20', url: 'https://example.com/a.ts#L10-L20' }]],
    // Reports escape the markdown metacharacters in a path — an
    // underscore would otherwise open emphasis — so `\_` is the report's
    // markup, not part of the name the displays print (and not part of
    // the path a reconstructed blob URL has to address).
    ['unescapes a path the report escaped for markdown', ['1. [a/b/\\_cc\\_cc/index.js:10–20](https://example.com/a.ts#L10-L20)'],
      [{ file: 'a/b/_cc_cc/index.js', line: '10-20', url: 'https://example.com/a.ts#L10-L20' }]],
    ['sheds backticks around the path', ['1. [`src/a.ts:10`](https://example.com/a.ts)'],
      [{ file: 'src/a.ts', line: '10', url: 'https://example.com/a.ts' }]],
    ['accepts bulleted rows', [`- ${A10}`, '- [src/b.ts:20](https://example.com/b.ts#L20)'],
      [CITED, { file: 'src/b.ts', line: '20', url: 'https://example.com/b.ts#L20' }]],
    ['keeps a snippet and a list under a row in its note, the whole list indented or not', [
      `   1. ${A10}`, '      ```diff', '      - run(a)', '      ```', '\t\t- the body', '   2. src/b.ts:20',
    ], [{ ...CITED, text: '```diff\n- run(a)\n```\n- the body' }, { file: 'src/b.ts', line: '20' }]],
    ['never takes a row\'s prose as the location', [`1. ${A10}`, '   Prose under the row, not a reference.'],
      [{ ...CITED, text: 'Prose under the row, not a reference.' }]],
    ['reads a lone unmarked reference line', [A10], [CITED]],
    ['picks the linked line out of an unmarked section, prose as its note', ['The flaw sits in the loader:', A10],
      [{ ...CITED, text: 'The flaw sits in the loader:' }]],
  ]) {
    it(name, () => assertEvidence(lines, evidence))
  }

  it('leaves `url` unset for a row that carries no link', () => {
    const f = evidenced('1. src/a.ts:10', '   A note.')
    assert.deepEqual(f.evidence, [{ file: 'src/a.ts', line: '10', text: 'A note.' }])
    // …while the finding-level `location` keeps its raw-text fallback,
    // which finding-id.js uses as the id discriminator.
    assert.equal(f.location, 'src/a.ts:10')
  })

  it('leaves prose-only evidence in the description, file unknown', () => {
    // Nothing parses out of it, so dropping it would lose it.
    assert.deepEqual(evidenced('Nothing citable here.', 'Only prose.'), {
      file: 'unknown',
      line: '?',
      severity: 'high',
      description: 'T\n\nSomething is wrong.\n\n**Evidence:**\nNothing citable here.\nOnly prose.\n\n**Impact:** Bad.',
    })
  })

  it('lets `## Location` win when a report carries both', () => {
    // The Evidence rows are still carried.
    assertLocated('[src/loc.ts:5](https://example.com/loc.ts#L5)\n\n## Evidence\n1. [src/ev.ts:10](https://example.com/ev.ts#L10)', {
      file: 'src/loc.ts',
      line: '5',
      location: 'https://example.com/loc.ts#L5',
      evidence: [{ file: 'src/ev.ts', line: '10', url: 'https://example.com/ev.ts#L10' }],
    })
  })
})

describe('parseMarkdownFindings — metadata', () => {
  // Claude Security is one analyzer; what it filed a finding under is
  // the finding's category, kept as the report wrote it. The `source`
  // marker names the analyzer, so no per-finding `type` is stamped (it
  // would read as one run per category in the header and the export).
  it('captures repository, branch, dateCreated, status and category, and no analyzer type', () => {
    assert.deepEqual(first([
      '# T',
      '',
      '---',
      '**Severity:** high',
      '**Status:** Open',
      '**Category:** Insufficient Verification of Data Authenticity',
      '**Repository:** alice/widget',
      '**Branch:** main',
      '**Date created:** 2026-01-15',
    ].join('\n')), {
      file: 'unknown',
      line: '?',
      severity: 'high',
      description: 'T',
      repo: { github: 'alice/widget' },
      branch: 'main',
      dateCreated: '2026-01-15',
      status: 'Open',
      category: 'Insufficient Verification of Data Authenticity',
    })
  })

  it('reads an empty value as none, and one behind a no-break space', () => {
    assert.deepEqual(first('# T\n\n---\n**Status:**\n**Severity:**\u00A0high\n'), { file: 'unknown', line: '?', severity: 'high', description: 'T' })
  })

  it('reports the security category at the report level, whatever the findings are filed under', () => {
    const md = [
      '# T1\n\n---\n**Severity:** medium\n**Category:** Quality',
      '# T2\n\n---\n**Severity:** medium\n**Category:** Security',
    ].join('\n\n')
    assert.equal(parseMarkdownFindings(md).type, 'security')
  })
})

describe('parseMarkdownFindings — multiple findings', () => {
  it('parses two findings separated by `---` between them', () => {
    assert.deepEqual(read('# Finding A\n\n---\n**Severity:** high\n\n# Finding B\n\n---\n**Severity:** low').findings, [
      { file: 'unknown', line: '?', severity: 'high', description: 'Finding A' },
      { file: 'unknown', line: '?', severity: 'low', description: 'Finding B' },
    ])
  })

  it('skips blocks with no title (whitespace-only title)', () => {
    // First block opens with `# \n` — title is empty, parseBlock returns null.
    // The valid block follows. Use a `## ` so the empty-title block still
    // has a body that doesn't get confused for the next h1.
    assert.deepEqual(read('# \n\n## Stub\nignored\n\n# Real title\n\n---\n**Severity:** medium\n').findings, [
      { file: 'unknown', line: '?', severity: 'medium', description: 'Real title' },
    ])
  })
})

// Paths that carry brackets or parens of their own — a Next.js app
// router writes `app/(main)/[id]/page.ts`, and the report links it as
// `[<path>:<line>](<url>)`. Read with a label class that stops at the
// first `]`, none of these matched at all: the whole `[…](…)` text
// became the file name, the line came back `?`, and an evidence row
// lost its url with it.
describe('parseMarkdownFindings — paths with brackets and parens', () => {
  const REF = '[a/b/src/app/(main)/c/[id]/index.ts:123–124](https://github.com/org/repo/blob/master/a/b/c/app/%28main%29/c/%5Bid%5D/index.ts#L123-L124)'
  const FILE = 'a/b/src/app/(main)/c/[id]/index.ts'
  const URL = 'https://github.com/org/repo/blob/master/a/b/c/app/%28main%29/c/%5Bid%5D/index.ts#L123-L124'

  it('reads the path, the line and the url out of the link', () => {
    assertLocated(REF, { file: FILE, line: '123-124', location: URL })
  })

  it('keeps a url whose own parens were never encoded', () => {
    // Markdown ends a bare destination on the first UNBALANCED `)`, so
    // `(main)` inside it is part of the url; stopping at the first one
    // truncated it to `…/app/(main`.
    assertLocated('[app/(main)/x.ts:7](https://github.com/o/r/blob/m/app/(main)/x.ts#L7)', { file: 'app/(main)/x.ts', line: '7', location: 'https://github.com/o/r/blob/m/app/(main)/x.ts#L7' })
  })

  it('takes the angle-bracket form this library\'s own writer emits', () => {
    // md-text.js `link` wraps a url holding a space, a paren or an
    // angle bracket, so an export of one of these findings comes back
    // through here on re-import.
    assertLocated('[app/(main)/[id]/x.ts:7-9](<https://github.com/o/r/blob/m/app/(main)/[id]/x.ts#L7-L9>)', { file: 'app/(main)/[id]/x.ts', line: '7-9', location: 'https://github.com/o/r/blob/m/app/(main)/[id]/x.ts#L7-L9' })
  })

  it('unescapes brackets a report escaped for markdown', () => {
    assertLocated('[a/b/app/\\[id\\]/index.ts:12](https://example.com/x#L12)', { file: 'a/b/app/[id]/index.ts', line: '12', location: 'https://example.com/x#L12' })
  })

  it('gives every evidence row its own path, line and url', () => {
    assertEvidence([
      `1. ${REF}`,
      '   The segment is read here.',
      '2. [app/(main)/[id]/query.ts:8](https://github.com/o/r/blob/m/q.ts#L8)',
    ], [
      { file: FILE, line: '123-124', url: URL, text: 'The segment is read here.' },
      { file: 'app/(main)/[id]/query.ts', line: '8', url: 'https://github.com/o/r/blob/m/q.ts#L8' },
    ])
  })

  it('finds such a link in an Evidence section written without markers', () => {
    // The marker-less fallback looks for the first line carrying a
    // link — which a bracketed path used to hide from it, leaving the
    // section as prose in the description and the finding unlocated.
    assertEvidence(['See the handler:', REF, 'and the loader.'], [{ file: FILE, line: '123-124', url: URL, text: 'See the handler:\nand the loader.' }])
  })

  it('starts at the first real link, not at the first bracket', () => {
    // A bracket pair that closes with no `(` behind it is not a
    // label — `[context]` here — and the reading has to carry on past
    // it rather than swallow it into the next link's label.
    assertLocated('[context] see [src/a.ts:7](https://example.com/a.ts#L7)', { file: 'src/a.ts', line: '7', location: 'https://example.com/a.ts#L7' })
  })

  it('keeps a url whose own paren never closes', () => {
    // No balanced reading of that url exists, so it is read to the
    // first `)` — how it was read before there was a scanner.
    assertLocated('[src/(legacy/file.ts:7](https://example.com/src/(legacy/file.ts#L7)', { file: 'src/(legacy/file.ts', line: '7', location: 'https://example.com/src/(legacy/file.ts#L7' })
  })

  it('takes a url whose own parens nest', () => {
    assertLocated('[src/a(foo(bar)).ts:7](https://example.com/a(foo(bar)).ts#L7)', { file: 'src/a(foo(bar)).ts', line: '7', location: 'https://example.com/a(foo(bar)).ts#L7' })
  })

  it('keeps a path whose bracket never closes', () => {
    // No balanced reading of these brackets exists, so the label is
    // read up to the first `]` — which is how this was read before
    // there was a scanner, and the path survives whole.
    assertLocated('[src/[id.ts:7](https://example.com/x#L7)', { file: 'src/[id.ts', line: '7', location: 'https://example.com/x#L7' })
    // The same rule, applied to a label that is prose rather than a
    // path: it reads as it always did, to the first `]`, rather than
    // the scanner picking the link out of the middle of it.
    assertLocated('[unclosed [src/a.ts:7](https://example.com/a.ts#L7)', { file: 'unclosed [src/a.ts', line: '7', location: 'https://example.com/a.ts#L7' })
  })

  it('reads past a badge to the reference behind it', () => {
    // An empty label is no label, and an empty destination no
    // destination — which is what lets the reading reach the second
    // link here rather than stopping at the image in front of it.
    assertLocated('![](badge.svg) [src/a.ts:7](https://example.com/a.ts#L7)', { file: 'src/a.ts', line: '7', location: 'https://example.com/a.ts#L7' })
    assertLocated('[]() [src/b.ts:9](https://example.com/b.ts#L9)', { file: 'src/b.ts', line: '9', location: 'https://example.com/b.ts#L9' })
  })

  it('reads past a destination a space broke', () => {
    // `not\\ a-url` is a backslash and a space, not an escaped space:
    // only punctuation can be escaped, and the space ends a bare
    // destination — so this is not a link, and the reference behind it
    // is.
    assertLocated('[badge](not\\ a-url) [src/a.ts:7](https://example.com/a.ts#L7)', { file: 'src/a.ts', line: '7', location: 'https://example.com/a.ts#L7' })
    // …while a backslash that IS an escape still hides what follows it.
    assertLocated('[a](https://example.com/x\\)y#L1)', { file: 'a', line: '1', location: 'https://example.com/x\\)y#L1' })
  })

  it('still leaves a line with no link as the raw text it is', () => {
    assertLocated('a/b/app/(main)/[id]/index.ts:12', { file: 'a/b/app/(main)/[id]/index.ts', line: '12', location: 'a/b/app/(main)/[id]/index.ts:12' })
  })
})

// `## Reproduction steps` as a reader can follow it. Claude Security
// sometimes writes a whole sequence as ONE list item with `N)` markers
// run into its text, and a single step as a one-item list — neither of
// which reads as a list, and neither of which is what the card should
// print (parse-md.js normalizeStepList).
describe('parseMarkdownFindings — reproduction steps', () => {
  const repro = (section) => parseMarkdownFindings(
    `# T\n\n## Details\nD.\n\n## Reproduction steps\n${section}\n\n---\n**Severity:** medium\n`,
  ).findings[0].reproduction

  it('splits a run-in enumeration into a step per line', () => {
    assert.equal(
      repro('1. 1) Save a payload 2) Restart the worker 3) Watch the log 4) Read the flag 6) Clean up'),
      ['1. Save a payload', '2. Restart the worker', '3. Watch the log', '4. Read the flag', '6. Clean up'].join('\n'),
    )
  })

  it('keeps the numbers the report gave the steps, gaps and all', () => {
    // A `9)` behind a `4)` is the report's own count, and this text is
    // printed as written — renumbering it would invent a sequence.
    assert.equal(repro('1. 1) A 2) B 4) C 9) D'), '1. A\n2. B\n4. C\n9. D')
  })

  it('reads the enumeration whether or not an outer marker wraps it', () => {
    for (const outer of ['1. ', '2. ', '- ', '* ', '']) {
      assert.equal(repro(`${outer}1) A 2) B`), '1. A\n2. B', JSON.stringify(outer))
    }
  })

  it('leaves a single step as prose, its marker gone', () => {
    for (const one of ['1. Only step', '- Only step', '7. Only step', '1. 1) Only step', '1) Only step']) {
      assert.equal(repro(one), 'Only step', one)
    }
  })

  it('keeps prose, and a list that is already one', () => {
    for (const kept of [
      'Feed it a crafted file.',
      '1. Do X.\n2. Watch Y.',
      '- Do X.\n- Watch Y.',
      '```\n1) A 2) B\n```',
      '1. 1) Save 2) Restart\n\n2. 1) Again 2) More',
    ]) {
      assert.equal(repro(kept), kept, JSON.stringify(kept))
    }
  })

  it('reads a number in parens as prose, not a marker', () => {
    assert.equal(
      repro('1. 1) Run `curl(1)` twice 2) Check (2) results 3) Done'),
      '1. Run `curl(1)` twice\n2. Check (2) results\n3. Done',
    )
  })

  it('leaves a sequence it cannot read alone', () => {
    // Counting down, repeating a number, cut off mid-sequence, or no
    // step at all: each is an enumeration, none is one to take apart.
    // With or without an outer marker — where the sequence IS the item,
    // the number it opens on is a step's, and unwrapping would drop it.
    for (const odd of [
      '1. 3) Later 2) Earlier', '3) Later 2) Earlier',
      '1. 1) A 1) A', '1) A 1) A',
      '1. 1) A 2)', '1) A 2)',
      '1.',
    ]) {
      assert.equal(repro(odd), odd, JSON.stringify(odd))
    }
  })

  it('keeps the lines under the item it rewrote', () => {
    assert.equal(repro('1. 1) A 2) B\nTrailing prose.'), '1. A\n2. B\nTrailing prose.')
  })

  it('takes what a lone step holds out of the item with it', () => {
    assert.equal(repro('10. Run:\n\n    ```sh\n      a\n    ```\nDone:\n\n    b'), 'Run:\n\n```sh\n  a\n```\nDone:\n\n    b')
    assert.equal(repro('1. 1) A 2) Run:\n   ```sh\n   ```'), '1. A\n2. Run:\n   ```sh\n   ```')
  })
})

// A `# comment` in a fenced shell or Python snippet is code. Read as a
// heading, it ended the finding there — the metadata after the fence
// went to a fabricated finding named after the comment, and the real
// one fell back to medium with no repository.
describe('parseMarkdownFindings — a `# ` line in fenced code', () => {
  it('stays in its finding, and the finding keeps what follows the fence', () => {
    assert.deepEqual(read([
      '# SQL injection in search',
      '',
      '## Reproduction steps',
      '```sh',
      '# start the server',
      'npm start',
      '```',
      '',
      '---',
      '**Severity:** high',
      '**Repository:** acme/app',
      '',
      '# Second finding',
      '',
      '---',
      '**Severity:** low',
    ].join('\n')).findings, [
      {
        file: 'unknown',
        line: '?',
        severity: 'high',
        description: 'SQL injection in search',
        reproduction: '```sh\n# start the server\nnpm start\n```',
        repo: { github: 'acme/app' },
      },
      { file: 'unknown', line: '?', severity: 'low', description: 'Second finding' },
    ])
  })

  it('keeps a `---` or `## ` line there in its section, and the severity where the fence never closes', () => {
    for (const details of ['```yaml\n---\na: 1\n## b\n```', '```yaml\na: 1']) {
      assert.deepEqual(first(`# T\n\n## Details\n${details}\n\n---\n**Severity:** high\n`),
        { file: 'unknown', line: '?', severity: 'high', description: `T\n\n${details}` })
    }
  })

  for (const [name, section] of [
    ['ends a step\'s unclosed snippet with the step, not the report',
      ['## Reproduction steps', '1. Run:', '', '   ```sh', '   curl -X POST /api', '', '## Impact', 'RCE.']],
    ['ends a step at a block tag, so a fence after it holds its `# ` lines',
      ['## Reproduction steps', '1. Run the server', '<div>', '', '   ```sh', '# start it', 'curl', '   ```']],
    ['ends a step at its setext underline, so a fence after it holds its `# ` lines',
      ['## Reproduction steps', '- foo', '  ===', 'prose', '   ```sh', '# start it', 'curl', '   ```']],
    ['takes a line opening on inline code for text, not a fence',
      ['## Details', '```x``` is called on input.']],
  ]) {
    it(name, () => {
      const md = ['# A', '', ...section, '', '---', '**Severity:** high', '', '# B', '', '---', '**Severity:** low'].join('\n')
      assert.deepEqual(read(md).findings.map((f) => [f.description.split('\n')[0], f.severity]), [['A', 'high'], ['B', 'low']])
    })
  }
})
