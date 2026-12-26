// `report/src/md-structure.js` — where fenced code is, and where a link
// is. Every structural splitter asks fenceRanges whether a `## ` or `| `
// line is the document's or a snippet's, so a fence read wrongly is a
// heading invented or one swallowed. Each expectation of it below is the
// reading of the CommonMark reference implementation (commonmark.js 0.31).

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { closesFence, fenceRanges, findMdLink, inFence } from '../src/md-structure.js'

// Which lines fall inside a fence, fence lines included.
function fencedLines(lines) {
  const text = lines.join('\n')
  const ranges = fenceRanges(text)
  let pos = 0
  return lines.map((line) => {
    const start = pos
    pos += line.length + 1
    return inFence(ranges, start)
  })
}

// What `run` returns, had within a second of CPU: the time this process
// spends, not the time on the clock. `node --run test` runs every
// package's suite at once, and on a busy runner a line of angle brackets
// below, ~100ms of CPU, took 1.1s to come back.
function inTime(what, run) {
  const started = process.cpuUsage()
  const result = run()
  const { user, system } = process.cpuUsage(started)
  const took = (user + system) / 1000
  assert.ok(took < 1000, `${what} took ${took.toFixed(0)}ms of CPU`)
  return result
}

describe('fenceRanges — a fence is its whole run', () => {
  it('holds a ``` example whole inside a ```` block', () => {
    const lines = ['## Real', '````markdown', '```js', '## In the example', '```', '````', '## Second']
    assert.deepEqual(fencedLines(lines), [false, true, true, true, true, true, false])
  })

  it('holds a ~~~ example whole inside a ~~~~ block', () => {
    const lines = ['## A', '~~~~', '~~~', '## In code', '~~~', '~~~~', '## B']
    assert.deepEqual(fencedLines(lines), [false, true, true, true, true, true, false])
  })

  // Within three columns of the margin, as an opener — not of the
  // opener's own indent.
  it('closes only on a fence within three columns of the margin', () => {
    assert.deepEqual(fencedLines(['  ```', '     ```', '## in code']), [true, true, true])
  })

  it('closes on a longer run of the same character', () => {
    assert.deepEqual(fencedLines(['```', '## In code', '````', '## B']), [true, true, true, false])
  })

  it('does not close on the other character', () => {
    assert.deepEqual(fencedLines(['~~~', '```', '## In code', '~~~', '## B']), [true, true, true, true, false])
  })

  it('takes a ```js line inside a ``` block as code, not as its close', () => {
    const lines = ['## A', '```', '```js', '## In code', '```', '## B']
    assert.deepEqual(fencedLines(lines), [false, true, true, true, true, false])
  })

  // ```x``` opening a line is an inline code span, and ```js` is text:
  // a backtick fence's info string holds no backtick. Read as fences,
  // either ran to the end and took every heading after it.
  it('takes a backtick opener whose info string holds a backtick as text', () => {
    assert.deepEqual(fencedLines(['```x``` is inline code', '## h']), [false, false])
    assert.deepEqual(fencedLines(['```js`', '## h']), [false, false])
    // A tilde fence's info string may hold one.
    assert.deepEqual(fencedLines(['~~~js`', '## h', '~~~']), [true, true, true])
  })

  it('runs a dangling fence to the end', () => {
    assert.deepEqual(fencedLines(['## A', '````', '```', '## In code']), [false, true, true, true])
  })
})

