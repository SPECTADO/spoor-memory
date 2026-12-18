/** Stable API error codes (docs/design/api.md section 0.4) and their HTTP status. */

export const ERROR_STATUS = {
  // 400
  invalid_input: 400,
  invalid_grant: 400,
  authorization_pending: 400,
  slow_down: 400,
  access_denied: 400,
  expired_token: 400,
  unsupported_grant_type: 400,
  revision_required: 400,
  wrong_space: 400,
  /** An embedding provider URL to a link-local or metadata address (0.10, auth-and-security.md). */
  blocked_destination: 400,
  /** A provider key over plain http to a public host without `allow_plain_http` (0.10). */
  plain_http_secret: 400,
  /** A write whose title, body or extras look like they hold a credential (auth-and-security.md section 19). */
  secret_detected: 400,
  /** Two-factor login: the state between two steps is missing, expired or used up; start that flow again. */
  challenge_expired: 400,
  // 401
  unauthenticated: 401,
  invalid_credentials: 401,
  invalid_token: 401,
  /** A wrong or already used TOTP code, recovery code or passkey answer, after the password. */
  invalid_second_factor: 401,
  /** A login with a passkey alone failed; deliberately without the reason. */
  invalid_passkey: 401,
  // 403
  forbidden: 403,
  forbidden_role: 403,
  forbidden_origin: 403,
  read_only_space: 403,
  /** Linked projects (0.11): a `<slug>:<handle>` id of a linked project in a write position. */
  linked_read_only: 403,
  /** Proposals (0.11): the link is readable but its write mode is `none`, so nothing may be proposed through it. */
  link_not_writable: 403,
  token_project_mismatch: 403,
  /** Restore confirmation: wrong password or a phrase / slug that does not match (0.8). */
  confirmation_failed: 403,
  /** `POST /p/:slug/api/live` while the project's `live.enabled` is off (0.9); the reporter pauses for an hour. */
  live_disabled: 403,
  /** The instance policy wants 2FA and the user has none: only the setup routes answer. */
  two_factor_setup_required: 403,
  /** A change of 2FA without a recent re-authentication of this session. */
  reauth_required: 403,
  // 404
  not_found: 404,
  user_not_found: 404,
  /** One-click update without an updater configured (`SPOOR_UPDATER_SECRET` unset; 0.9). */
  not_configured: 404,
  // 409
  revision_conflict: 409,
  slug_taken: 409,
  ambiguous_id: 409,
  pushed_over_spoor_edit: 409,
  already_drafted: 409,
  source_path_taken: 409,
  last_admin: 409,
  promote_required: 409,
  edge_not_editable: 409,
  project_not_empty: 409,
  id_collision: 409,
  already_exists: 409,
  /** The backup has more migrations than this server knows (0.8). */
  backup_too_new: 409,
  /** A full restore while other Spoor app instances are connected to the database (0.8). */
  other_instances: 409,
  /** Backups are not available on this instance (no `SPOOR_BACKUP_DIR`, no pg tools, version mismatch). */
  backups_unavailable: 409,
  /** MCP edit of a repo-mirrored ADR or doc (mcp.md section 7); never raised by REST. */
  mirrored_item: 409,
  /** One-click update: the version asked for is not the newest release the server knows (0.9). */
  stale_version: 409,
  /** One-click update: an update is already running (0.9). */
  update_running: 409,
  /** One-click update: the updater's own checks refused it; `details.reason` says why (0.9). */
  updater_refused: 409,
  /** Embedding config (0.10, embedding-providers.md section 10.2): a field an env variable sets and locks. */
  env_locked: 409,
  /** An embedding model a project, a target or a pin uses; `details.projects` lists them. */
  model_in_use: 409,
  /** The provider's or the instance's default embedding model: choose another default first. */
  default_model: 409,
  /** A built-in provider id (`openai`, `voyage`, `ollama`) for another kind. */
  reserved_id: 409,
  /** Storing a provider key needs `SPOOR_SECRETS_KEY`. */
  secrets_key_missing: 409,
  /** A provider URL or account change needs the key again (or `secret: null`). */
  secret_rebind_required: 409,
  /** An embedding model tag that still has chunks: pick another variant. */
  tag_has_data: 409,
  /** The built-in `local` provider and model cannot be deleted or disabled. */
  builtin: 409,
  /** Project links (0.11): the consumer already has the maximum of active links. */
  link_limit: 409,
  /** Project links (0.11): the link is not in a state this action works on (approve a link that is not pending). */
  link_state: 409,
  /** Proposals (0.11): the link already holds the maximum of pending proposals. */
  proposal_limit: 409,
  /** Proposals (0.11): the proposal is not pending any more (accepted, rejected or expired). */
  proposal_state: 409,
  /** Proposals (0.11): accepting would duplicate an item of the target; `details.handle` names it. */
  proposal_duplicate: 409,
  /** Removing the last factor of a user the instance policy covers. */
  last_factor: 409,
  /** An action that needs 2FA on the own account (new recovery codes, switching the policy on). */
  two_factor_off: 409,
  /** The stored TOTP secret cannot be decrypted (the secrets key is gone); use another method. */
  totp_unavailable: 409,
  /** Passkeys need https with a domain name, or localhost, in `SPOOR_PUBLIC_URL`. */
  passkeys_unavailable: 409,
  /** The user already has the maximum of passkeys. */
  passkey_limit: 409,
  // 413
  payload_too_large: 413,
  zip_limits: 413,
  /** A field over its limit after normalisation (an item body over ITEM_LIMITS.body). */
  too_large: 413,
  // 422
  invalid_archive: 422,
  /** The test embed of a new embedding model failed; `details: {kind, message, dims?}` (0.10). */
  test_failed: 422,
  // 429
  /** Too many live events from one token within a minute (0.9). */
  rate_limited: 429,
  /** Too many wrong second-factor codes of this user; `Retry-After` and `details.retry_after_s`. Passkeys still work. */
  second_factor_locked: 429,
  // 501
  /**
   * A route this server has, but not with this configuration: the embedding admin routes without the database
   * registry, the Ollama pull, probe and accept-digest routes without the Ollama manager (0.10).
   */
  not_implemented: 501,
  // 502
  /** One-click update: the updater service did not answer (0.9). */
  updater_unreachable: 502,
  // 503
  busy: 503,
  too_many_pending: 503,
  starting: 503,
  /** A full restore or a one-click update is running: every route except /healthz and its status (0.8). */
  maintenance: 503,
  /** The database was migrated by a newer Spoor than this image: only /healthz and a help page answer (0.9). */
  schema_newer: 503,
  // 500
  internal: 500,
} as const

export type ErrorCode = keyof typeof ERROR_STATUS

/** Constant map `ErrorCodes.not_found === 'not_found'`. */
export const ErrorCodes = Object.fromEntries(Object.keys(ERROR_STATUS).map((k) => [k, k])) as {
  [K in ErrorCode]: K
}

export function isErrorCode(x: unknown): x is ErrorCode {
  return typeof x === 'string' && Object.hasOwn(ERROR_STATUS, x)
}

/** Flat error body for every non-2xx JSON response. */
export interface ApiErrorBody {
  error: ErrorCode
  request_id: string
  message?: string
  hint?: string
  details?: Record<string, unknown>
}
