import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { renderWithProviders } from '../test/utils'
import { RecoveryCodesDialog } from './RecoveryCodesDialog'

const CODES = ['abcdefghjkmnpqrs', 'ABCD-EFGH-JKMN-PQRT']

describe('RecoveryCodesDialog', () => {
  it('shows every code as XXXX-XXXX-XXXX-XXXX and cannot be left before they are saved', async () => {
    const onClose = vi.fn()
    renderWithProviders(<RecoveryCodesDialog codes={CODES} onClose={onClose} />)
    const dialog = await screen.findByRole('dialog', { name: 'Save your recovery codes' })
    expect(
      within(dialog)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['ABCD-EFGH-JKMN-PQRS', 'ABCD-EFGH-JKMN-PQRT'])
    expect(within(dialog).queryByRole('button', { name: 'Close' })).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Done' })).toBeDisabled()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
    expect(onClose).not.toHaveBeenCalled()
    await userEvent.click(within(dialog).getByLabelText('I saved these codes'))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('copies the codes, one per line', async () => {
    const user = userEvent.setup()
    renderWithProviders(<RecoveryCodesDialog codes={CODES} onClose={() => {}} />)
    await user.click(await screen.findByRole('button', { name: 'Copy' }))
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument()
    expect(await navigator.clipboard.readText()).toBe('ABCD-EFGH-JKMN-PQRS\nABCD-EFGH-JKMN-PQRT')
  })

  it('downloads them as a text file', async () => {
    let blob: Blob | null = null
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: (b: Blob) => {
        blob = b
        return 'blob:codes'
      },
      revokeObjectURL: vi.fn(),
    })
    const downloaded: string[] = []
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloaded.push(this.download)
    })
    renderWithProviders(<RecoveryCodesDialog codes={CODES} onClose={() => {}} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Download as text' }))
    expect(downloaded).toEqual(['spoor-recovery-codes.txt'])
    expect(await (blob as unknown as Blob).text()).toContain('ABCD-EFGH-JKMN-PQRS\nABCD-EFGH-JKMN-PQRT')
    click.mockRestore()
  })

  it('renders nothing while there are no codes', () => {
    renderWithProviders(<RecoveryCodesDialog codes={null} onClose={() => {}} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})
