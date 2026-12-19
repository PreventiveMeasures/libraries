// Records read for parsing carry their terminator and lines split for display do not, so either matches.
export const UNIFIED_HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: ?(.*?))?\r?\n?$/u
export const CONTEXT_FENCE = /^\*{15,}(?: (.*?))?\r?\n?$/u
export const CONTEXT_OLD = /^\*{3} (\d+)(?:,(\d+))? \*{4}\r?\n?$/u
export const CONTEXT_NEW = /^--- (\d+)(?:,(\d+))? ----\r?\n?$/u
export const NORMAL_COMMAND = /^(\d+)(?:,(\d+))?([acd])(\d+)(?:,(\d+))?[ \t]*\r?\n?$/u
