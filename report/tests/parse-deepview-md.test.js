// `report/src/parse-deepview-md.js` — the reader for the document
// write-md.js writes. Pinned here: the guard (the marker line, and
// nothing without it); each fact and section back into the field it
// was written from; the producer and the run settled at the report
// level or per finding; a group of cases; and — the point of the
// format — that a report of every kind the library reads survives
// export and re-import: the second export is the first, byte for
// byte, and the findings keep their ids and their facts.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { analyzeReport, backfillFindingIds, findingTitle, inheritReportMeta, loadFindings, parseCodexCsvToScans, readReport, writeMarkdown } from '../index.js'
import { parseDeepsecFindings } from '../src/parse-deepsec.js'
import { parseDeepviewMarkdown } from '../src/parse-deepview-md.js'
import { parseMarkdownFindings } from '../src/parse-md.js'
import { parsePioliumFindings } from '../src/parse-piolium.js'
import { DOCUMENT_MARKER } from '../src/write-md.js'
import { CLAUDE_SECURITY, CODEX, DEEPSEC, PIOLIUM, doc, finding } from './helpers.js'

// The repository a document is about, as the viewer's adapter settles
// it (triage's ui/view/markdown-export.js documentRepo): the report's own
// declaration, else the one repository every finding agrees on.
function documentRepo(data) {
  if (data.repo?.github) return data.repo.github
  const repos = new Set(flat(data).map((f) => f.repo?.github ?? null))
  return repos.size === 1 && !repos.has(null) ? [...repos][0] : null
}

// A document out of the writer for a report, the way the viewer's
// adapter assembles one: the report's source, the repository, the
// findings as one-case groups unless the report groups them.
const exportOf = (data, name = 'r.json', extra = {}, hooks) => writeMarkdown(doc(data.groups ?? data.findings.map((f) => [f]), {
  reports: [{ name, source: data.source ?? null }], repo: documentRepo(data), ...extra,
}), hooks)
const flat = (data) => data.findings ?? data.groups.flat()
const without = (obj, ...keys) => Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k)))

// The viewer's read path in miniature: every finding gets an id and the
// report's run meta before anything shows or writes it.
async function ingest(data) {
  await backfillFindingIds(flat(data))
  for (const f of flat(data)) inheritReportMeta(f, data)
  return data
}

// Export, read back, and export again: the document a re-imported report
// writes is the one it was read from, byte for byte.
async function roundTrip(data, name, extra, hooks) {
  await ingest(data)
  const first = exportOf(data, name, extra, hooks)
  assert.equal(readReport(first).format, 'deepview-md')
  const back = await ingest(parseDeepviewMarkdown(first))
  assert.equal(exportOf(back, name, extra, hooks), first)
  return back
}

// The finding of a one-finding document, read back; and one that has to
// come back just as it went.
const one = (extra, header, hooks) => parseDeepviewMarkdown(exportOf({ findings: [finding(extra)] }, 'r.json', header, hooks)).findings[0]
const assertKept = (extra, header, hooks) => assert.deepEqual(one(extra, header, hooks), finding(extra))

