/**
 * `/admin/embedding` (instance admin; embedding-providers.md section 11.1): embedding providers and models, the
 * chunks that fail to embed, and the Ollama pulls, as three `?tab=` tabs. The config is not polled; writes and
 * the open-pulls poll refresh it.
 */
import { ApiError } from '../../api/client'
import { useEmbeddingConfig, useOpenPulls } from '../../api/hooks'
import {
  Button,
  EmptyState,
  ErrorState,
  PageHeader,
  SkeletonRows,
  type TabItem,
  Tabs,
  useTabParam,
} from '../../ui'
import { FailuresTab } from './embedding/FailuresTab'
import { ProvidersTab } from './embedding/ProvidersTab'
import { PullsTab } from './embedding/PullsTab'

const TAB_KEYS = ['providers', 'failures', 'pulls'] as const
type TabKey = (typeof TAB_KEYS)[number]

export function EmbeddingAdminPage() {
  const tab = useTabParam(TAB_KEYS, 'providers')
  const config = useEmbeddingConfig()
  const open = useOpenPulls(config.isSuccess)
  const models = config.data?.models ?? []
  const parked = models.reduce((n, m) => n + (m.health?.parked ?? 0), 0)
  const pulling = open.data?.items.length ?? 0
  const tabs: TabItem<TabKey>[] = [
    { key: 'providers', label: 'Providers' },
    { key: 'failures', label: 'Failures', count: parked > 0 ? parked : undefined },
    { key: 'pulls', label: 'Pulls', count: pulling > 0 ? pulling : undefined },
  ]
  const unavailable = config.error instanceof ApiError && config.error.code === 'not_implemented'

  return (
    <section>
      <PageHeader
        title="Embedding"
        description="The providers and models that embed item text for search, and what fails."
        actions={
          <Button onClick={() => config.refetch()} loading={config.isFetching && !config.isPending}>
            Refresh
          </Button>
        }
      />
      {config.isPending ? (
        <SkeletonRows rows={5} />
      ) : unavailable ? (
        <EmptyState title="Embedding configuration is not available on this server">
          This server runs a fixed embedding model; providers and models cannot be changed here.
        </EmptyState>
      ) : config.isError ? (
        <ErrorState error={config.error} onRetry={() => config.refetch()} />
      ) : (
        <>
          <Tabs label="Embedding sections" tabs={tabs} current={tab} />
          {tab === 'providers' && <ProvidersTab config={config.data} />}
          {tab === 'failures' && <FailuresTab models={config.data.models} />}
          {tab === 'pulls' && <PullsTab providers={config.data.providers} />}
        </>
      )}
    </section>
  )
}
