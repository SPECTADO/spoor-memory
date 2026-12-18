// Part of `pnpm lint`: no tracked text file may contain a raw invisible or direction-changing character
// (zero-width, BOM, bidirectional controls). Write them as `\u` escapes so a review shows what the code
// really contains (CHANGELOG 0.12.1); static scanners flag raw ones as hidden content.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/u

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }) // NOSONAR javascript:S4036: dev tool that must run the git the user installed
  .split('\0')
  .filter(Boolean)

const hits = []
for (const file of files) {
  let buf
  try {
    buf = readFileSync(file)
  } catch {
    continue // listed by git but gone from the working tree
  }
  if (buf.includes(0)) continue // binary
  const lines = buf.toString('utf8').split('\n')
  lines.forEach((line, i) => {
    const m = INVISIBLE.exec(line)
    if (m) {
      const code = m[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')
      hits.push(`${file}:${i + 1}: raw U+${code}, write it as \\u${code}`)
    }
  })
}

if (hits.length > 0) {
  console.error(hits.join('\n'))
  process.exit(1)
}
