/**
 * The frozen query set of the recall eval. `relevant` maps corpus keys (corpus.ts) to a grade:
 * 3 = answers the query, 2 = a good second source, 1 = mentions it. A negative query has no relevant item.
 *
 * Categories:
 * - exact: an identifier, config key, version or file name that appears verbatim in the target.
 * - paraphrase: English, shares (almost) no words with the target.
 * - czech: Czech query for a Czech item; `czech-ascii` is the same without diacritics.
 * - cross-language: the query and the target are in different languages.
 * - error-code: an error or status code, alone or with a short phrase.
 * - path: a file or directory path.
 * - negative: the memory holds nothing about it. The prompt-recall path must return nothing.
 *
 * Add a query: see docs/design/search-and-digest.md, "Recall eval". Never edit a label to make a number better.
 */
import type { Grade } from './metrics.js'

export const CATEGORIES = [
  'exact',
  'paraphrase',
  'czech',
  'czech-ascii',
  'cross-language',
  'error-code',
  'path',
  'negative',
] as const
export type Category = (typeof CATEGORIES)[number]

export interface EvalQuery {
  id: string
  category: Category
  query: string
  relevant: Record<string, Grade>
}

const q = (
  id: string,
  category: Category,
  query: string,
  relevant: Record<string, Grade> = {},
): EvalQuery => ({
  id,
  category,
  query,
  relevant,
})

