// ActiveSupport's String#strip_heredoc. Ruby's `\S` takes a space that is not of ASCII, as U+3000.
export function stripHeredoc(text) {
  const lines = text.split('\n')
  const [least = ''] = lines.flatMap((line) => /^[ \t]*(?=[^ \t\v\f\r])/u.exec(line) ?? []).sort()
  return lines.map((line) => (line.startsWith(least) ? line.slice(least.length) : line)).join('\n')
}