describe('parseDeepviewMarkdown — the guard', () => {
  it('reads what the writer writes, and nothing without the marker line', () => {
    const md = exportOf({ findings: [finding()] })
    assert.ok(md.startsWith(`${DOCUMENT_MARKER}\n`))
    assert.equal(readReport(md).format, 'deepview-md')
    assert.equal(parseDeepviewMarkdown(md.replace(`${DOCUMENT_MARKER}\n\n`, '')), null, 'the same document unmarked')
    assert.equal(parseDeepviewMarkdown('# Title\n\n- **Severity:** High\n'), null)
    assert.equal(parseDeepviewMarkdown(''), null)
  })

  it('reads the phrase and not what follows it', () => {
    const md = exportOf({ findings: [finding()] }).replace(DOCUMENT_MARKER, '<!-- DeepView findings export, revised -->')
    assert.equal(parseDeepviewMarkdown(md)?.findings.length, 1)
  })

  // An export is a selection, and a selection can be empty — the
  // filters left nothing on screen, the trash bucket is clear. The
  // document still says whose findings it would have held, and comes
  // back as that report with no findings in it, the way a
  // `{ "findings": [] }` dump does — not as a file the viewer refuses
  // at the drop zone.
  it('is still the report its header names when it holds no finding', () => {
    const empty = writeMarkdown({ reports: [{ name: 'a.md', source: 'claude-security' }], counts: { included: 0, total: 4 } })
    assert.ok(empty.includes('- **Included:** 0 of 4 findings (4 filtered out)'))
    assert.deepEqual(parseDeepviewMarkdown(empty), { type: 'security', source: 'claude-security', findings: [] })
    assert.equal(readReport(empty).format, 'deepview-md')
    assert.deepEqual(analyzeReport(empty), { count: 0, source: 'claude-security', recognized: true })
    // Nothing in the header to name a producer: an empty report, and
    // nothing said about it.
    assert.deepEqual(parseDeepviewMarkdown(writeMarkdown()), { findings: [] })
    assert.deepEqual(analyzeReport(writeMarkdown()), { count: 0, source: undefined, recognized: true })
    // The marker is still the whole guard.
    assert.equal(parseDeepviewMarkdown(writeMarkdown().replace(`${DOCUMENT_MARKER}\n\n`, '')), null)
  })

  it('normalises line endings', () => {
    const md = exportOf({ findings: [finding({ description: 'A\n\nB' })] }).replaceAll('\n', '\r\n')
    assert.equal(parseDeepviewMarkdown(md).findings[0].description, 'A\n\nB')
  })
})

describe('parseDeepviewMarkdown — the header, at the report level', () => {
  it('names the product a report came from as its source, and not on the finding', () => {
    const back = parseDeepviewMarkdown(exportOf({ source: 'claude-security', findings: [finding()] }, 'a.md'))
    assert.deepEqual(back, { type: 'security', source: 'claude-security', findings: [finding()] })
  })

  it('reads a run every finding shares back into the header', () => {
    const data = { type: 'security', model: 'anthropic/claude-opus-5', effort: 'max', exportsMode: 'list', findings: [finding(), finding({ id: 'f2' })] }
    for (const f of data.findings) inheritReportMeta(f, data)
    // The findings inherit it at ingest, as a dump's do.
    assert.deepEqual(parseDeepviewMarkdown(exportOf(data)), { type: 'security', model: 'opus 5', effort: 'max', exportsMode: 'list', findings: [finding(), finding({ id: 'f2' })] })
  })

  it('tells a mode from a model when a run names only one of them', () => {
    const run = (extra) => parseDeepviewMarkdown(exportOf({ findings: [finding(extra)] }))
    assert.deepEqual(run({ type: 'correctness' }), { type: 'correctness', findings: [finding()] })
    assert.deepEqual(run({ model: 'anthropic/claude-opus-5', effort: 'max' }), { model: 'opus 5', effort: 'max', findings: [finding()] })
    assert.deepEqual(run({ model: 'anthropic/claude-opus-5', effort: 'manual' }), { model: 'opus 5', effort: 'manual', findings: [finding()] })
  })

  it('reads the repository, a slug or a URL', () => {
    const repoOf = (repo) => parseDeepviewMarkdown(exportOf({ findings: [finding()] }, 'r.json', { repo })).repo
    assert.deepEqual(repoOf('acme/app'), { github: 'acme/app' })
    assert.deepEqual(repoOf('https://gitlab.example/acme/app'), { github: 'https://gitlab.example/acme/app' })
    assert.equal(repoOf(null), undefined)
  })

  // A document that mixes a product with the analyzer's runs.
  const mixed = (...findings) => writeMarkdown({
    reports: [{ name: 'a.md', source: 'claude-security' }, { name: 'b.json', source: null }],
    groups: findings.map((f) => [f]),
  }, { report: (f) => (f.id === 'c1' ? 'a.md' : 'b.json') })

  it('settles the analyzers per finding when the document mixes a product with the analyzer\'s runs', () => {
    const back = parseDeepviewMarkdown(mixed(finding({ id: 'c1' }), finding({ id: 'j1', type: 'security', model: 'opus-5' }), finding({ id: 'j2', type: 'correctness' })))
    // No one product, and no one mode either.
    assert.deepEqual(back, { findings: [
      finding({ id: 'c1', source: 'claude-security' }),
      finding({ id: 'j1', type: 'security', model: 'opus 5' }),
      finding({ id: 'j2', type: 'correctness' }),
    ] })
  })

  it('keeps a product\'s findings theirs through a second export of a mixed document', () => {
    // The re-imported report has no source of its own; each product
    // finding carries one, and the writer takes it (write-md.js
    // sourceReader), so the next reader finds it again.
    const back = parseDeepviewMarkdown(mixed(finding({ id: 'c1' }), finding({ id: 'j1', type: 'security' })))
    const second = exportOf(back, 'again.md')
    const again = parseDeepviewMarkdown(second)
    assert.deepEqual(again, { type: 'security', findings: [finding({ id: 'c1', source: 'claude-security' }), finding({ id: 'j1', type: 'security' })] })
    assert.equal(exportOf(again, 'again.md'), second, 'and it is stable from there')
  })

  it('names the one product a filtered document\'s findings came from, out of several loaded', () => {
    const md = writeMarkdown({
      reports: [{ name: 'a.md', source: 'claude-security' }, { name: 'b.md', source: 'deepsec' }],
      groups: [[finding({ id: 'd1' })], [finding({ id: 'd2' })]],
    }, { report: () => 'b.md' })
    assert.deepEqual(parseDeepviewMarkdown(md), { type: 'security', source: 'deepsec', findings: [finding({ id: 'd1' }), finding({ id: 'd2' })] })
  })

  it('keeps one product at the report level even when each finding was told its analyzer', () => {
    const md = writeMarkdown({
      reports: [{ name: 'a.md', source: 'deepsec' }, { name: 'b.md', source: 'deepsec' }],
      groups: [[finding({ id: 'd1' })], [finding({ id: 'd2' })]],
    }, { report: (f) => (f.id === 'd1' ? 'a.md' : 'b.md') })
    assert.deepEqual(parseDeepviewMarkdown(md), { type: 'security', source: 'deepsec', findings: [finding({ id: 'd1' }), finding({ id: 'd2' })] })
  })

  it('lifts a mode every finding ran in to the report level', () => {
    // The pass's own row names its run apart from the rest, so each
    // finding carries its run; the report still says which mode.
    const run = { type: 'security', model: 'opus 5' }
    const findings = [finding(run), finding({ ...run, id: 'f2', revalidate: 'revalidation' })]
    assert.deepEqual(parseDeepviewMarkdown(exportOf({ findings })), { type: 'security', findings })
  })
})

