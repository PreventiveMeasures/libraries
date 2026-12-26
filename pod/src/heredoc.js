// ActiveSupport's String#strip_heredoc: the least indentation of a line that is not blank, off each line. Ruby's `^`
// is after a line feed alone, and its `\S` any character that is not a space of ASCII.
export function stripHeredoc(text) {
  const [least = ''] = [...text.matchAll(/(?<![^\n])[ \t]*(?=[^ \t\n\v\f\r])/gu)].map((match) => match[0]).sort()
  return least === '' ? text : text.replaceAll(new RegExp(`(?<![^\\n])${least}`, 'gu'), '')
}
