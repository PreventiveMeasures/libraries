import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { DeptreeError } from '../pnpm.js'
import { applyPatch, parsePatch } from '../src/patch.js'
import { compose } from '../src/pnpm/write.js'

// Patches as `pnpm patch-commit` writes them: git's headers with full
// hashes, a/ and b/ in front of each path, and three lines of context.

const FILE = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n'

const MODIFY = `diff --git a/lib/x.js b/lib/x.js
index 1111111111111111111111111111111111111111..2222222222222222222222222222222222222222 100644
--- a/lib/x.js
+++ b/lib/x.js
@@ -2,5 +2,5 @@ one
 two
 three
-four
+FOUR
 five
 six
`

const CREATE = `diff --git a/new.js b/new.js
new file mode 100755
index 0000000000000000000000000000000000000000..3333333333333333333333333333333333333333
--- /dev/null
+++ b/new.js
@@ -0,0 +1,2 @@
+#!/usr/bin/env node
+x
\\ No newline at end of file
`

const DELETE = `diff --git a/gone.js b/gone.js
deleted file mode 100644
index 4444444444444444444444444444444444444444..0000000000000000000000000000000000000000
`

const DELETE_FULL = `diff --git a/gone.js b/gone.js
deleted file mode 100644
index 4444444444444444444444444444444444444444..0000000000000000000000000000000000000000
--- a/gone.js
+++ /dev/null
@@ -1,2 +0,0 @@
-a
-b
`

// As git writes a rename: its own lines after the header, then any hunks,
// against the old path's lines, between a `---` of it and a `+++` of the new.
const RENAME = MODIFY
  .replace('diff --git a/lib/x.js b/lib/x.js\n', 'diff --git a/lib/x.js b/lib/y.js\nsimilarity index 85%\nrename from lib/x.js\nrename to lib/y.js\n')
  .replace('+++ b/lib/x.js', '+++ b/lib/y.js')

// A rename with no change, and so no `index` line or hunks, into a new
// directory, git leaving the space in a name unquoted.
const MOVE = `diff --git a/gone.js b/docs/gone b.js
similarity index 100%
rename from gone.js
rename to docs/gone b.js
`

// As git writes it for a CRLF file: each of the hunk's lines ends in a
// carriage return, the headers and the `@@` line do not.
const MODIFY_CRLF = MODIFY.replace(/(?<=@@ one\n)[^]*/u, (hunk) => hunk.replaceAll('\n', '\r\n'))

// As git writes it with two lines of context, but each empty line's space trimmed, as an editor that trims
// whitespace leaves it: first and last in a hunk, two in a row, before an `@@`, and last in the patch.
const BLANKS = 'a\n\nb\n\n\nc\n\nd\nf\n\n\n'
const MODIFY_BLANKS = `diff --git a/lib/e.js b/lib/e.js
index 419412e995662cbc01c17b00a791a65e3d3bb843..f95423d203824f25596a893f9ab8f9898ff7704f 100644
--- a/lib/e.js
+++ b/lib/e.js
@@ -1,5 +1,5 @@
 a

-b
+B


@@ -7,5 +7,5 @@ c

 d
-f
+F


`

// A deletion of `path` as `pnpm patch-commit` writes one, with git's --irreversible-delete.
const deletion = (path) => DELETE.replaceAll('gone.js', path)

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const pkg = () => new Map(Object.entries({ 'lib/x.js': FILE, 'gone.js': 'a\nb\n', 'package.json': '{}' }).map(([path, text]) => [path, { data: encoder.encode(text), mode: 0o644 }]))
// `a` holds a directory alone, and `d` a file beside one.
const nested = () => new Map(['package.json', 'a/b/c.js', 'd/e.js', 'd/f/g.js'].map((path) => [path, { data: encoder.encode('{}'), mode: 0o644 }]))
const apply = (files, text, major = 11) => applyPatch(files, parsePatch(text, 'x.patch'), major < 12)
const directories = (files) => [...files].filter(([, file]) => file.directory).map(([path]) => path).sort()
const text = (files, path) => decoder.decode(files.get(path).data)
const crlf = () => new Map([...pkg(), ['lib/x.js', { data: encoder.encode(FILE.replaceAll('\n', '\r\n')), mode: 0o644 }]])

// The refusal of a path a file system blind to case and Unicode normalization takes for `other`.
const respelling = (verb, other) => new RegExp(`: ${verb} a file to a path that a file system blind to case and Unicode normalization, as macOS's, takes for "${RegExp.escape(other)}", which is not supported$`, 'u')