// A fence inside a list item belongs to the item, and ends with it —
// closed or not. Read as running on, one numbered step whose snippet
// lost its closing fence took every heading after it.
describe('fenceRanges — a fence in a list item', () => {
  it('ends with the item, at the first line left of the item\'s text', () => {
    assert.deepEqual(fencedLines(['1. Run:', '   ```sh', '   curl', '## Impact', 'RCE.']), [false, true, true, false, false])
  })

  it('takes a fence line left of the item\'s text as the item\'s end, and a fence of its own', () => {
    assert.deepEqual(fencedLines(['1. item', '   ```', '  ```', '## in code']), [false, true, true, true])
  })

  it('keeps the item through a lazy line of its paragraph', () => {
    const lines = ['1. step', 'lazy text', '   ```', '   code', 'Next para', '## after']
    assert.deepEqual(fencedLines(lines), [false, false, true, true, false, false])
  })

  // Only paragraph text continues lazily. An indented code block is not
  // one: unindented prose after it has left the list, and a fence after
  // that is the document's, running to the end.
  it('continues no indented code block lazily', () => {
    const lines = ['- item', '', '      indented code', 'prose', '   ```', '## heading']
    assert.deepEqual(fencedLines(lines), [false, false, false, false, true, true])
  })

  // A line short of a nested item's text can still be in the outer item;
  // a fence there ends with the OUTER item, not with the document.
  it('ends a fence with the item it falls back to, when it leaves a nested one', () => {
    const lines = ['- item', 'Some prose.', '  - nested', '   ```', '   code', '## Details']
    assert.deepEqual(fencedLines(lines), [false, false, false, true, true, false])
  })

  it('reads a fence left of the list\'s text as having left the list', () => {
    const lines = ['- item', '', '```sh', 'code', '```', '   ```', '', '---', '## in code']
    assert.deepEqual(fencedLines(lines), [false, false, true, true, true, true, true, true, true])
  })
})

// Nothing in an HTML block is markdown, so a ``` there opens no fence;
// and a block HTML tag interrupts a paragraph, where a lone tag of any
// other kind continues it. List markers too are read as CommonMark
// reads them: a fence may open on the marker's own line, five spaces
// after a marker are one and indented code, and only a `1.` starts a
// list in the middle of a paragraph.
describe('fenceRanges — HTML blocks and list markers', () => {
  it('opens no fence inside an HTML comment or a <pre>', () => {
    assert.deepEqual(fencedLines(['<!--', '```', '-->', '# heading']), [false, false, false, false])
    assert.deepEqual(fencedLines(['<pre>', '```', '</pre>', '# heading']), [false, false, false, false])
    assert.deepEqual(fencedLines(['<!-- note -->', '```', '# in code']), [false, true, true])
  })

  it('ends a list item\'s paragraph at a block tag, so a fence after it is the document\'s', () => {
    const lines = ['1. Run the server', '<div>', '', '   ```sh', '# start it', 'curl', '   ```', '# after']
    assert.deepEqual(fencedLines(lines), [false, false, false, true, true, true, true, false])
  })

  it('continues a list item\'s paragraph with a lone tag, so its fence stays the item\'s', () => {
    const lines = ['1. step', '<span>x</span>', '   ```', '# after', 'x']
    assert.deepEqual(fencedLines(lines), [false, false, true, false, false])
  })

  it('continues a quote\'s paragraph lazily, keeping the item it sits in', () => {
    assert.deepEqual(fencedLines(['- a', '  > quote', 'lazy', '  ```', '# after']), [false, false, false, true, false])
  })

  it('opens a fence on a list marker\'s own line, in the item', () => {
    assert.deepEqual(fencedLines(['1. ```sh', '   # in code', '# after']), [true, true, false])
  })

  it('takes five spaces after a marker as one, and the rest as code', () => {
    assert.deepEqual(fencedLines(['-     wide', '   ```', '- next']), [false, true, false])
  })

  it('starts no list mid-paragraph but at 1', () => {
    assert.deepEqual(fencedLines(['text', '2. not an item', '   ```', '# heading']), [false, false, true, true])
  })
})

