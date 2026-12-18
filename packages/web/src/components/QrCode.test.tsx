import { render, screen } from '@testing-library/react'
import { encode } from 'uqr'
import { describe, expect, it } from 'vitest'
import { QrCode } from './QrCode'

const URI =
  'otpauth://totp/Spoor:ann%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=Spoor&algorithm=SHA1&digits=6&period=30'

describe('QrCode', () => {
  it('draws the code as inline SVG elements, black on white, with a quiet zone', () => {
    const { container } = render(<QrCode text={URI} label="QR code for your authenticator app" />)
    const svg = screen.getByRole('img', { name: 'QR code for your authenticator app' })
    const { size } = encode(URI, { ecc: 'M', border: 0 })
    expect(svg.tagName.toLowerCase()).toBe('svg')
    expect(svg).toHaveAttribute('viewBox', `0 0 ${size + 8} ${size + 8}`)
    expect(container.querySelector('rect')).toHaveAttribute('fill', '#fff')
    expect(container.querySelector('path')).toHaveAttribute('fill', '#000')
    expect(container.querySelector('script')).toBeNull()
  })

  it('covers every dark module and no light one', () => {
    const { data, size } = encode(URI, { ecc: 'M', border: 0 })
    const { container } = render(<QrCode text={URI} label="qr" />)
    const d = container.querySelector('path')?.getAttribute('d') ?? ''
    // each run is `Mx yhNv1h-Nz`; paint it on a grid and compare
    const painted = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
    for (const m of d.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
      const [x, y, n] = [Number(m[1]) - 4, Number(m[2]) - 4, Number(m[3])]
      for (let i = 0; i < n; i++) (painted[y] as boolean[])[x + i] = true
    }
    expect(painted).toEqual(data)
  })

  it('draws another text differently', () => {
    const a = render(<QrCode text={URI} label="a" />)
      .container.querySelector('path')
      ?.getAttribute('d')
    const b = render(<QrCode text={`${URI}x`} label="b" />)
      .container.querySelector('path')
      ?.getAttribute('d')
    expect(a).not.toBe(b)
  })
})
