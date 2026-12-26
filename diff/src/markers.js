// Records read for parsing carry their terminator and lines split for display do not, so either matches.
// None takes a CR before the newline. diff ends its markers with a bare one, so a patch whose markers end in CRLF was
// converted whole, and a CR before a line's newline in it may be the line's or the conversion's: the same converted
// patch adds `one\n` to a file and `one\r\n` to another, and nothing in it says which. Such a patch is not read.
// A CR or a U+2028 inside a name is the name's own, and `.` takes neither.
export const UNIFIED_HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: ?([^\n]*))?(?<!\r)\n?$/u
export const CONTEXT_FENCE = /^\*{15,}(?: ([^\n]*))?(?<!\r)\n?$/u
export const CONTEXT_OLD = /^\*{3} (\d+)(?:,(\d+))? \*{4}\n?$/u
export const CONTEXT_NEW = /^--- (\d+)(?:,(\d+))? ----\n?$/u
export const NORMAL_COMMAND = /^(\d+)(?:,(\d+))?([acd])(\d+)(?:,(\d+))?[ \t]*\n?$/u

// A row of stars or a word such as `1a2` is found in prose too, so either opens a hunk only above a line one
// goes on with, as patch has it. diff -T puts a tab after a `<` or `>`.
const OPENERS = {
  context: [CONTEXT_FENCE, /^\*{3} /u],
  unified: [UNIFIED_HUNK],
  normal: [NORMAL_COMMAND, /^[<>](?:[ \t]|\n?$)/u],
}
export const opensHunk = (format, lines, i) => OPENERS[format].every((pattern, n) => pattern.test(lines[i + n] ?? ''))