describe('parseDeepviewMarkdown — the facts', () => {
  it('reads the location, its link and the export it sits in', () => {
    assertKept({ location: 'https://x.test/a.js#L7', exportName: 'Foo', methodName: 'bar' })
    assertKept({ exportName: 'getUser' })
    assertKept({ line: '?' })
    assertKept({ line: '10-20' })
    const linked = one({}, {}, { location: () => 'https://x.test/a.js#L7' })
    assert.equal(linked.location, 'https://x.test/a.js#L7', 'a link the caller made is the finding\'s location now')
  })

  it('reads the severity, its correction under either lens, and the analyzer\'s flag', () => {
    for (const severityMode of ['corrected', 'original']) {
      assertKept({ severity: 'medium', correctedSeverity: 'high', correctedSeverityReason: 'Reachable.', critical: true }, { view: { severityMode } })
    }
    const varies = one({ correctedSeverity: 'critical', _correctedByReport: { a: { severity: 'critical' }, b: { severity: 'high' } } })
    assert.deepEqual(varies, finding({ correctedSeverity: 'critical' }))
    assertKept({ severity: 'weird' }) // a tier the ladder doesn't know
    assertKept({ severity: 'high_bug' })
  })

  it('reads the confidence and the revalidation stamp', () => {
    assertKept({ confidence: 8, revalidate: 'refuted' })
    assertKept({ confidence: 0 })
    assertKept({ revalidate: 'revalidation' }) // the pass's own row
    // Whose pass it was comes back off the product's own name.
    assertKept({ revalidate: 'refuted', revalidateSource: 'deepsec' })
    assertKept({ revalidate: 'refuted', revalidateSource: 'acme' })
    // A DOCUMENT is where a spelling can drift, because a person can
    // edit one — so this reader folds, and is the only one that does
    // (finding.js revalidateKindOf).
    assert.equal(parseDeepviewMarkdown(exportOf({ findings: [finding()] })
      .replace('- **Severity:** High', '- **Severity:** High\n- **Revalidation:** Refuted ')).findings[0].revalidate, 'refuted')
  })

  it('reads the provenance a report attached, under the names it used', () => {
    const f = {
      repo: { github: 'left-pad/left-pad' }, commitHash: 'abc1234deadbeef', discoveredIn: 'src/routes.js',
      package: { npm: { name: 'acme-db', version: '2.1.0' } }, category: 'Insufficient Verification of Data Authenticity',
      status: 'Open', branch: 'main', dateCreated: '2026-08-30', detectedAt: '2026-01-15', committedAt: '2025-12-01',
      pocStatus: 'executed (blocked by the WAF)', parent: 'C1', slug: 'rule-slug', priority: 7,
      reportPath: 'piolium/findings/C1/report.md', auditedCommit: 'deadbeef',
    }
    const back = one({ ...f, pocStatus: 'executed (blocked by\nthe WAF)' }, { repo: 'acme/app' },
      { commit: (x) => `https://github.com/${x.repo.github}/commit/${x.commitHash}` })
    assert.deepEqual(back, finding(f))
    // Unlinked, the whole hash is on the line.
    assertKept({ commitHash: 'abc1234deadbeef', package: { npm: { name: 'acme-db' } } })
  })

  it('leaves the reader\'s annotations and the case\'s report to the viewer', () => {
    assertKept({}, {}, {
      annotation: () => ({ triage: 'inprogress', color: 'red', flagged: true, fix: 'https://github.com/o/r/pull/42', comment: 'Confirmed.' }),
      report: () => 'r.json',
    })
  })

  it('reads a finding the writer could only head by its location, or by nothing, as unnamed', () => {
    assertKept({ description: '' })
    assert.equal(one({ file: undefined, line: undefined, description: undefined }).description, '')
  })
})