// What ends a paragraph decides what a lazy line continues: a setext
// underline makes it a heading, which nothing continues. An empty item
// is an item, and a blank line straight after it ends it.
describe('fenceRanges — underlines, empty items and quotes', () => {
  it('ends a list item\'s paragraph at its setext underline', () => {
    const lines = ['- foo', '  ===', 'prose', '   ```sh', '# start it', 'curl', '   ```', '# after']
    assert.deepEqual(fencedLines(lines), [false, false, false, true, true, true, true, false])
  })

  it('takes an underline short of the item for lazy text', () => {
    assert.deepEqual(fencedLines(['- foo', '===', '   ```', '# x']), [false, false, true, false])
  })

  it('opens an item on a bare marker, and ends it at a blank line after', () => {
    assert.deepEqual(fencedLines(['', '-', '   ```sh', '  text', '</div>']), [false, false, true, true, false])
    assert.deepEqual(fencedLines(['-', '', '  ```', '# x']), [false, false, true, true])
  })

  it('starts a list under a quote\'s paragraph at any number', () => {
    assert.deepEqual(fencedLines(['> q', '2. item', '    ```', '<!--', '   text']), [false, false, true, false, false])
  })

  it('continues a paragraph in a quote\'s list item lazily', () => {
    assert.deepEqual(fencedLines(['> 2. quoted', '<custom-tag>', '````', '# x']), [false, false, true, true])
  })
})

describe('closesFence', () => {
  it('takes the same character, at least as long, and nothing after it', () => {
    assert.ok(closesFence('```', '```'))
    assert.ok(closesFence('```', '`````'))
    assert.ok(closesFence('~~~', '~~~  '))
    assert.ok(!closesFence('````', '```'))
    assert.ok(!closesFence('```', '~~~'))
    assert.ok(!closesFence('```', '```js'))
    assert.ok(!closesFence('```', 'text'))
  })
})

// The splitters ask inFence per line or per match, so a scan of every
// range per question was quadratic in the fences: these 300k lines past
// 50k fences took ~30s. The bound is loose — a search takes ~0.3s here.
describe('inFence — a question per line, past many fences', () => {
  it('answers every line in time', () => {
    const lines = Array.from({ length: 50_000 }, () => ['x', '', '```', '## y', '```', '']).flat()
    const fenced = inTime(`${lines.length} lines`, () => fencedLines(lines))
    assert.ok(fenced.every((inside, i) => inside === (i % 6 >= 2 && i % 6 <= 4)))
  })
})

// A line can open items one inside another ("- 1. - x"), each read from
// where the last one's text starts. Report text is untrusted, and a line
// of thousands of `- ` markers, each read of it rescanning the rest of
// the line, took seconds: past 32 items the rest of the line is the
// innermost item's text, read once.
describe('fenceRanges — items opened on one line', () => {
  it('still reads a fence on a line of nested markers', () => {
    assert.deepEqual(fencedLines(['- - - ```', '      code', '      ```', 'after']), [true, true, true, false])
    assert.deepEqual(fencedLines(['> - - ```', '>     code']), [false, false])
  })

  it('reads a line of thousands of markers in one pass', () => {
    for (const unit of ['- ', '* ', '+ ', '1. ', '> - ', '- 1. ']) {
      const line = `${unit.repeat(20_000)}x`
      const started = performance.now()
      assert.deepEqual(fenceRanges(`${line}\n\`\`\`\ncode\n\`\`\``), [[line.length + 1, line.length + 13]], unit)
      assert.ok(performance.now() - started < 500, `${JSON.stringify(unit)} took ${performance.now() - started} ms`)
    }
  })
})

