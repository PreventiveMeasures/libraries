// `text` formatted by oxfmt as a file with `extension`, changing what is written
// no more than layout needs (keys keep their quotes, names their escapes, a comment
// its place after an operator; no arrow parentheses are added, template literals
// stay; a list broken over lines ends in a comma; an object laid out by its width alone, not kept over lines
// where the file breaks one after its `{`; an import's empty braces after its
// default, as TypeScript leaves `import a, { type B }`, dropped where the checks find
// the copy has that import without them; a property written out in full whose value
// is its key's name written as its shorthand, `{ x: x }` as `{ x }`, but for
// `__proto__`), but for what an untyped script (`js`, `mjs`, `cjs`, `jsx`)
// writes as a minifier may write a literal, written as the literal, as TypeScript
// types them otherwise: `!0` and `!1` as `true` and `false`, and a template without
// substitutions on one line, but for a tagged one's text or a statement, as a string
// (`\`div\`` as `"div"`); the copy used only where checks of oxfmt's output, apart
// from oxfmt, find it changes the layout alone:
// - a script's (`js`, `mjs`, `cjs`, `jsx`, `ts`, `mts`, `cts`, `tsx`) syntax tree as
//   oxc parses it, its comments and its text;
// - a style sheet's (`css`) tree as css-tree, an optional peer, parses it, but for
//   the case of what CSS reads in any case and zeros in a number that change neither
//   its value nor its type (`.50` as `0.5`, but not `1.0` as `1`, an integer);
// - JSON's strings and comments as written.
// Otherwise an error: no check for the kind of file (`unsupported`, CSS without
// css-tree), it does not parse (`unformattable`) or would change more
// (`pretty-mismatch`). Rejects only where the optional oxfmt peer is missing.
export function format(text: string, extension: string): Promise<{ code: string } | { error: 'unsupported' | 'unformattable' | 'pretty-mismatch' }>

// The lines of a copy `format()` made that are blank by its layout alone, numbered
// from zero as a diff numbers them (a final newline ending the last line): blanks
// alone on the line, outside a template (a template literal type's too), a string,
// JSX text or a comment, which oxfmt keeps one of wherever the file it formatted
// has one or more. A viewer may leave any of them out of what it draws, a diff
// where two files differ in them alone say. Checked as a copy is: none where the
// copy without them would read otherwise, nor for a kind of file `format()`
// doesn't take (`unsupported`), or a copy that doesn't parse.
export function layoutBlankLines(code: string, extension: string): Promise<number[]>
