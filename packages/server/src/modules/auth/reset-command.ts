/**
 * `node dist/reset-two-factor.js <email>`: the way out for the last instance admin who lost every second factor
 * (docs/design/two-factor.md section 5). It removes that user's 2FA like the admin route does, while the server runs,
 * with an audit row by `system`. It does not migrate.
 *
 * Exit codes: 0 done (also when 2FA was off), 1 no such user or the database is not usable, 2 wrong usage.
 */
import { emailSchema } from '@spoor/shared'
import { ConfigError, loadConfig } from '../../config.js'
import { createDb } from '../../db/client.js'
import { pgError } from '../../lib/db.js'
import { resetTwoFactorByEmail } from './two-factor.js'

const USAGE = 'Usage: node dist/reset-two-factor.js <email>'

export async function resetTwoFactorCommand(
  args: readonly string[],
  env: Record<string, string | undefined>,
  out: { log: (line: string) => void; error: (line: string) => void } = console,
): Promise<0 | 1 | 2> {
  const email = args.length === 1 ? emailSchema.safeParse(args[0]) : null
  if (!email?.success) {
    out.error(USAGE)
    return 2
  }
  let databaseUrl: string
  try {
    databaseUrl = loadConfig(env).DATABASE_URL
  } catch (err) {
    out.error(err instanceof ConfigError ? err.message : 'The configuration cannot be read.')
    return 1
  }
  const { pool, db } = createDb(databaseUrl, 1)
  try {
    const result = await resetTwoFactorByEmail(db, email.data)
    if (result === 'no_user') {
      out.error(`There is no user with the email ${email.data}.`)
      return 1
    }
    out.log(
      result === 'off'
        ? `Two-factor authentication of ${email.data} is already off. Nothing was changed.`
        : `Two-factor authentication of ${email.data} was removed and all sessions were ended. Log in with the password.`,
    )
    return 0
  } catch (err) {
    // never the message of a connection error as it is: it can name the host and the role
    const code = pgError(err)?.code
    out.error(
      code === '42P01'
        ? 'The database has not been migrated to this version yet. Start the server first.'
        : `The database cannot be used${code ? ` (${code})` : ''}. Nothing was changed.`,
    )
    return 1
  } finally {
    await pool.end().catch(() => {})
  }
}
