import type { ComponentProps } from 'react'
import { Input } from '../ui'

type FieldProps = Omit<ComponentProps<typeof Input>, 'label' | 'value' | 'onChange'> & {
  value: string
  onChange: (value: string) => void
  label?: string
}

/** Six digits from an authenticator app. `123 456` is fine: the server drops the space. */
export function TotpCodeInput({ value, onChange, label = 'Authenticator code', ...rest }: FieldProps) {
  return (
    <Input
      label={label}
      name="totp"
      inputMode="numeric"
      autoComplete="one-time-code"
      maxLength={7}
      placeholder="123456"
      spellCheck={false}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      inputClassName="font-mono tracking-widest"
      {...rest}
    />
  )
}

/** `XXXX-XXXX-XXXX-XXXX`; dashes, spaces and case do not matter. */
export function RecoveryCodeInput({ value, onChange, label = 'Recovery code', ...rest }: FieldProps) {
  return (
    <Input
      label={label}
      name="recovery_code"
      autoComplete="off"
      autoCapitalize="characters"
      maxLength={24}
      placeholder="XXXX-XXXX-XXXX-XXXX"
      spellCheck={false}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      inputClassName="font-mono"
      {...rest}
    />
  )
}