export const QUERIES: EvalQuery[] = [
  // exact identifier, config key, version
  q('ex-01', 'exact', 'AUTH_TOKEN_TTL_SECONDS', { 'auth-ttl': 3, 'cfg-env': 1 }),
  q('ex-02', 'exact', 'FEATURE_NEW_PRICING', { 'cfg-flag': 3, 'cfg-env': 1 }),
  q('ex-03', 'exact', 'PAYGATE_WEBHOOK_SECRET', { 'pay-webhook': 3, 'cfg-env': 1 }),
  q('ex-04', 'exact', 'DB_POOL_MAX', { 'db-pool': 3, 'cfg-env': 1 }),
  q('ex-05', 'exact', 'pgvector 0.8.0', { 'db-pgver': 3 }),
  q('ex-06', 'exact', 'node:22.11-slim', { 'deploy-node': 3 }),
  q('ex-07', 'exact', 'pnpm-store-v3', { 'ci-cache': 3 }),
  q('ex-08', 'exact', 'DB_STATEMENT_TIMEOUT_MS', { 'db-57014': 3, 'cfg-env': 1 }),
  q('ex-09', 'exact', 'redirect_uri_mismatch', { 'auth-oauth': 3 }),
  q('ex-10', 'exact', 'shipments_tracking_no_idx', { 'db-index-cs': 3 }),
  q('ex-11', 'exact', 'X-PayGate-Signature', { 'pay-webhook': 3 }),
  q('ex-12', 'exact', 'make rollback TAG', { 'deploy-rollback': 3 }),

  // paraphrase: the words of the query are not the words of the item
  q('pa-01', 'paraphrase', 'how long is a login valid before it needs renewing', { 'auth-ttl': 3 }),
  q('pa-02', 'paraphrase', 'which algorithm do we use to store user passwords', { 'auth-argon': 3 }),
  q('pa-03', 'paraphrase', 'how do we avoid charging a customer twice', {
    'pay-idem': 3,
    'pay-webhook-retry': 1,
  }),
  q('pa-04', 'paraphrase', 'what happens when a background task keeps failing', { 'job-retry': 3 }),
  q('pa-05', 'paraphrase', 'where should API keys and passwords for services be kept', { 'sec-secrets': 3 }),
  q('pa-06', 'paraphrase', 'how many calls can a client make per minute', { 'sec-rate': 3 }),
  q('pa-07', 'paraphrase', 'how do I undo a broken deployment', {
    'deploy-rollback': 3,
    'deploy-prod-cs': 1,
  }),
  q('pa-08', 'paraphrase', 'which library handles fetching and caching of backend data in the browser', {
    'web-query': 3,
  }),
  q('pa-09', 'paraphrase', 'can a parcel go back from delivered to on the way', { 'ship-status': 3 }),
  q('pa-10', 'paraphrase', 'which service turns street addresses into coordinates', { 'ship-geocode': 3 }),
  q('pa-11', 'paraphrase', 'how are prices and amounts represented in the database', {
    'pay-money': 3,
    'pay-money-cs': 2,
  }),
  q('pa-12', 'paraphrase', 'what to do when the payment provider keeps calling us with the same event', {
    'pay-webhook-retry': 3,
    'pay-webhook': 1,
  }),

  // Czech, with diacritics
  q('cs-01', 'czech', 'zámek účtu po neúspěšných přihlášeních', { 'auth-lockout': 3 }),
  q('cs-02', 'czech', 'kdy běží noční export', { 'job-cron-cs': 3 }),
  q('cs-03', 'czech', 'jaký je formát čísla zásilky', { 'ship-tracking-cs': 3, 'doc-glossary-cs': 1 }),
  q('cs-04', 'czech', 'kde jsou překlady a lokalizační soubory', { 'web-i18n-cs': 3 }),
  q('cs-05', 'czech', 'pravidla pro schvalování pull requestů u plateb', { 'proc-review-cs': 3 }),
  q('cs-06', 'czech', 'co dělat při výpadku platební brány', { 'pay-runbook-cs': 3, 'pay-5003': 1 }),
  q('cs-07', 'czech', 'v jaké časové zóně ukládáme datum a čas', { 'time-utc-cs': 3, 'time-prague': 1 }),
  q('cs-08', 'czech', 'kdo zpracovává vrácení peněz zákazníkovi', { 'pay-refund-cs': 3 }),

  // Czech without diacritics
  q('ca-01', 'czech-ascii', 'zamek uctu po neuspesnych prihlasenich', { 'auth-lockout': 3 }),
  q('ca-02', 'czech-ascii', 'postup nasazeni na produkci', { 'deploy-prod-cs': 3 }),
  q('ca-03', 'czech-ascii', 'refundace fronta', { 'pay-refund-cs': 3 }),
  q('ca-04', 'czech-ascii', 'casovy limit pozadavku na API', { 'api-timeout-cs': 3 }),
  q('ca-05', 'czech-ascii', 'kontrola pristupnosti pred mergem', { 'web-a11y-cs': 3 }),
  q('ca-06', 'czech-ascii', 'glosar pojmu zasilka depo svoz', { 'doc-glossary-cs': 3 }),
  q('ca-07', 'czech-ascii', 'jak nahlasit bezpecnostni chybu', { 'sec-report-cs': 3 }),
  q('ca-08', 'czech-ascii', 'logy json request_id', { 'obs-logs-cs': 3 }),

  // cross-language
  q('xl-01', 'cross-language', 'account lockout after failed logins', { 'auth-lockout': 3 }),
  q('xl-02', 'cross-language', 'nightly export schedule', { 'job-cron-cs': 3 }),
  q('xl-03', 'cross-language', 'request timeout of the API', { 'api-timeout-cs': 3 }),
  q('xl-04', 'cross-language', 'jak funguje obnova přístupového tokenu', { 'auth-ttl': 3, 'auth-1002': 1 }),
  q('xl-05', 'cross-language', 'kolik paměti zabírá export velkých souborů', { 'job-heap': 3 }),
  q('xl-06', 'cross-language', 'maximální počet spojení do databáze', { 'db-pool': 3 }),
  q('xl-07', 'cross-language', 'where are shipment photos and delivery receipts stored', {
    'ship-files-cs': 3,
    'doc-glossary-cs': 1,
  }),
  q('xl-08', 'cross-language', 'sazba DPH pro Německo', { 'pay-vat': 3 }),
  q('xl-09', 'cross-language', 'how do I report a security bug', { 'sec-report-cs': 3 }),
  q('xl-10', 'cross-language', 'file watcher limit reached on linux', { 'web-enospc-cs': 3 }),

  // error codes
  q('er-01', 'error-code', '40P01', { 'db-40p01': 3 }),
  q('er-02', 'error-code', 'error 57014', { 'db-57014': 3 }),
  q('er-03', 'error-code', 'PAY_4021', { 'pay-4021': 3, 'doc-errors': 2 }),
  q('er-04', 'error-code', 'PAY_5003 timeout', { 'pay-5003': 3, 'doc-errors': 2, 'pay-runbook-cs': 1 }),
  q('er-05', 'error-code', 'AUTH_1002', { 'auth-1002': 3, 'doc-errors': 2 }),
  q('er-06', 'error-code', 'ECONNREFUSED 127.0.0.1:6379', { 'job-redis-err': 3 }),
  q('er-07', 'error-code', 'ENOSPC', { 'web-enospc-cs': 3 }),
  q('er-08', 'error-code', '413 payload too large', { 'api-413': 3 }),
  q('er-09', 'error-code', 'duplicate key value violates unique constraint shipments_tracking_no_key', {
    'db-23505': 3,
    'doc-errors': 1,
  }),
  q('er-10', 'error-code', 'SHIP_2004', { 'ship-status': 2, 'doc-errors': 3 }),
  q('er-11', 'error-code', 'TS2345 zod', { 'web-zod': 3 }),

  // paths
  q('pt-01', 'path', 'src/shipments/status.ts', { 'ship-status': 3, 'db-40p01': 2 }),
  q('pt-02', 'path', 'src/payments/webhook.ts', { 'pay-webhook': 3 }),
  q('pt-03', 'path', 'apps/web/src/locales/cs.json', { 'web-i18n-cs': 3 }),
  q('pt-04', 'path', 'src/auth/cookies.ts', { 'auth-cookie': 3 }),
  q('pt-05', 'path', 'packages/ui/src/tokens.css', { 'web-css': 3 }),
  q('pt-06', 'path', 'src/jobs/schedule.ts', { 'job-cron-cs': 3 }),
  q('pt-07', 'path', 'drizzle/ migrations', { 'db-migration': 3, 'db-index-cs': 1 }),
  q('pt-08', 'path', 'src/billing/round.ts', { 'pay-money': 3 }),
  q('pt-09', 'path', 'src/auth/refresh.ts', { 'auth-ttl': 3 }),

  // negative: nothing in the memory answers these
  q('ng-01', 'negative', 'kubernetes helm chart values for the ingress'),
  q('ng-02', 'negative', 'how do we handle GDPR data deletion requests'),
  q('ng-03', 'negative', 'renewal of the mobile push certificate for iOS'),
  q('ng-04', 'negative', 'jaký je recept na svíčkovou'),
  q('ng-05', 'negative', 'GraphQL schema stitching'),
  q('ng-06', 'negative', 'kafka consumer lag alert'),
  q('ng-07', 'negative', 'OAuth client for Microsoft Entra ID'),
  q('ng-08', 'negative', 'backup retention policy for the database'),
  q('ng-09', 'negative', 'jak nastavit dvoufázové ověření'),
  q('ng-10', 'negative', 'what is the office wifi password'),
]