// The compatibility property every reading of a bracketed path
// (parse-md.test.js) exists to keep: a line the expression this replaced
// could read still reads the same way. That expression is the reference
// below — it is the whole of what parse-md.js did before `findMdLink`, so
// wherever it matched, the scanner has to match at the same place with the
// same label.
//
// The url is compared with `startsWith` rather than for equality,
// because the one thing the scanner is allowed to do better is finish
// a url the old class cut short: `…/a(foo(bar)).ts#L7` came back as
// `…/a(foo(bar` (the class stopped at the first `)`), and now comes
// back whole. Every other shape has to be untouched.
describe('findMdLink — nothing the old expression read reads differently', () => {
  const OLD = /\[([^\]]+)\]\(([^)\s]+)\)/u

  const labels = [
    'src/a.ts:7', 'app/(main)/x.ts:7', 'app/(main)/[id]/x.ts:7', 'src/[id.ts:7', 'src/a]b.ts:7',
    'a/b/\\[id\\]/x.ts:7', '`src/[id.ts:7`', '`app/(main)/[id]/x.ts:7`', 'a/b/\\_c\\_/x.ts:10', 'x', '',
  ]
  const urls = [
    'https://e.com/a.ts#L7', 'https://e.com/app/(main)/a.ts#L7', 'https://e.com/a(foo(bar)).ts#L7',
    'https://e.com/src/(legacy/a.ts#L7', 'https://e.com/%28main%29/%5Bid%5D/a.ts#L7-L9',
    'https://e.com/a.ts', '',
  ]
  // The positions a reference turns up in: alone on the line, behind
  // prose (bracketed or not), ahead of it, as a list item — and behind
  // another LINK, which is how a badge sits at the head of a row and
  // the dimension whose absence here let an empty one through.
  const around = [
    (l) => l, (l) => `[context] see ${l}`, (l) => `${l} and more`, (l) => `see ${l} here`, (l) => `- ${l}`,
    (l) => `![](badge.svg) ${l}`, (l) => `![badge](b.svg) ${l}`, (l) => `[]() ${l}`, (l) => `[x](y) ${l}`,
    // …and a link whose destination is no destination: a space the
    // backslash can't escape, and an angle bracket nothing closes.
    (l) => `[badge](not\\ a-url) ${l}`, (l) => `[b](<unterminated ${l}`,
  ]

  it('matches where it matched, on every shape these spell', () => {
    let read = 0
    for (const label of labels) {
      for (const url of urls) {
        for (const place of around) {
          const line = place(`[${label}](${url})`)
          const old = OLD.exec(line)
          if (!old) continue
          read++
          const now = findMdLink(line)
          assert.ok(now, `no link read in ${JSON.stringify(line)}`)
          assert.equal(now.index, old.index, line)
          assert.equal(now.label, old[1], line)
          assert.ok(now.url.startsWith(old[2]), `${JSON.stringify(now.url)} does not extend ${JSON.stringify(old[2])}`)
        }
      }
    }
    // A guard on the guard: if the shapes above stop reaching the old
    // expression, the loop asserts nothing and says so.
    assert.ok(read > 300, `only ${read} of these shapes reached the old expression`)
  })
})

// A reference is a short line; a malformed document's need not be, and
// every reading here is a scan to the end when nothing closes it. Read
// per candidate, that was quadratic — 50k of `[` and nothing else took
// ~3s to come back null, and a run of `[x](` with no `)` in it ~10s,
// each bracket paying for the remainder of the line again. The closing
// positions are read off the text once instead.
//
// The bound is loose, so this fails on the shape of the work rather than
// on how busy the machine is. Quadratic would need ~50s here.
describe('findMdLink — a malformed line is read once, not per bracket', () => {
  const rejects = (text) => assert.equal(inTime(`${text.length} characters`, () => findMdLink(text)), null)

  it('rejects a line of nothing but brackets', () => rejects('['.repeat(50_000)))
  it('rejects a line of openings that never close', () => rejects('[x]('.repeat(12_500)))
  it('rejects a line of nested openings', () => rejects('([x]('.repeat(10_000)))

  it('rejects a line of angle destinations that never close', () => {
    // Read per candidate, each `<` scanned the rest of the line for a
    // `>` that never comes: ~1s of CPU over 800k characters, which a fast
    // machine could bring under the bound, and ~4s over these 1.6M.
    rejects('[x](<'.repeat(320_000))
  })

  it('rejects a line of code fences that never close', () => {
    // Runs of growing length, so no run closes any other: read per
    // run, each one scanned the rest of the line for a fence of its
    // own length, which took ~5s over 20k characters.
    let text = ''
    for (let n = 1; text.length < 20_000; n++) text += `${'`'.repeat(n)}x`
    rejects(text)
  })
})
