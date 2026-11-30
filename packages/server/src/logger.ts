import { type DestinationStream, pino } from 'pino'

/** Every value under these paths is logged as `[redacted]`. */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  '*.password',
  '*.current_password',
  '*.new_password',
  '*.token',
  '*.access_token',
  '*.device_code',
  '*.authorization',
  // provider API keys (embedding-providers.md section 9.4)
  '*.secret',
  '*.api_key',
  '*.apiKey',
  '*.secret_enc',
  '*.config.secret',
]

/** JSON to stdout, secrets redacted, never request bodies (deployment.md section 5). */
export function createLogger(level: string, destination?: DestinationStream) {
  const options = { level, redact: { paths: REDACT_PATHS, censor: '[redacted]' } }
  return destination ? pino(options, destination) : pino(options)
}