describe('applyPatch', () => {
  it('changes, creates and deletes files, and leaves what it is given', () => {
    const before = pkg()
    const files = apply(before, `${MODIFY}${CREATE}${DELETE}`)
    assert.equal(text(files, 'lib/x.js'), FILE.replace('four', 'FOUR'))
    assert.equal(text(files, 'new.js'), '#!/usr/bin/env node\nx')
    assert.equal(files.get('new.js').mode, 0o755)
    assert.equal(files.has('gone.js'), false)
    assert.equal(text(before, 'lib/x.js'), FILE)
    assert.equal(before.has('gone.js'), true)
  })

  it('deletes a file whose whole content it names, and before pnpm 12 leaves its directory', () => {
    const patch = DELETE_FULL.replaceAll('gone.js', 'lib/x.js').replace('@@ -1,2 +0,0 @@\n-a\n-b\n', `@@ -1,7 +0,0 @@\n${FILE.replace(/^/gmu, '-').slice(0, -1)}`)
    for (const major of [10, 11]) {
      const files = apply(pkg(), patch, major)
      assert.equal(files.has('lib/x.js'), false)
      assert.deepEqual(files.get('lib'), { directory: true })
    }
    assert.deepEqual([...apply(pkg(), patch, 12).keys()].sort(), ['gone.js', 'package.json'])
  })

  // As real installs leave them: pnpm 12.17.0 and 12.23.0 from a store that holds the patched package, and
  // pnpm 10.34.9 and 11.29.0 from any store. pnpm 12 leaves them only on the install that patches.
  it('leaves each directory a deletion empties, and those above, before pnpm 12, and on pnpm 12 none of them', () => {
    const patch = `${deletion('a/b/c.js')}${deletion('d/f/g.js')}`
    for (const major of [10, 11]) assert.deepEqual(directories(apply(nested(), patch, major)), ['a', 'a/b', 'd', 'd/f'])
    assert.deepEqual([...apply(nested(), patch, 12).keys()].sort(), ['d/e.js', 'package.json'])
  })

  it('on pnpm 12, keeps a directory a deletion empties where the patch creates a file in it, before or after', () => {
    const create = (path) => CREATE.replaceAll('new.js', path)
    assert.deepEqual([...apply(nested(), `${create('a/b/a.js')}${deletion('a/b/c.js')}`, 12).keys()].sort(), ['a/b/a.js', 'd/e.js', 'd/f/g.js', 'package.json'])
    assert.deepEqual([...apply(nested(), `${deletion('a/b/c.js')}${create('a/b/d.js')}`, 12).keys()].sort(), ['a/b/d.js', 'd/e.js', 'd/f/g.js', 'package.json'])
  })

  // As pnpm 10.28.0, 11.0.0, 11.29.1, 12.0.0, 12.17.0 and 12.31.0 install them.
  it('leaves a file\'s end as it is, with a newline or none, where the patch marks no line deleted or added', () => {
    const at = (before, hunk) => {
      const files = pkg()
      files.set('lib/x.js', { data: encoder.encode(before), mode: 0o644 })
      return text(apply(files, MODIFY.replace(/@@[^]*$/u, hunk)), 'lib/x.js')
    }
    const mark = '\\ No newline at end of file\n'
    assert.equal(at('a\nb\nc', '@@ -1,3 +1,3 @@\n-a\n+A\n b\n c\n'), 'A\nb\nc')
    assert.equal(at('a\nb\nc\n', `@@ -1,3 +1,3 @@\n-a\n+A\n b\n c\n${mark}`), 'A\nb\nc\n')
    assert.equal(at('a\nb', '@@ -1,2 +1,4 @@\n a\n b\n+c\n+d\n'), 'a\nb\nc\nd')
    assert.equal(at('a\nb', '@@ -1,2 +1,2 @@\n a\n-b\n+B\n'), 'a\nB')
    assert.equal(at('a\nb', '@@ -1,2 +1 @@\n a\n-b\n'), 'a')
    // pnpm 10.34.10 and 12.17.0 drop the line added, and 11.29.1 and 12.31.0 keep it.
    assert.throws(() => at('a\nb', `@@ -1,2 +1,3 @@\n a\n b\n+c\n${mark}`), /the hunk at line 1 does not apply/u)
    // pnpm 12.0.0 and 12.5.0 fail on the mark of a line kept before one deleted, and pnpm 11 and 12.8.0 pass over it.
    assert.throws(() => at('a\nb\n', `@@ -1,2 +1 @@\n a\n${mark}-b\n`), /the hunk at line 1 does not apply/u)
  })

  it('takes a carriage return in a hunk\'s lines as the file\'s own', () => {
    assert.equal(text(apply(crlf(), MODIFY_CRLF), 'lib/x.js'), FILE.replaceAll('\n', '\r\n').replace('four', 'FOUR'))
    assert.equal(text(apply(pkg(), MODIFY.replace('+FOUR\n', '+FOUR\r\n')), 'lib/x.js'), FILE.replace('four', 'FOUR\r'))
    assert.equal(text(apply(pkg(), CREATE.replace('+x\n', '+x\r\n')), 'new.js'), '#!/usr/bin/env node\nx\r')
  })

  // As pnpm 10.34.9, 11.29.0 and 12.23.0 apply them, from a cold store and a warm one.
  it('reads an empty line within a hunk\'s count as one git writes with a space', () => {
    const files = pkg()
    files.set('lib/e.js', { data: encoder.encode(BLANKS), mode: 0o644 })
    const patched = BLANKS.replace('b', 'B').replace('f', 'F')
    assert.equal(text(apply(files, MODIFY_BLANKS), 'lib/e.js'), patched)
    const both = apply(files, `${MODIFY_BLANKS}${MODIFY}`)
    assert.equal(text(both, 'lib/e.js'), patched)
    assert.equal(text(both, 'lib/x.js'), FILE.replace('four', 'FOUR'))
  })

  it('refuses context whose carriage returns are not the file\'s', () => {
    assert.throws(() => apply(pkg(), MODIFY_CRLF), /"lib\/x\.js": the hunk at line 2 does not apply/u)
    assert.throws(() => apply(crlf(), MODIFY), /"lib\/x\.js": the hunk at line 2 does not apply/u)
  })

  it('keeps a changed file\'s mode', () => {
    const files = pkg()
    files.set('lib/x.js', { ...files.get('lib/x.js'), mode: 0o755 })
    assert.equal(apply(files, MODIFY).get('lib/x.js').mode, 0o755)
  })

  it('renames files, applying hunks to the old lines, keeping the mode, and leaves what it is given', () => {
    const before = pkg()
    before.set('lib/x.js', { ...before.get('lib/x.js'), mode: 0o755 })
    before.set('lib/z.js', { data: encoder.encode('z\n'), mode: 0o644 })
    const files = apply(before, `${RENAME}${MOVE}`)
    assert.equal(text(files, 'lib/y.js'), FILE.replace('four', 'FOUR'))
    assert.equal(files.get('lib/y.js').mode, 0o755)
    assert.equal(text(files, 'docs/gone b.js'), 'a\nb\n')
    assert.deepEqual([...files.keys()].sort(), ['docs/gone b.js', 'lib/y.js', 'lib/z.js', 'package.json'])
    assert.equal(text(before, 'lib/x.js'), FILE)
    assert.equal(before.has('gone.js'), true)
  })

  // git ends a name holding a space with a tab on its --- and +++ lines, which every pnpm reads past.
  it('reads a name holding a space with the tab git ends it with, or none', () => {
    const files = pkg()
    files.set('sp ace.js', { data: encoder.encode('a\n'), mode: 0o644 })
    for (const tab of ['\t', '']) {
      assert.equal(text(apply(files, `diff --git a/sp ace.js b/sp ace.js\n--- a/sp ace.js${tab}\n+++ b/sp ace.js${tab}\n@@ -1 +1 @@\n-a\n+b\n`), 'sp ace.js'), 'b\n')
      assert.equal(text(apply(pkg(), CREATE.replaceAll('new.js', 'new file.js').replace('+++ b/new file.js', `+++ b/new file.js${tab}`)), 'new file.js'), '#!/usr/bin/env node\nx')
    }
    assert.throws(() => apply(pkg(), MODIFY.replace('--- a/lib/x.js', '--- a/lib/x.js\t')), /expected "--- a\/lib\/x\.js" and "\+\+\+ b\/lib\/x\.js"$/u)
  })

  it('renames a file that is not UTF-8 where no hunk changes it', () => {
    const files = pkg()
    files.set('gone.js', { data: new Uint8Array([0xFF, 0xFE]), mode: 0o644 })
    assert.deepEqual(apply(files, MOVE).get('docs/gone b.js').data, new Uint8Array([0xFF, 0xFE]))
  })

  it('refuses a rename to a path macOS takes for one there, spelled in another Unicode normalization', () => {
    const files = pkg()
    files.set('café.js', { data: encoder.encode('x\n'), mode: 0o644 })
    assert.throws(() => apply(files, MOVE.replaceAll('docs/gone b.js', 'café.js')), /: renames a file to a path that a file system blind to case and Unicode normalization, as macOS's, takes for "café\.js", which is not supported$/u)
  })

  // Unicode's case folding, as macOS's: `ẞ` lower is `ß`, whose upper is `SS`; `µ` and `ς` upper are `Μ` and `Σ`.
  it('refuses a rename to a path macOS takes for one there by case folding', () => {
    for (const [there, path] of [['ß.js', 'ẞ.js'], ['µ.js', 'μ.js'], ['σ.js', 'ς.js'], ['s.js', 'ſ.js']]) {
      const files = pkg()
      files.set(there, { data: encoder.encode('x\n'), mode: 0o644 })
      assert.throws(() => apply(files, MOVE.replaceAll('docs/gone b.js', path)), respelling('renames', there), path)
    }
  })

  // pnpm 11 and 12 rename to these alike, from a cold store and a warm one.
  it('renames a file to a name that is not ASCII, or a dot file', () => {
    for (const path of ['docs/licença.txt', '.DS_Store']) assert.equal(text(apply(pkg(), MOVE.replaceAll('docs/gone b.js', path)), path), 'a\nb\n')
  })

  it('renames a file out of a directory that a later file of the patch is in', () => {
    const files = apply(pkg(), `${RENAME.replaceAll('lib/y.js', 'y.js')}${CREATE.replaceAll('new.js', 'lib/new.js')}`)
    assert.equal(text(files, 'y.js'), FILE.replace('four', 'FOUR'))
    assert.equal(files.has('lib/x.js'), false)
  })

  it('changes a file\'s mode, alone, beside hunks, back, or with a rename, as pnpm 10, 11 and 12.11 on do', () => {
    const modeOnly = 'diff --git a/lib/x.js b/lib/x.js\nold mode 100644\nnew mode 100755\n'
    const alone = apply(pkg(), modeOnly)
    assert.deepEqual(alone.get('lib/x.js'), { ...pkg().get('lib/x.js'), mode: 0o755 })
    const hunks = apply(pkg(), MODIFY.replace('index 1111', 'old mode 100644\nnew mode 100755\nindex 1111').replace(' 100644\n--- ', '\n--- '))
    assert.equal(text(hunks, 'lib/x.js'), FILE.replace('four', 'FOUR'))
    assert.equal(hunks.get('lib/x.js').mode, 0o755)
    assert.equal(applyPatch(alone, parsePatch(modeOnly.replace('100644\nnew mode 100755', '100755\nnew mode 100644'), 'x.patch'), true).get('lib/x.js').mode, 0o644)
    const renamed = apply(pkg(), MOVE.replace('similarity', 'old mode 100644\nnew mode 100755\nsimilarity'))
    assert.deepEqual(renamed.get('docs/gone b.js'), { ...pkg().get('gone.js'), mode: 0o755 })
    const binary = pkg()
    binary.set('lib/x.js', { data: new Uint8Array([0xFF]), mode: 0o644 })
    assert.deepEqual(apply(binary, modeOnly).get('lib/x.js').data, new Uint8Array([0xFF]))
  })

  it('renames alike on every pnpm, and refuses one leaving a directory with no file on each', () => {
    const files = pkg()
    files.set('lib/z.js', { data: encoder.encode('z\n'), mode: 0o644 })
    const [ten, ...rest] = [10, 11, 12].map((major) => apply(files, `${RENAME}${MOVE}`, major))
    for (const other of rest) assert.deepEqual(other, ten)
    for (const major of [10, 11, 12]) assert.throws(() => apply(pkg(), RENAME.replaceAll('lib/y.js', 'y.js'), major), /: leaves "lib" with no file, which pnpm 11 keeps/u)
  })

  const refused = [
    ['context that differs', MODIFY.replace(' three\n', ' THREE\n'), /"lib\/x\.js": the hunk at line 2 does not apply/u],
    ['context that differs only in trailing space', MODIFY.replace(' three\n', ' three \n'), /the hunk at line 2 does not apply/u],
    ['a hunk that would need to move', MODIFY.replace('@@ -2,5 +2,5 @@', '@@ -3,5 +3,5 @@'), /the hunk at line 3 does not apply/u],
    ['a header of two paths with no rename lines', MODIFY.replace('diff --git a/lib/x.js b/lib/x.js', 'diff --git a/lib/x.js b/lib/y.js'), /expected a header naming one relative path/u],
    // pnpm 11 keeps a directory a rename leaves with no file, and pnpm 12 drops it from its side-effects cache.
    ['a rename that leaves its directory with no file', RENAME.replaceAll('lib/y.js', 'y.js'), /^x\.patch: "lib\/x\.js" to "y\.js": leaves "lib" with no file, which pnpm 11 keeps and pnpm 12 drops from its side-effects cache, which is not supported$/u],
    // pnpm 11 takes these as applied, unapplied, where pnpm 12 fails.
    ...[['a file', 'package.json'], ['a directory', 'lib'], ['itself', 'gone.js']].map(([what, path]) => [`a rename onto ${what}`, MOVE.replaceAll('docs/gone b.js', path), /^x\.patch: "gone\.js" to "[^"]+": renames a file onto one that is there$/u]),
    // pnpm 11 trims each name, and pnpm 12 does not.
    ...['gone.js ', ' gone.js', 'docs/gone.js\u00A0'].map((path) => [`a rename to ${JSON.stringify(path)}`, MOVE.replaceAll('docs/gone b.js', path), /: "[^"]+" begins or ends in whitespace, which pnpm 10 and 11 trim and pnpm 12 keeps, which is not supported$/u]),
    ['a rename into a file', MOVE.replaceAll('docs/gone b.js', 'package.json/gone.js'), /renames a file onto one that is there/u],
    // pnpm 12 loses a file a patch adds in a node_modules from its side-effects cache where the patch also
    // deletes one, and pnpm 11 keeps it.
    ...[['a rename to', MOVE.replaceAll('docs/gone b.js', 'node_modules/x/gone.js')], ['a rename from', MOVE.replaceAll('gone.js', 'node_modules/gone.js')], ['a file created in', CREATE.replaceAll('new.js', 'node_modules/x/new.js')]].map(([what, patch]) => [`${what} a node_modules`, patch, /: creates or renames a file in a node_modules, which pnpm 12 loses from its side-effects cache where the patch deletes one, which is not supported$/u]),
    // macOS's file system takes these for what is there: the file itself, a file, a directory.
    ...[['GONE.js', 'gone.js'], ['Package.json', 'package.json'], ['LIB/y.js', 'lib'], ['lib/X.js/y.js', 'lib/x.js']].flatMap(([path, other]) => [
      [`a rename to ${path}, as macOS takes it for ${other}`, MOVE.replaceAll('docs/gone b.js', path), respelling('renames', other)],
      [`a file created at ${path}, as macOS takes it for ${other}`, CREATE.replaceAll('new.js', path), respelling('creates', other)],
    ]),
    ['a rename of a file that is not there', MOVE.replaceAll('gone.js', 'missing.js'), /^x\.patch: "missing\.js" to "docs\/gone b\.js": renames a file that is not there$/u],
    ['a rename whose hunk does not apply', RENAME.replace(' three\n', ' THREE\n'), /^x\.patch: "lib\/x\.js" to "lib\/y\.js": the hunk at line 2 does not apply$/u],
    ['a rename whose header names other paths', MOVE.replace('rename to docs/gone b.js', 'rename to docs/other.js'), /^x\.patch: "diff --git a\/gone\.js b\/docs\/gone b\.js": expected a header naming the two relative paths its rename lines do$/u],
    ['a rename with no rename to', MOVE.replace('rename to docs/gone b.js\n', ''), /^x\.patch: "diff --git a\/gone\.js b\/docs\/gone b\.js": "rename from gone\.js" is not supported$/u],
    ['a rename from a path that climbs', MOVE.replaceAll('gone.js', '../gone.js'), /expected a header naming the two relative paths its rename lines do/u],
    ['a rename to a quoted path', MOVE.replaceAll('docs/gone b.js', '"d\\303\\266cs.js"'), /expected a header naming the two relative paths its rename lines do/u],
    ['a rename with no similarity index', MOVE.replace('similarity index 100%\n', ''), /^x\.patch: "diff --git a\/gone\.js b\/docs\/gone b\.js": "rename from gone\.js" is not supported$/u],
    ['a mode change after the rename lines', MOVE.replace('rename to docs/gone b.js\n', 'rename to docs/gone b.js\nold mode 100644\nnew mode 100755\n'), /^x\.patch: "diff --git a\/gone\.js b\/docs\/gone b\.js": "old mode 100644" is not supported$/u],
    ['a rename and a new file mode', `${MOVE}new file mode 100644\n`, /"new file mode 100644" is not supported/u],
    ['a rename whose --- names the new path', RENAME.replace('--- a/lib/x.js', '--- a/lib/y.js'), /expected "--- a\/lib\/x\.js" and "\+\+\+ b\/lib\/y\.js"/u],
    ['a copy', MOVE.replace('rename from', 'copy from').replace('rename to', 'copy to'), /^x\.patch: "diff --git a\/gone\.js b\/docs\/gone b\.js": "copy from gone\.js" is not supported$/u],
    ['a mode change from a mode the file does not have', MODIFY.replace('index 1111', 'old mode 100755\nnew mode 100644\nindex 1111'), /^x\.patch: "lib\/x\.js": changes the mode of a file from 755, which is not its mode$/u],
    ['a mode change to the same mode', MODIFY.replace('index 1111', 'old mode 100644\nnew mode 100644\nindex 1111'), /^x\.patch: "diff --git a\/lib\/x\.js b\/lib\/x\.js": "new mode 100644" is not supported$/u],
    ['an old mode with no new mode', MODIFY.replace('index 1111', 'old mode 100644\nindex 1111'), /^x\.patch: "diff --git a\/lib\/x\.js b\/lib\/x\.js": "index 1{40}\.\.2{40} 100644" is not supported$/u],
    ['a mode change after the index', MODIFY.replace(' 100644\n--- ', ' 100644\nold mode 100644\nnew mode 100755\n--- '), /^x\.patch: "diff --git a\/lib\/x\.js b\/lib\/x\.js": "old mode 100644" is not supported$/u],
    ['an index line twice', MODIFY.replace(/^index .*\n/mu, (index) => index + index), /^x\.patch: "diff --git a\/lib\/x\.js b\/lib\/x\.js": "index 1{40}\.\.2{40} 100644" is not supported$/u],
    ['a deletion with a mode change', DELETE.replace('deleted file mode 100644\n', 'deleted file mode 100644\nold mode 100644\nnew mode 100755\n'), /"old mode 100644" is not supported/u],
    ...[['a file', `${MODIFY}${MODIFY}`, 'lib\\/x\\.js'], ['a rename\'s old path', `${RENAME}${MODIFY}`, 'lib\\/x\\.js'], ['a rename\'s new path', `${MOVE}${CREATE.replaceAll('new.js', 'docs/gone b.js')}`, 'docs\\/gone b\\.js']].map(([what, patch, path]) => [`${what} in two parts of the patch`, patch, new RegExp(`: "${path}" is in another part of the patch too, which is not supported$`, 'u')]),
    ['a binary patch', `diff --git a/b.bin b/b.bin\nindex 1..2 100644\nGIT binary patch\nliteral 1\n`, /"GIT binary patch" is not supported/u],
    ['a path that climbs', MODIFY.replaceAll('lib/x.js', '../x.js'), /expected a header naming one relative path/u],
    ...[['a backslash', '..\\x.js'], ['a bidirectional control', 'a\u202Egnp.js'], ['a control', 'a\u0007b'], ['a line separator', 'a\u2028b']].map(([what, path]) => [`a path with ${what}`, CREATE.replaceAll('new.js', path), /expected a header naming one relative path/u]),
    ['a line between hunks', `${MODIFY}garbage\n`, /expected only hunks after the header/u],
    ['an empty line in a hunk for a line that is not empty', MODIFY.replace(' five\n', '\n'), /^x\.patch: "lib\/x\.js": the hunk at line 2 does not apply$/u],
    // pnpm drops the file's last newline for a line with none the hunk makes away from the file's end.
    ...[['the last of a hunk away from the file\'s end', MODIFY.replace(/@@[^]*$/u, '@@ -2 +2 @@ one\n-two\n+TWO\n\\ No newline at end of file\n')], ['one in a hunk\'s middle', MODIFY.replace('+FOUR\n', '+FOUR\n\\ No newline at end of file\n')]].map(([what, patch]) => [`a line with no newline made ${what}`, patch, /^x\.patch: "lib\/x\.js": the hunk at line 2 ends a line with no newline away from the file's end, where pnpm drops the file's last newline instead, which is not supported$/u]),
    ['a file created in two hunks', CREATE.replace('+x\n\\ No newline at end of file\n', '+x\n@@ -0,0 +3 @@\n+y\n'), /^x\.patch: "new\.js": creates a file in more than one hunk, which pnpm 10 and 11 write the first of alone and pnpm 12 fails on, which is not supported$/u],
    ['a line past a hunk\'s count', `${MODIFY} extra\n`, /expected unified hunks and nothing between them/u],
    ['a preamble', `From: someone\n${MODIFY}`, /expected "diff --git a\/" first/u],
    ['a carriage return on every line', MODIFY.replaceAll('\n', '\r\n'), /^x\.patch: "diff --git a\/lib\/x\.js b\/lib\/x\.js\\r": a carriage return is not supported$/u],
    ...[['a mode', CREATE, '100755'], ['an index', MODIFY, '100644'], ['a ---', MODIFY, '--- a/lib/x.js'], ['a +++', MODIFY, '+++ b/lib/x.js'], ['an @@', MODIFY_CRLF, '@@ one'], ['a later @@', `${MODIFY_CRLF}@@ -7 +7 @@\n-seven\r\n+SEVEN\r\n`, '@@ -7 +7 @@']].map(([what, patch, line]) => [`a carriage return in ${what} line`, patch.replace(`${line}\n`, `${line}\r\n`), /^x\.patch: "[^"]+": "[^"]+\\r": a carriage return is not supported$/u]),
    ['a file created over one', CREATE.replaceAll('new.js', 'package.json'), /creates a file that is there/u],
    ['a file created over a directory', CREATE.replaceAll('new.js', 'lib'), /creates a file that is there/u],
    ['a file created inside a file', CREATE.replaceAll('new.js', 'package.json/x'), /creates a file that is there/u],
    ['a change to a file that is not there', MODIFY.replaceAll('lib/x.js', 'lib/z.js'), /changes a file that is not there/u],
    ['a deletion that leaves some of the file', DELETE_FULL.replace('@@ -1,2 +0,0 @@\n-a\n-b\n', '@@ -1 +0,0 @@\n-a\n'), /deletes a file it does not remove all of/u],
    ['an insertion with no context past the start', MODIFY.replace(/@@[^]*$/u, '@@ -3,0 +4 @@\n+x\n'), /one with no context/u],
    // Each read otherwise by some pnpm, found with real installs of pnpm 10.34.9, 11.29.0 and 12.23.0, or their patch code.
    ...[['ending in a space', 'new.js '], ['beginning with one', ' new.js']].map(([what, path]) => [`a path ${what}`, CREATE.replaceAll('new.js', path), /: "[^"]+" begins or ends in whitespace, which pnpm 10 and 11 trim and pnpm 12 keeps, which is not supported$/u]),
    ['a path holding " b/"', CREATE.replaceAll('new.js', 'x b/new.js'), /: "x b\/new\.js" holds " b\/", where pnpm 10 splits a `diff --git` line, which is not supported$/u],
    // An empty line past a hunk's count: pnpm 10 and 11 fail on it, or pnpm 12 drops the hunks after it.
    ...[
      ['between two parts', `${MODIFY}\n${CREATE}`, 'lib/x.js'],
      ['after the patch\'s last hunk', `${MODIFY_BLANKS}\n`, 'lib/e.js'],
      ['before a part\'s first hunk', MODIFY.replace('+++ b/lib/x.js\n', '+++ b/lib/x.js\n\n'), 'lib/x.js'],
      ['between two hunks', MODIFY_BLANKS.replace('\n@@ -7', '\n\n@@ -7'), 'lib/e.js'],
      ['in a created file\'s hunk', CREATE.replace('+x\n', '\n+x\n'), 'new.js'],
    ].map(([where, patch, path]) => [`an empty line ${where}`, patch, new RegExp(`^x\\.patch: "${RegExp.escape(path)}": expected an empty line only within a hunk's count, as a context line trimmed of its space, where pnpm 10 and 11 fail on another or pnpm 12 drops the hunks after it$`, 'u')]),
    ['an empty line before a no-newline mark', MODIFY.replace(' six\n', '\n\\ No newline at end of file\n'), /: expected a no-newline mark only right after a line of a hunk, once, as git writes it, where pnpm 12 fails on another$/u],
    ['a hunk the patch ends inside', MODIFY.replace(' six\n', ''), /^x\.patch: "lib\/x\.js": expected unified hunks and nothing between them$/u],
    ['no newline at its end', MODIFY.slice(0, -1), /^x\.patch: expected a newline at the end, as git writes one, without which pnpm 12 drops the patched file's last newline$/u],
    ['a backslash line other than the no-newline mark', MODIFY.replace(' six\n', ' six\n\\ Something else\n'), /expected only hunks after the header/u],
    ...[['twice', '-b\n+B\n\\ No newline at end of file\n\\ No newline at end of file\n'], ['before any line', '\\ No newline at end of file\n-b\n+B\n']].map(([where, hunk]) => [`the no-newline mark ${where}`, `diff --git a/gone.js b/gone.js\n--- a/gone.js\n+++ b/gone.js\n@@ -2 +2 @@\n${hunk}`, /: expected a no-newline mark only right after a line of a hunk, once, as git writes it, where pnpm 12 fails on another$/u]),
    ['an addition before its deletion', MODIFY.replace('-four\n+FOUR\n', '+FOUR\n-four\n'), /^x\.patch: "lib\/x\.js": expected a change's deletions before its additions, as git writes them$/u],
    ['a hunk\'s new start other than git\'s', MODIFY.replace('@@ -2,5 +2,5 @@', '@@ -2,5 +3,5 @@'), /^x\.patch: "lib\/x\.js": expected the hunk at line 2 to start on the new side where git puts it$/u],
  ]
  for (const [what, patch, pattern] of refused) {
    it(`refuses ${what}`, () => {
      assert.throws(() => apply(pkg(), patch), (error) => error instanceof DeptreeError && pattern.test(error.message))
    })
  }
})

describe('compose', () => {
  it('applies a patch once for each package\'s files and pnpm major, whose deletions differ', () => {
    const node = { key: 'p@1.0.0', name: 'p', dir: 'node_modules/.pnpm/p@1.0.0/node_modules/p', files: nested(), manifest: { name: 'p', version: '1.0.0' }, pkg: { patchHash: 'h' } }
    const patches = new Map([['h', { text: deletion('a/b/c.js'), path: 'patches/p.patch' }]])
    const composed = (major) => compose(node, patches, { targets: new Set(), executable: new Set() }, { major })
    const eleven = composed(11)
    const twelve = composed(12)
    assert.deepEqual(directories(eleven), ['a', 'a/b'])
    assert.deepEqual(directories(twelve), [])
    assert.equal(composed(11), eleven)
    assert.equal(composed(12), twelve)
    assert.notEqual(compose({ ...node, files: nested() }, patches, { targets: new Set(), executable: new Set() }, { major: 12 }), twelve)
    // pnpm 10 before 10.2.1 drops them from its side-effects cache too.
    const early = compose(node, patches, { targets: new Set(), executable: new Set() }, { major: 10, keepsEmptied: false })
    assert.deepEqual(directories(early), [])
    assert.equal(early, twelve)
  })

  it('refuses a patch that sets a mode where pnpm 12 before 12.11 does not: a mode change, or an executable created', () => {
    const node = { key: 'p@1.0.0', name: 'p', dir: 'node_modules/.pnpm/p@1.0.0/node_modules/p', files: pkg(), manifest: { name: 'p', version: '1.0.0' }, pkg: { patchHash: 'h' } }
    const composed = (patch, modes) => compose(node, new Map([['h', { text: patch, path: 'patches/p.patch' }]]), { targets: new Set(), executable: new Set() }, { major: 12, modes })
    const change = 'diff --git a/lib/x.js b/lib/x.js\nold mode 100644\nnew mode 100755\n'
    assert.equal(composed(change, true).get('lib/x.js').mode, 0o755)
    for (const patch of [change, CREATE]) assert.throws(() => composed(patch, false), /^DeptreeError: "p@1\.0\.0": the patch "patches\/p\.patch" sets a file's mode, which pnpm 12 before 12\.11 does not, which is not supported$/u)
    assert.equal(composed(CREATE.replace('100755', '100644'), false).get('new.js').mode, 0o644)
  })

  it('refuses a rename where pnpm 12 before 12.15 fails one', () => {
    const node = { key: 'p@1.0.0', name: 'p', dir: 'node_modules/.pnpm/p@1.0.0/node_modules/p', files: pkg(), manifest: { name: 'p', version: '1.0.0' }, pkg: { patchHash: 'h' } }
    const composed = (renames) => compose(node, new Map([['h', { text: MOVE, path: 'patches/p.patch' }]]), { targets: new Set(), executable: new Set() }, { major: 12, renames })
    assert.equal(text(composed(true), 'docs/gone b.js'), 'a\nb\n')
    assert.throws(() => composed(false), /^DeptreeError: "p@1\.0\.0": the patch "patches\/p\.patch" renames a file, which pnpm 12 before 12\.15 fails, which is not supported$/u)
  })
})