describe('parseDeepviewMarkdown — the narrative', () => {
  it('puts the heading back as the description\'s first line', () => {
    assertKept({ description: 'Shell injection\n\nThe pool forwards arguments.' })
    assertKept({ description: 'One line only.' })
    const titled = one({ title: 'A title', description: 'The body.' })
    assert.deepEqual(titled, finding({ description: 'A title\n\nThe body.' }), 'a title field leads the description now')
    assert.equal(findingTitle(titled), 'A title', 'the same name, by finding.js')
  })

  it('keeps a name too long for its heading whole, with or without a body under it', () => {
    const long = `A ${'very '.repeat(40)}long single-line description.`
    assertKept({ description: long })
    assertKept({ description: `${long}\n\nWith a body.` })
    assertKept({ description: `${long}\n\nWith a body.\n\n**Root Cause:** Boom.` })
  })

  it('takes no name for a cut one that isn\'t', () => {
    const description = 'Loading spinner hides the token.\n\nMore.'
    assert.equal(one({ title: 'Loading\u2026', description }).description, `Loading\u2026\n\n${description}`)
    assert.equal(one({ title: 'First half\nsecond half', description }).description, `First half second half\n\n${description}`)
  })

  it('keeps a description that opens on a fence, and a fence holding heading lines, whole', () => {
    assertKept({ description: '```md\n#### not a section\n\n## nor a tier\n```\n\nProse under it.' })
    assertKept({ description: 'Lead.\n\n```sh\n### 2. not a finding\n```' })
  })

  it('keeps a heading line the prose held, at any depth, and the findings after it', () => {
    // The writer escapes it (md-text.js prose); read back, it is the
    // text it was, and neither a tier, a finding, a case nor a section.
    // A backslash the prose opens a line on is doubled on the page, and
    // comes back single.
    for (const description of [
      'Title\n\n## Internal detail\n\nsecret text',
      'Title\n\n### Internal detail\n\nnot a second finding',
      'Title\n\n#### Case 1 of 2 — not a case\n\n##### Impact\n\nnot a field\n\n\\## kept as written',
      '# A heading as the first line\n\nbody',
      'Title\n\n\\# kept',
    ]) {
      const findings = [finding({ description }), finding({ id: 'f2', description: 'After.' })]
      assert.deepEqual(parseDeepviewMarkdown(exportOf({ findings })), { findings })
    }
    assertKept({ impact: '## not a section\n\nreally', evidence: [{ file: 'a.js', line: '1', text: '### nor here' }] })
    assertKept({ impact: '\\## kept', evidence: [{ file: 'a.js', line: '1', text: '\\### kept' }] })
    // Escaped, `## Fix` no longer ends the item, and the page leaves a fence open.
    const torn = 'T\n\n- item\n## Fix\n  ```sh\n## build\nmake\n  ```\n\nThe rest.'
    assert.deepEqual(one({ description: torn }), finding({ description: `${torn}\n\`\`\`` }))
    // A case's own title too.
    const groups = [[finding({ description: 'The name' }), finding({ id: 'f2', description: '## Another name' })]]
    assert.deepEqual(parseDeepviewMarkdown(exportOf({ groups })), { groups })
  })

  it('takes the fields the writer sectioned, in the writer\'s order, off the end', () => {
    assertKept({
      description: 'Lead.', impact: 'i', reproduction: 'r', recommendation: 'rec', confidenceReason: 'cr',
      revalidate: 'confirmed', revalidateVerdict: 'rv', revalidateRecommendation: 'rr',
    })
  })

  it('gives a report\'s own labelled paragraphs back to the description, in their place', () => {
    // Impact before a label the writer has no field for stays a paragraph — the field would move it.
    assertKept({ description: 'Lead.\n\n**Impact:** A.\n\n**Root Cause:** B.' })
    // Impact at the end is the field's place; it becomes the field.
    assert.deepEqual(one({ description: 'Lead.\n\n**Root Cause:** B.\n\n**Impact:** A.' }), finding({ description: 'Lead.\n\n**Root Cause:** B.', impact: 'A.' }))
    // A paragraph and a field of the same name: the field is the last one.
    assertKept({ description: 'Lead.\n\n**Impact:** From the prose.', impact: 'From the field.' })
    // A label with nothing under it, and prose after a labelled paragraph.
    assertKept({ description: 'Lead.\n\n**PoC:**\n\n**Note:** Trailing.\n\nMore.' })
    // A snippet under its label, which holds one of its own.
    assertKept({ description: 'Lead.\n\n**PoC:**\n```js\nload()\n\n// **Note:** run\n```\n\n**Note:** Trailing.' })
  })

  it('keeps a paragraph labelled as one of the document\'s own sections in the description, as it is written', () => {
    for (const label of ['Evidence', 'Comment', 'Severity correction', 'Case 1 of 2']) {
      const description = `Lead.\n\n**${label}:**\n- a\n- b\n\n**Root Cause:** B.\n\n**${label}:** Again.`
      assertKept({ description, evidence: [{ file: 'src/b.js', line: '3' }] })
      assert.ok(exportOf({ findings: [finding({ description })] }).includes(`\n**${label}:**\n- a\n`), label)
    }
  })

  it('reads the evidence rows, notes and all', () => {
    const f = one({ evidence: [
      { file: 'src/a.js', line: '10-20', url: 'https://x.test/a.js#L10-L20', text: 'Tainted here.' },
      { file: 'src/b.js', line: '?', observation: 'Reads the file.\nTwo lines.' },
      { file: 'src/c.js', line: 3, text: 'A snippet:\n\n```js\nrun()\n\ngo()\n```' },
      { url: 'https://x.test/d.js' },
      { text: 'A note with no reference' },
    ] })
    assert.deepEqual(f.evidence, [
      { file: 'src/a.js', line: '10-20', url: 'https://x.test/a.js#L10-L20', text: 'Tainted here.' },
      { file: 'src/b.js', line: '?', text: 'Reads the file.\nTwo lines.' },
      { file: 'src/c.js', line: '3', text: 'A snippet:\n\n```js\nrun()\n\ngo()\n```' },
      { url: 'https://x.test/d.js' },
      { text: 'A note with no reference' },
    ])
  })

  it('reads the correction\'s reason, and not the reader\'s comment', () => {
    assertKept({ severity: 'low', correctedSeverity: 'high', correctedSeverityReason: 'Unauthenticated.' }, {}, { annotation: () => ({ comment: 'Mine.' }) })
  })
})

