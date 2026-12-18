// `node dist/reset-two-factor.js <email>`: removes the 2FA of a locked-out user (src/modules/auth/reset-command.ts).
import { resetTwoFactorCommand } from './modules/auth/reset-command.js'

process.exitCode = await resetTwoFactorCommand(process.argv.slice(2), process.env)
