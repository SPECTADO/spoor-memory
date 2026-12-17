import { useMemo } from 'react'
import { encode } from 'uqr'

/** Quiet zone around the code, in modules (the QR standard asks for 4; readers cope with less). */
const QUIET = 4

/**
 * A QR code as inline SVG elements: React builds the nodes, so there is no `dangerouslySetInnerHTML` and the page's
 * CSP needs nothing extra. Always black on white, also in the dark theme: scanners expect dark modules on a light ground.
 * One `<path>` holds every horizontal run of dark modules of a row.
 */
export function QrCode({ text, label, className }: { text: string; label: string; className?: string }) {
  const { size, path } = useMemo(() => {
    const { data, size } = encode(text, { ecc: 'M', border: 0 })
    let d = ''
    data.forEach((row, y) => {
      for (let x = 0; x < size; x++) {
        if (!row[x]) continue
        let end = x
        while (row[end + 1]) end++
        d += `M${x + QUIET} ${y + QUIET}h${end - x + 1}v1h-${end - x + 1}z`
        x = end
      }
    })
    return { size, path: d }
  }, [text])
  const full = size + 2 * QUIET
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${full} ${full}`}
      shapeRendering="crispEdges"
      className={className}
    >
      <rect width={full} height={full} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  )
}