describe('parseDeepviewMarkdown — a group of cases', () => {
  it('reads an entry of cases as one group, each case its own finding', () => {
    const groups = [
      [finding({ description: 'Prototype pollution\n\nFirst run.', impact: 'i1' }), finding({ id: 'f2', line: '9', description: 'Prototype pollution\n\nSecond run.', impact: 'i2' })],
      [finding({ id: 'f3', description: 'Alone.' })],
    ]
    const md = exportOf({ groups }, 'r.json', {}, { report: (f) => (f.id === 'f1' ? 'a.json' : 'b.json') })
    assert.deepEqual(parseDeepviewMarkdown(md), { groups })
  })

  it('names a case after its own title where it had one', () => {
    const groups = [[finding({ description: 'The name' }), finding({ id: 'f2', description: 'Another name' })]]
    assert.deepEqual(parseDeepviewMarkdown(exportOf({ groups })), { groups })
  })
})

// ── Every format the library reads, out and back ──────────────────────

const NATIVE = () => ({
  type: 'security', model: 'anthropic/claude-opus-5', effort: 'max', exportsMode: 'list',
  repo: { github: 'acme/app' },
  findings: [
    {
      id: 'f1', file: 'src/a.js', line: 7, severity: 'medium', correctedSeverity: 'high', correctedSeverityReason: 'Reachable unauthenticated.',
      confidence: 8, confidenceReason: 'Traced end to end.', title: 'Token comparison is not constant-time',
      description: 'The token is compared with `==`.\n\nA second paragraph.', impact: 'Timing oracle.', reproduction: 'Run it.',
      recommendation: 'Use `timingSafeEqual`.', revalidate: 'confirmed', revalidateVerdict: 'Still there.',
      evidence: [{ file: 'src/a.js', line: 7, observation: 'The compare.' }, { file: 'src/b.js', line: '?' }],
      exportName: 'check', methodName: 'compare', critical: true, priority: 7, commitHash: 'abc1234deadbeef', discoveredIn: 'src/routes.js',
    },
    {
      id: 'f2', file: 'node_modules/left-pad/index.js', line: 3, severity: 'low', description: 'Verbose error',
      repo: { github: 'left-pad/left-pad' }, package: { npm: { name: 'left-pad', version: '1.3.0' } },
    },
    { id: 'f3', file: 'src/c.js', line: 1, severity: 'high', description: 'The revalidation pass row', revalidate: 'revalidation' },
  ],
})

