import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SOURCE_LABELS, analyzeReport, detectFormat, isAppFinding, isSecurityFinding, loadFindings, parseGenericMarkdownToReports, readReport, writeMarkdown } from '../index.js'

const summary = `| # | ID | Product | Priority | Vulnerability |
|---:|---|---|---|---|
| 1 | AAA-02 | Product A | P0 | Title A. |
| 8 | BBB-05 | Product B | P1 | Title B. |`

function block(number, id, product, repo, extra = '') {
  return `## ${number}. ${id}

### Title

[${product}] Long title ${id}.

### Description

Description ${id}.

### Root Cause

Something.

Code references:

https://github.com/${repo}/blob/abcdef012345/c/d/e.js#L100-L110
${extra}
### Attack Scenario

Text

### Steps to Reproduce in the test environment

1. Step 1
2. Step 2 text
   continuation of step 2.
3. Step 3

### Impact

Text

### Patch

Text`
}

const first = block(1, 'AAA-02', 'Product A', 'a/a')
const second = block(2, 'BBB-05', 'Product B', 'a/b', 'https://github.com/a/b/blob/abcdef012345/f/g/h.js#L10-L20\n')
const document = `${summary}\n\n${first}\n\n${second}`

// The first finding of each product.
const findingsOf = (text) => parseGenericMarkdownToReports(text).map(({ data }) => data.findings[0])
const firstSection = (text) => text.slice(text.indexOf('## 1.'), text.indexOf('## 2.')).trim()

// Refused for this reason, and not read in part.
function assertRefused(text, reason) {
  const message = `Markdown (generic): unsupported ${reason}`
  assert.throws(() => parseGenericMarkdownToReports(text), { message })
  assert.deepEqual(readReport(text), { data: null, format: 'markdown-generic', reason: message })
}

