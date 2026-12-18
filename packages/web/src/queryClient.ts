import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query'
import { ApiError } from './api/client'
import { qk } from './api/keys'

export interface QueryClientOptions {
  /**
   * Called when any query or mutation answers 401 `unauthenticated` (the session ended). main.tsx sends the
   * user to `/login?next=…` and clears the cache. The `['me']` query is excluded: the route guard handles it.
   */
  onUnauthenticated?: () => void
}

const STARTING_RETRIES = 24 // 2 minutes at 5 s

/** Defaults of docs/design/web-ui.md §3. */
export function createQueryClient(opts: QueryClientOptions = {}): QueryClient {
  const onError = (err: unknown, key?: readonly unknown[]) => {
    if (!(err instanceof ApiError)) return
    // the instance policy now wants 2FA from this user (it changed while the page was open): `GET /me` carries
    // `two_factor.setup_required`, and the route guard then shows only the setup page (two-factor.md section 9)
    if (err.code === 'two_factor_setup_required') void client.invalidateQueries({ queryKey: qk.me() })
    if (err.code !== 'unauthenticated') return
    if (key && key[0] === qk.me()[0]) return
    opts.onUnauthenticated?.()
  }
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError: (err, query) => onError(err, query.queryKey) }),
    mutationCache: new MutationCache({ onError: (err) => onError(err) }),
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        gcTime: 5 * 60_000,
        refetchOnWindowFocus: true,
        // 4xx: never; 503 `starting`: every 5 s for a while; network errors and other 5xx: once
        retry: (count, err) => {
          if (!(err instanceof ApiError)) return count < 1
          if (err.code === 'starting') return count < STARTING_RETRIES
          if (err.status >= 400 && err.status < 500) return false
          return count < 1
        },
        retryDelay: (count, err) =>
          err instanceof ApiError && err.code === 'starting' ? 5_000 : Math.min(1_000 * 2 ** count, 10_000),
      },
      mutations: { retry: false },
    },
  })
  return client
}