describe('parseDeepviewMarkdown — every format the library reads, out and back', () => {
  // The findings as they come back: the id is the fact, not what it was
  // derived from, and the repository they all share is the report's.
  const kept = (data) => data.findings.map((f) => without(f, '_idBasis', 'repo'))

  it('claude-security markdown', async () => {
    const data = parseMarkdownFindings(CLAUDE_SECURITY)
    const back = await roundTrip(data, 'a.md')
    const [first, second] = kept(data)
    assert.deepEqual(back, { type: 'security', source: 'claude-security', repo: { github: 'acme/app' }, findings: [
      // `impact` arrives as a description paragraph and leaves as a
      // field — the writer sections a `**Impact:**` paragraph exactly as
      // it sections the field, and narrativeSplit takes the last one back.
      { ...first, description: 'Unsafe deserialization in the config loader\n\nThe loader trusts input.', impact: 'Remote code execution.' },
      second,
    ] })
  })

  it('deepsec markdown', async () => {
    const data = parseDeepsecFindings(DEEPSEC)
    assert.deepEqual(await roundTrip(data, 'd.md'), { type: 'security', source: 'deepsec', findings: kept(data) })
  })

  it('piolium markdown', async () => {
    // The audit's own labels stay paragraphs, in their order.
    const data = parsePioliumFindings(PIOLIUM)
    assert.deepEqual(await roundTrip(data, 'p.md'), { type: 'security', source: 'piolium', repo: { github: 'acme/app' }, findings: kept(data) })
  })

  it('codex csv', async () => {
    const [{ displayName, data }] = parseCodexCsvToScans(CODEX)
    assert.deepEqual(await roundTrip(data, `${displayName}.codex`), { type: 'security', source: 'codex-security', repo: { github: 'alice/widget' }, findings: kept(data) })
  })

  it('the analyzer\'s own dump', async () => {
    const data = NATIVE()
    const back = await roundTrip(data, 'r.json')
    // A line number is a string, as every markdown import's is.
    const [f1, f2, f3] = data.findings.map((f) => ({ ...f, line: String(f.line), model: 'opus 5' }))
    assert.deepEqual(back, { type: 'security', repo: { github: 'acme/app' }, findings: [
      {
        ...without(f1, 'title'),
        description: 'Token comparison is not constant-time\n\nThe token is compared with `==`.\n\nA second paragraph.',
        evidence: [{ file: 'src/a.js', line: '7', text: 'The compare.' }, { file: 'src/b.js', line: '?' }],
      },
      f3, f2, // in the document's order, by severity
    ] })
  })

  it('a dump of groups, under the viewer\'s links', async () => {
    const data = { type: 'security', groups: [[finding({ description: 'Pollution\n\nFirst.' }), finding({ id: 'f2', line: '9', description: 'Pollution\n\nSecond.' })], [finding({ id: 'f3' })]] }
    const hooks = {
      location: (f) => `https://github.com/acme/app/blob/HEAD/${f.file}#L${f.line}`,
      report: (f) => (f.id === 'f2' ? 'b.json' : 'a.json'),
    }
    const back = await roundTrip(data, 'r.json', { reports: [{ name: 'a.json' }, { name: 'b.json' }] }, hooks)
    assert.deepEqual(back.groups.map((g) => g.map((f) => f.id)), [['f1', 'f2'], ['f3']])
    assert.equal(back.groups[0][1].location, 'https://github.com/acme/app/blob/HEAD/src/a.js#L9')
  })

  // The same document with the selection narrowed to nothing. The
  // header is all that is left of the report, and it is enough: the
  // producer its `Source` line names comes back as the source.
  it('an empty selection of any of them, off the header alone', () => {
    const empty = (data) => parseDeepviewMarkdown(exportOf({ ...data, findings: [] }))
    assert.deepEqual(empty(parseMarkdownFindings(CLAUDE_SECURITY)), { type: 'security', source: 'claude-security', findings: [] })
    assert.deepEqual(empty(parseDeepsecFindings(DEEPSEC)), { type: 'security', source: 'deepsec', findings: [] })
    assert.deepEqual(empty(parsePioliumFindings(PIOLIUM)), { type: 'security', source: 'piolium', findings: [] })
    assert.deepEqual(empty(parseCodexCsvToScans(CODEX)[0].data), { type: 'security', source: 'codex-security', findings: [] })
    // The repository these three named was their findings' own, and
    // went with them; the one a native dump DECLARES is the report's
    // and stays. Its run does not: with no finding to carry the meta
    // line, nothing on the page says which run it was.
    assert.deepEqual(empty(NATIVE()), { repo: { github: 'acme/app' }, findings: [] })
  })

  it('reads back through the library\'s door with its ids, and derives them for a document written without', async () => {
    const data = await ingest(parseMarkdownFindings(CLAUDE_SECURITY))
    const report = await loadFindings(exportOf(data, 'a.md'))
    assert.equal(report.format, 'deepview-md')
    assert.deepEqual(report.findings.map((f) => f.id), data.findings.map((f) => f.id))
    const unmarked = await loadFindings(exportOf(data, 'a.md').replaceAll(/^- \*\*ID:\*\* .*\n/gmu, ''))
    assert.ok(unmarked.findings.every((f) => typeof f.id === 'string' && f.id.length > 0), 'ids derived at load')
  })
})

// A path can hold brackets and parens — `app/(main)/[id]/page.ts` in a
// Next.js tree, and stranger things besides — and the writer puts it in
// a code span inside the link's label (write-md-finding.js
// locationText), where markdown reads its brackets as literal. The
// reader has to agree: read with brackets that must balance, a path
// carrying an unmatched one lost its url on the way back, silently.
describe('parseDeepviewMarkdown — a path with brackets in it', () => {
  for (const file of [
    'app/(main)/[id]/page.ts',
    'src/[...slug]/route.ts',
    'src/[[...all]]/route.ts',
    'src/[id.ts',
    'src/a]b.ts',
    'src/(legacy/x.ts',
    'a/b/c.ts',
  ]) {
    it(`round-trips \`${file}\``, () => assertKept({ file, location: 'https://e.com/x#L7' }))
  }

  it('round-trips such a path in an evidence row', () => {
    assertKept({ evidence: [{ file: 'app/(main)/[id]/page.ts', line: '12', url: 'https://e.com/p#L12', text: 'Here.' }] })
  })
})
