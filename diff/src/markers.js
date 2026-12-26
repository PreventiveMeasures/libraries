// Records read for parsing carry their terminator and lines split for display do not, so either matches.
// None takes a CR before the newline. diff ends its markers with a bare one, so a patch whose markers end in CRLF was
// converted whole, and a CR before a line's newline in it may be the line's or the conversion's: the same converted
// patch adds `one\n` to a file and `one\r\n` to another, and nothing in it says which. Such a patch is not read.
export const UNIFIED_HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: ?(.*?))?\n?$/u
export const CONTEXT_FENCE = /^\*{15,}(?: (.*?))?\n?$/u
export const CONTEXT_OLD = /^\*{3} (\d+)(?:,(\d+))? \*{4}\n?$/u
export const CONTEXT_NEW = /^--- (\d+)(?:,(\d+))? ----\n?$/u
export const NORMAL_COMMAND = /^(\d+)(?:,(\d+))?([acd])(\d+)(?:,(\d+))?[ \t]*\n?$/u

// Context diffs carry `---` headers too, so the fence is looked for first
export const MARKERS = [['context', CONTEXT_FENCE], ['unified', UNIFIED_HUNK], ['normal', NORMAL_COMMAND]]
