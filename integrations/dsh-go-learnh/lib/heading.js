// Presentation only. The source stays intact for hashing, matching and tutoring.
// Treat a short, standalone Markdown heading as the question's original title.
// Leave code, single '#' comments and body text alone.
export function questionParts(prompt) {
  const match = /^ {0,3}#{2,6}[ \t]+([^\n]{1,128})\n[ \t]*\n+([^\s][\s\S]*)$/u.exec(prompt)
  if (!match || !match[1].trim()) return { heading: '', stem: prompt }
  return { heading: match[1].trim().replace(/^\*\*([^*]+)\*\*$/u, '$1'), stem: match[2] }
}