test('splits the generic Markdown example by product and matches IDs, not ordinal numbers', async () => {
  const [a, b] = parseGenericMarkdownToReports(document)
  assert.deepEqual(a, {
    displayName: 'Product A',
    data: {
      type: 'security', source: 'markdown-generic', product: 'Product A', repo: { github: 'a/a', directory: 'c/d' },
      findings: [{
        sourceId: 'AAA-02', product: 'Product A', priority: 'P0', severity: 'critical', security: true,
        file: 'c/d/e.js', line: '100-110', location: 'https://github.com/a/a/blob/abcdef012345/c/d/e.js#L100-L110',
        evidence: [{ file: 'c/d/e.js', line: '100-110', url: 'https://github.com/a/a/blob/abcdef012345/c/d/e.js#L100-L110' }],
        repo: { github: 'a/a' },
        auditedCommit: 'abcdef012345', // and no `commitHash`: a code reference commit is not where the bug was introduced
        // Code references are carried as evidence, not narrative.
        description: '[Product A] Long title AAA-02.\n\nDescription AAA-02.\n\n**Root Cause:**\nSomething.\n\n**Attack Scenario:**\nText\n\n**Impact:**\nText',
        reproduction: '1. Step 1\n2. Step 2 text\n   continuation of step 2.\n3. Step 3',
        recommendation: 'Text',
        _idBasis: { source: 'markdown-generic', row: '| 1 | AAA-02 | Product A | P0 | Title A. |', section: first },
      }],
    },
  })
  assert.equal(b.displayName, 'Product B')
  assert.deepEqual(b.data.repo, { github: 'a/b', directory: '' })
  const [finding] = b.data.findings
  assert.equal(finding.sourceId, 'BBB-05')
  assert.equal(finding.severity, 'high')
  assert.equal(finding.auditedCommit, 'abcdef012345')
  assert.deepEqual(finding.repo, { github: 'a/b' })
  assert.deepEqual(finding.evidence, [
    { file: 'c/d/e.js', line: '100-110', url: 'https://github.com/a/b/blob/abcdef012345/c/d/e.js#L100-L110' },
    { file: 'f/g/h.js', line: '10-20', url: 'https://github.com/a/b/blob/abcdef012345/f/g/h.js#L10-L20' },
  ])
  assert.doesNotMatch(finding.description, /code references|https:\/\//iu)
  assert.equal(detectFormat(document, 'anything.md'), 'markdown-generic')
  assert.equal(SOURCE_LABELS['markdown-generic'], 'Markdown (generic)')
  assert.equal(isAppFinding(finding, b.data.source), true)
  assert.deepEqual(analyzeReport(document), { count: 2, source: 'markdown-generic', recognized: true })
  const loaded = await loadFindings(document)
  assert.deepEqual(loaded.findings.map((f) => f.sourceId), ['AAA-02', 'BBB-05'])
  assert.equal(loaded.data.repo, undefined, 'a multi-product document has no single report-level repo')
})

test('reads an escaped pipe in the summary as its cell\'s', () => {
  const [report] = parseGenericMarkdownToReports(document.replaceAll('Product A', 'Product A\\|B'))
  assert.equal(report.displayName, 'Product A|B')
})

test('evidence read at different commits, or at a branch, names no audited commit', () => {
  const [a, b] = findingsOf(document.replace('blob/abcdef012345/f/g/h.js', 'blob/0123456789ab/f/g/h.js'))
  assert.equal(a.auditedCommit, 'abcdef012345')
  assert.equal(b.auditedCommit, undefined)
  assert.deepEqual(b.evidence.map((row) => row.url.split('/')[6]), ['abcdef012345', '0123456789ab'], 'each evidence row keeps its own commit')
  const branch = findingsOf(document.replaceAll('blob/abcdef012345/', 'blob/main/'))
  assert.deepEqual(branch.map((f) => f.auditedCommit), [undefined, undefined])
})

test('the audited commit is compared and kept in lowercase, the evidence URLs as written', () => {
  const [a, b] = findingsOf(document.replace('a/a/blob/abcdef012345', 'a/a/blob/AbCdEf012345').replace('blob/abcdef012345/f/g/h.js', 'blob/ABCDEF012345/f/g/h.js'))
  assert.equal(a.auditedCommit, 'abcdef012345')
  assert.equal(b.auditedCommit, 'abcdef012345', 'one commit in two casings is still one commit')
  assert.ok(a.location.includes('/blob/AbCdEf012345/'))
  assert.ok(b.evidence[1].url.includes('/blob/ABCDEF012345/'))
})

test('an abbreviated hash agrees with the longer one it starts, which is kept', () => {
  const full = 'abcdef0123456789abcdef0123456789abcdef01'
  const audited = (text) => findingsOf(text)[1].auditedCommit
  assert.equal(audited(document.replace('blob/abcdef012345/f/g/h.js', `blob/${full}/f/g/h.js`)), full)
  assert.equal(audited(document.replace('a/b/blob/abcdef012345/c', `a/b/blob/${full.toUpperCase()}/c`)), full)
  assert.equal(audited(document.replace('blob/abcdef012345/f/g/h.js', 'blob/abcdef0123456/f/g/h.js')), 'abcdef0123456')
  assert.equal(audited(document.replace('blob/abcdef012345/f/g/h.js', 'blob/abcdef012346/f/g/h.js')), undefined)
  assert.equal(audited(document.replace('blob/abcdef012345/f/g/h.js', 'blob/abcdef/f/g/h.js')), undefined, 'too short to be a hash')
})

test('groups repeated product rows in summary order and accepts CRLF, BOM and a document title', () => {
  const extra = block(99, 'AAA-03', 'Product A', 'a/a')
  const text = document.replace('| 8 |', '| 7 | AAA-03 | Product A | P2 | Another. |\n| 8 |') + '\n\n' + extra
  const reports = parseGenericMarkdownToReports('\uFEFF# Security Audit Report\r\n\r\n' + text.replaceAll('\n', '\r\n'))
  assert.deepEqual(reports[0].data.findings.map((f) => f.sourceId), ['AAA-02', 'AAA-03'])
  assert.equal(reports[0].data.findings[1].severity, 'medium')
})

test('products sharing an ID prefix still import as separate reports', async () => {
  const text = document.replaceAll('BBB-05', 'AAA-05')
  const reports = parseGenericMarkdownToReports(text)
  assert.deepEqual(reports.map(({ displayName, data }) => [displayName, data.repo.github, data.findings.map((f) => f.sourceId)]), [
    ['Product A', 'a/a', ['AAA-02']],
    ['Product B', 'a/b', ['AAA-05']],
  ])
  assert.equal(reports[1].data.findings[0].evidence.length, 2)
  assert.equal((await loadFindings(text)).findings[0].id, (await loadFindings(document)).findings[0].id)
})

test('one repository can contain several products under one prefix, with separate directories', () => {
  const a = first.replaceAll('c/d/e.js', 'packages/a/src/e.js')
  const b = block(2, 'AAA-05', 'Product B', 'a/a').replaceAll('c/d/e.js', 'packages/b/src/e.js')
  const a2 = block(3, 'AAA-03', 'Product A', 'a/a').replaceAll('c/d/e.js', 'packages/a/test/e.js')
  const table = summary.replace('BBB-05', 'AAA-05') + '\n| 3 | AAA-03 | Product A | P2 | Title C. |'
  const reports = parseGenericMarkdownToReports(`${table}\n\n${a}\n\n${b}\n\n${a2}`)
  assert.deepEqual(reports.map(({ displayName, data }) => [displayName, data.repo]), [
    ['Product A', { github: 'a/a', directory: 'packages/a' }],
    ['Product B', { github: 'a/a', directory: 'packages/b/src' }],
  ])
  assert.deepEqual(reports.map(({ data }) => data.findings.map((f) => f.file)), [['packages/a/src/e.js', 'packages/a/test/e.js'], ['packages/b/src/e.js']])
  for (const finding of reports.flatMap(({ data }) => data.findings)) {
    assert.deepEqual(finding.repo, { github: 'a/a' })
    for (const evidence of finding.evidence) assert.ok(evidence.url.includes(`/${evidence.file}#`))
  }
})

test('common directories respect path segments, file parents and repository-root references', () => {
  for (const [path, reference, directory] of [
    ['packages/a/e.js', 'blob/abcdef012345/packages/a-extra/f.js', 'packages'],
    ['src/e.js', 'blob/abcdef012345/lib/f.js', ''],
    ['e.js', 'blob/abcdef012345/src/f.js', ''],
    ['packages/a/e.js', 'blob/abcdef012345/packages/a/sub/f.js', 'packages/a'],
    ['c/d/e.js', '', ''],
    ['c/d/e.js', 'tree/main/c', 'c'],
  ]) {
    const [report] = parseGenericMarkdownToReports(document.replace('c/d/e.js', path).replace('Code references:', `Code references:\n\nhttps://github.com/a/a/${reference}`))
    assert.equal(report.data.repo.directory, directory, `${path} and ${reference}`)
  }
})

test('common directories decode URL components once before comparing references', () => {
  for (const [path, directory] of [
    ['packages/foo%20bar/src', 'packages/foo bar/src'],
    ['packages/caf%C3%A9/src', 'packages/café/src'],
    ['packages/literal%2520/src', 'packages/literal%20/src'],
  ]) {
    const url = `https://github.com/a/a/blob/abcdef012345/${path}/a.js#L100-L110`
    const text = document.replace('https://github.com/a/a/blob/abcdef012345/c/d/e.js#L100-L110', url)
      .replace('Code references:', `Code references:\n\nhttps://github.com/a/a/tree/main/${path.replace('packages', '%70ackages')}`)
    const [report] = parseGenericMarkdownToReports(text)
    assert.equal(report.data.repo.directory, directory)
    assert.equal(report.data.findings[0].location, url)
    assert.equal(report.data.findings[0].evidence[0].url, url)
    assert.equal(report.data.findings[0]._idBasis.section, firstSection(text))
  }
})

test('names a file by its path decoded, but for a name that is none then', () => {
  for (const [path, file] of [
    ['app/%28main%29/%5Bid%5D.ts', 'app/(main)/[id].ts'],
    ['%5Bid%5D/bad%', '[id]/bad%'],
    ['%5Bid%5D/a%2Fb.js', '[id]/a%2Fb.js'],
  ]) assert.equal(findingsOf(document.replace('c/d/e.js', path))[0].file, file)
})

test('rejects malformed or ambiguous encoded directories', () => {
  for (const path of ['bad%', '%FF']) {
    assertRefused(document.replace('c/d/e.js', `packages/${path}/e.js`), 'repository directory encoding')
  }
  for (const path of ['foo%2Fbar', 'foo%5Cbar', 'foo%00bar', 'foo%23bar', 'foo%3Fbar', '%20foo']) {
    assertRefused(document.replace('c/d/e.js', `packages/${path}/e.js`), 'repository directory')
  }
})

test('rejects empty code-reference path components while accepting repository-root links', () => {
  for (const kind of ['blob', 'tree']) {
    for (const path of ['/etc/passwd', 'src//a.js', 'src/']) {
      assertRefused(document.replace('blob/abcdef012345/c/d/e.js', `${kind}/abcdef012345/${path}`), 'repository path; empty components')
    }
  }
  for (const suffix of ['', '/tree/main']) {
    const text = document.replace('https://github.com/a/a/blob/abcdef012345/c/d/e.js#L100-L110', `https://github.com/a/a${suffix}`)
    assert.deepEqual(parseGenericMarkdownToReports(text)[0].data.repo, { github: 'a/a', directory: '' })
  }
})

test('rejects Windows drive and stream syntax in repository directories', () => {
  for (const directory of ['C%3A/Windows/System32', 'C:/Windows/System32', 'C%3Arelative', 'src/name%3Astream']) {
    for (const path of [`blob/abcdef012345/${directory}/file.js`, `tree/abcdef012345/${directory}`]) {
      assertRefused(document.replace('blob/abcdef012345/c/d/e.js', path), 'repository directory')
    }
  }
})

test('generic findings survive a Markdown export with IDs, repositories and narratives', async () => {
  const loaded = await loadFindings(document)
  const findings = loaded.findings.map((f) => ({ ...f, source: loaded.data.source }))
  const markdown = writeMarkdown({ title: 'Audit', groups: findings.map((f) => [f]) })
  const result = await loadFindings(markdown)
  for (const f of findings) {
    for (const { url } of f.evidence) assert.equal(markdown.split(url).length - 1, url === f.location ? 2 : 1, `${url} is written only as Location and Evidence`)
  }
  assert.doesNotMatch(markdown, /code references/iu)
  assert.match(markdown, /\*\*Commit audited:\*\* `abcdef012345`/u)
  assert.doesNotMatch(markdown, /introduced in/iu)
  assert.deepEqual(result.findings.map((f) => f.id), findings.map((f) => f.id))
  assert.deepEqual(result.findings.map((f) => f.repo), findings.map((f) => f.repo))
  assert.equal(result.findings[0].reproduction, findings[0].reproduction)
  assert.equal(result.findings[0].recommendation, 'Text')
})

test('generic-looking preamble tables do not shadow a Claude finding', () => {
  for (const preamble of [
    `${summary}\n\n## Details\n\nDescription.`,
    // Without a section too.
    summary,
    summary.replace('|---:|---|---|---|---|', '| invalid separator |'),
  ]) {
    const text = `# Claude finding\n\n${preamble}\n\n---\n**Severity:** high\n**Repository:** a/a`
    assert.equal(parseGenericMarkdownToReports(text), null)
    const result = readReport(text)
    assert.equal(result.format, 'claude-security')
    assert.deepEqual(result.data.findings.map((f) => f.severity), ['high'])
  }
})

for (const label of ['Code references:', '### Code references', '#### Code references:', '##### CODE REFERENCES:', '**Code references:**', '### Code References: ###']) {
  test(`reads all repository evidence beneath ${label}`, () => {
    const [a, b] = findingsOf(document.replaceAll('Code references:', label))
    assert.equal(a.file, 'c/d/e.js')
    assert.equal(b.evidence.length, 2)
    assert.deepEqual([a.repo.github, b.repo.github], ['a/a', 'a/b'])
  })
}

test('Vulnerability is required and explicitly marks findings as security at every severity', () => {
  assert.equal(parseGenericMarkdownToReports(document.replace('| Vulnerability |', '| Finding |')), null)
  const findings = findingsOf(document.replaceAll('| P0 |', '| P4 |').replaceAll('| P1 |', '| P4 |').replace('| Title A. |', '| |'))
  for (const finding of findings) {
    assert.equal(finding.severity, 'informational')
    assert.equal(finding.security, true, 'the header alone declares security, even with an empty summary cell')
    assert.equal(isSecurityFinding(finding, 'markdown-generic'), true)
  }
})

for (const [label, text, reason] of [
  ['a finding of two repositories', document.replace('https://github.com/a/b/blob/abcdef012345/f/g/h.js', 'https://github.com/a/other/blob/abcdef012345/f/g/h.js'),
    'repository set for finding BBB-05; expected exactly one repository'],
  ['findings of no repository', document.replaceAll(/https:\/\/[^\n]+/gu, ''),
    'repository set for finding AAA-02; expected exactly one repository'],
  ['a finding of no repository whose product has other references', document.replaceAll('Product B', 'Product A').replaceAll('BBB-05', 'AAA-03').replaceAll(/https:\/\/github\.com\/a\/b[^\n]+/gu, ''),
    'repository set for finding AAA-03; expected exactly one repository'],
  ['a product of two repositories', document.replaceAll('Product B', 'Product A').replaceAll('BBB-05', 'AAA-05'),
    'repository set for product Product A; expected exactly one repository'],
  ['a product of two repositories and two prefixes', document.replaceAll('Product B', 'Product A'),
    'repository set for product Product A; expected exactly one repository'],
  ['a repository of two prefixes', document.replaceAll('a/b/blob', 'a/a/blob'),
    'repository ID prefixes for a/a; expected AAA-, got BBB- (BBB-05)'],
  ['a repository of two prefixes within a product', document.replaceAll('Product B', 'Product A').replaceAll('a/b/blob', 'a/a/blob'),
    'repository ID prefixes for a/a; expected AAA-, got BBB- (BBB-05)'],
  ['an external repository link', document.replace('https://github.com/a/a/', 'https://example.com/a/a/'), 'repository URL'],
  ['a summary alone', summary, 'missing finding sections'],
  ['a missing body', `${summary}\n\n${first}`, 'missing finding sections'],
  ['a missing body under a document title', `# Security audit\n\n${summary}\n\n${first}`, 'missing finding sections'],
  ['an unlisted body', `${document}\n\n${block(3, 'CCC-01', 'C', 'c/c')}`, 'finding section 3. CCC-01'],
  ['a duplicate body', `${document}\n\n${first}`, 'finding section 1. AAA-02'],
  ['a duplicate summary ID', document.replace('| 8 |', '| 2 | AAA-02 | Product A | P0 | Duplicate. |\n| 8 |'), 'summary values for AAA-02'],
  ['a summary ID of two products', document.replaceAll('BBB-05', 'AAA-02'), 'summary values for AAA-02'],
  ['an invalid priority', document.replace('| P0 |', '| P7 |'), 'summary values for AAA-02'],
  ['an invalid separator', document.replace('|---:|---|---|---|---|', '| invalid |'), 'summary separator'],
  ['an invalid row', document.replace('| Title A. |', '| Title | A |'), 'summary row'],
  ['a summary hidden in a comment', document.replace(summary, `<!--\n${summary}\n-->`), 'summary preamble'],
  ['a missing title', document.replace('### Title', '### Other'), 'missing required headers for AAA-02'],
  ['a duplicate field', document.replace('### Description', '### Title'), 'duplicate section Title'],
  ['text before the field headers', document.replace('### Title', 'Unexpected preamble\n\n### Title'), 'text before field headers for AAA-02'],
]) {
  test(`rejects ${label} without returning partial reports`, async () => {
    assertRefused(text, reason)
    assert.equal(detectFormat(text), 'markdown-generic')
    assert.equal(await loadFindings(text), null)
  })
}

test('keeps inline code and arrows inside Attack Scenario through an export', async () => {
  const scenario = 'Foo `code` --> something happens --> something else happens'
  const { data, findings } = await loadFindings(document.replace('### Attack Scenario\n\nText', `### Attack Scenario\n\n${scenario}`))
  assert.ok(findings[0].description.includes(`**Attack Scenario:**\n${scenario}\n\n**Impact:**`))
  const exported = await loadFindings(writeMarkdown({ title: 'Audit', groups: findings.map((f) => [{ ...f, source: data.source }]) }))
  assert.deepEqual(exported.findings.map((f) => f.id), findings.map((f) => f.id))
  assert.ok(exported.findings[0].description.includes(scenario))
})

const opaqueExamples = [
  '[x`]: /relative\nhttps://github.com/other/repo\nmatching ` closer',
  'Unmatched ` opener\n01. https://github.com/other/repo\n01. matching ` closer',
  '<!foo\nhttps://github.com/other/repo\n>',
  'Unmatched ` opener\n> https://github.com/other/repo\n> matching ` closer',
  '- item\n\n    https://github.com/other/repo',
  '-\titem\n\n\thttps://github.com/other/repo',
  '| ` opener | https://github.com/other/repo | ` closer |\n|---|---|---|',
  '> Quoted prose --> followed by `curl https://api.example.com`.\n\n    https://github.com/other/repo\n    print("<code>")\n\nBackslash: \\ and entity: &amp;',
  // Code spans, of several backticks and over two lines.
  'Run ``https://api.example.com`` --> continue.',
  'Run ``literal `backticks` and https://api.example.com`` --> continue.',
  'Run `curl\nhttps://api.example.com` --> continue.',
  'Run ``curl\nhttps://github.com/other/repo`` --> continue.',
  // Fenced code, a summary table in it.
  ...['```', '~~~'].map((fence) => `${fence}perl\n${summary}\nFoo \`code\` --> bar\nhttps://github.com/other/repo\ncurl https://api.example.com\n${fence}`),
]

test('body text is opaque and only Code references determines repository evidence', () => {
  // In the section the code references close, and in one with none.
  for (const [rootCause, scenario] of opaqueExamples.flatMap((prose) => [[prose, 'Text'], ['Something.', prose]])) {
    const text = document.replace('Something.', rootCause).replace('### Attack Scenario\n\nText', `### Attack Scenario\n\n${scenario}`)
    const [finding, other] = findingsOf(text)
    assert.equal(finding.description, `[Product A] Long title AAA-02.\n\nDescription AAA-02.\n\n**Root Cause:**\n${rootCause}\n\n**Attack Scenario:**\n${scenario}\n\n**Impact:**\nText`)
    assert.equal(finding.reproduction, '1. Step 1\n2. Step 2 text\n   continuation of step 2.\n3. Step 3')
    assert.equal(finding.recommendation, 'Text')
    assert.deepEqual(finding.repo, { github: 'a/a' })
    assert.equal(finding.evidence.length, 1)
    assert.equal(finding._idBasis.section, firstSection(text))
    assert.deepEqual(other.repo, { github: 'a/b' })
  }
  const [finding] = findingsOf(document.replace('| Title A. |', '| https://github.com/other/repo |'))
  assert.equal(finding.repo.github, 'a/a', 'summary text also cannot supply repository evidence')
})

test('Code references rejects Markdown and other non-URL text without guessing', () => {
  for (const text of [...opaqueExamples, '`https://github.com/other/repo`', '[code](https://github.com/other/repo)', '```\nhttps://github.com/other/repo\n```', 'Explanation.']) {
    assertRefused(document.replace('Code references:\n', `Code references:\n${text}\n`), 'link syntax; use bare URLs on separate lines')
  }
})

// The label of each field, and the line that heads it.
const requiredHeaders = [
  ...['Title', 'Description', 'Root Cause', 'Attack Scenario', 'Steps to Reproduce in the test environment', 'Impact', 'Patch'].map((label) => [label, `### ${label}`]),
  ['Code references', 'Code references:'],
]
for (const [label, line] of requiredHeaders) {
  test(`requires exactly one ${label} header in every finding`, () => {
    assertRefused(document.replace(`\n${line}\n`, '\n\n'), 'missing required headers for AAA-02')
    assertRefused(document.replace(`\n${line}\n`, `\n${line}\n\n${line}\n`), `duplicate section ${label}`)
  })
}

test('accepts plain, bold and heading forms of required headers and reproduction suffixes', () => {
  for (const style of [(label) => `${label}:`, (label) => `**${label}:**`, (label) => `###### ${label.toUpperCase()}: ######`]) {
    let input = document
    for (const [label, line] of requiredHeaders) input = input.replaceAll(`\n${line}\n`, `\n${style(label)}\n`)
    const [finding] = findingsOf(input)
    assert.equal(finding.recommendation, 'Text')
    assert.match(finding.reproduction, /^1\. Step 1/u)
    assert.equal(finding.repo.github, 'a/a')
  }
})

test('rejects header-looking body content that duplicates or invents report structure', () => {
  for (const [text, reason] of [
    ['## 99. FAKE-01', 'missing required headers for AAA-02'],
    ['### Patch', 'duplicate section Patch'],
    ['Code references:', 'duplicate section Code references'],
  ]) {
    for (const [open, close] of [['```md', '```'], ['<!--', '-->']]) {
      assertRefused(document.replace('Something.', `${open}\n${text}\n${close}`), reason)
    }
  }
})

test('leaves other formats alone', () => {
  for (const text of ['ordinary prose', '# Claude finding\n\n## Details\n\nText']) {
    assert.equal(parseGenericMarkdownToReports(text), null)
  }
})
