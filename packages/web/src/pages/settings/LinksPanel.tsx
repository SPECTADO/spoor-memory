/**
 * Project links (0.11, web-ui.md §8, project-links.md): the projects this one reads (outgoing, with status), the
 * requests and grants to this project as a provider (incoming: Approve/Reject, write mode, service tokens, Revoke),
 * and the request form. A link is one-way: the provider lets the consumer read it. This slice grants no read access.
 */
import { isValidProjectSlug, providerOfTag } from '@spoor/shared'
import { type FormEvent, useState } from 'react'
import {
  useDecideLink,
  useJudgeStatus,
  useLinks,
  useLinkTokens,
  usePatchProject,
  useProject,
  useRequestLink,
  useRevokeLink,
  useSetLinkToken,
  useSetLinkWriteMode,
} from '../../api/hooks'
import type { LinkJson, LinkWriteMode } from '../../api/types'
import { dateTime } from '../../lib/format'
import {
  Alert,
  Badge,
  type BadgeTone,
  Button,
  Checkbox,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Input,
  Select,
  SkeletonRows,
  Table,
  TBody,
  Td,
  THead,
  Th,
  Tr,
  useToast,
} from '../../ui'

const STATUS_TONE: Record<LinkJson['status'], BadgeTone> = {
  pending: 'warning',
  active: 'success',
  revoked: 'neutral',
}

const WRITE_OPTIONS: { value: LinkWriteMode; label: string }[] = [
  { value: 'none', label: 'Read only' },
  { value: 'propose', label: 'May propose items' },
]

const msg = (e: unknown) => (e instanceof Error ? e.message : 'The change failed.')

export function LinksPanel({ slug }: { slug: string }) {
  const links = useLinks(slug)
  const [revoking, setRevoking] = useState<{ link: LinkJson } | null>(null)
  const revoke = useRevokeLink(slug)
  const toast = useToast()
  const [error, setError] = useState<string | null>(null)

  return (
    <section aria-label="Links">
      <h2 className="text-base font-semibold">Links</h2>
      <p className="mt-1 max-w-2xl text-sm text-muted">
        A link lets one project read another. An admin of the reading project requests it, an admin of the
        project being read approves it. It works in one direction only and is not passed on: if A reads B and
        B reads C, A reads nothing in C.
      </p>
      <div className="mt-4 space-y-8">
        {error && <Alert tone="danger">{error}</Alert>}
        <RequestForm slug={slug} />
        {links.data && <ScanSetting slug={slug} outgoing={links.data.outgoing} />}
        {links.isPending ? (
          <SkeletonRows rows={3} />
        ) : links.isError ? (
          <ErrorState error={links.error} onRetry={() => links.refetch()} />
        ) : (
          <>
            <Outgoing links={links.data.outgoing} onRevoke={(link) => setRevoking({ link })} />
            <Incoming
              slug={slug}
              links={links.data.incoming}
              onError={setError}
              onRevoke={(link) => setRevoking({ link })}
            />
          </>
        )}
      </div>
      <ConfirmDialog
        open={revoking !== null}
        onClose={() => setRevoking(null)}
        title={revokeTitle(revoking?.link)}
        confirmLabel={revoking?.link.status === 'pending' ? 'Withdraw request' : 'Revoke link'}
        danger
        onConfirm={() => {
          const l = revoking?.link
          if (!l) return
          setRevoking(null)
          setError(null)
          revoke.mutate(l.id, {
            onSuccess: () => toast.success('Link revoked.'),
            onError: (e) => setError(msg(e)),
          })
        }}
      >
        {revoking?.link.status === 'pending'
          ? 'The request is closed. A new one can be made later.'
          : `${revoking?.link.consumer.slug} stops reading ${revoking?.link.provider.slug} on its next request. The link stays in the list as revoked.`}
      </ConfirmDialog>
    </section>
  )
}

function revokeTitle(link: LinkJson | undefined) {
  if (!link) return ''
  if (link.status === 'pending') return `Withdraw the request ${link.consumer.slug} to ${link.provider.slug}?`
  return `Revoke ${link.consumer.slug} reading ${link.provider.slug}?`
}

function RequestForm({ slug }: { slug: string }) {
  const request = useRequestLink(slug)
  const toast = useToast()
  const own = useProject(slug)
  const [provider, setProvider] = useState('')
  const [ack, setAck] = useState(false)
  const [sent, setSent] = useState<string | null>(null)
  const target = provider.trim()
  const valid = isValidProjectSlug(target) && target !== slug
  // A 404 here is "not found or not yours to see": the form never tells the two apart
  const preview = useProject(valid ? target : undefined)
  const ownProvider = own.data ? providerOfTag(own.data.embedding.model) : null
  const theirProvider = preview.data ? providerOfTag(preview.data.embedding.model) : null
  const differs = preview.data !== undefined && ownProvider !== theirProvider
  const unknown = valid && !preview.isPending && preview.data === undefined

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!valid || (differs && !ack)) return
    setSent(null)
    request.mutate(
      { provider: target, embedding_egress_ack: ack },
      {
        onSuccess: (r) => {
          setSent(target)
          setProvider('')
          setAck(false)
          toast.success(r.link ? 'Link requested.' : 'Request sent.')
        },
      },
    )
  }

  return (
    <form onSubmit={submit} className="space-y-3" aria-label="Request a link">
      <div className="flex flex-wrap items-end gap-2">
        <Input
          className="min-w-56 flex-1"
          label="Request a link to the project"
          hint="The slug of the project you want to read. Its admin must approve."
          value={provider}
          onChange={(e) => {
            setProvider(e.target.value)
            setAck(false)
          }}
          autoComplete="off"
        />
        <Button
          type="submit"
          variant="primary"
          disabled={!valid || (differs && !ack)}
          loading={request.isPending}
        >
          Request link
        </Button>
      </div>
      {differs && preview.data && (
        <Alert tone="warning">
          <p>
            {preview.data.name} uses a different embedding provider ({theirProvider ?? 'unknown'}) than this
            project ({ownProvider ?? 'unknown'}). Searching it from here sends the text of your queries to{' '}
            {theirProvider ?? 'that provider'}.
          </p>
          <Checkbox
            className="mt-2"
            label={`I accept that queries of ${slug} go to the embedding provider of ${preview.data.slug}`}
            checked={ack}
            onChange={(e) => setAck(e.target.checked)}
          />
        </Alert>
      )}
      {unknown && (
        <>
          <p className="text-sm text-muted">
            The embedding provider of this project is not shown to you. If it differs from yours, searches
            from here are sent to it; tick the box to allow that. Without it the project stays out of default
            searches.
          </p>
          <Checkbox
            label="Allow my queries to reach its embedding provider"
            checked={ack}
            onChange={(e) => setAck(e.target.checked)}
          />
        </>
      )}
      {request.error && <Alert tone="danger">{request.error.message}</Alert>}
      {sent && (
        <Alert tone="info">
          Request for {sent} sent. If that project exists, its admins can now approve it; it appears in the
          list below once they do.
        </Alert>
      )}
    </form>
  )
}

/**
 * `links.scan.enabled` (0.11, project-links.md section 10): the scan looks for related items between this project and
 * the ones it reads and files them under "Suggested links (other projects)" in the review queue. It compares
 * embeddings only; a link whose two projects use different embedding models is skipped, which is said here.
 */
function ScanSetting({ slug, outgoing }: { slug: string; outgoing: LinkJson[] }) {
  const project = useProject(slug)
  const patch = usePatchProject(slug)
  const toast = useToast()
  if (!project.data) return null
  const enabled = project.data.settings.links?.scan.enabled ?? true
  const judgeOn = project.data.settings.links?.scan.judge ?? false
  const differ = outgoing.filter((l) => l.status === 'active' && l.models_differ === true)
  return (
    <section aria-label="Link scan">
      <h3 className="text-sm font-semibold">Suggested links</h3>
      <Checkbox
        label="Scan linked projects for related items"
        hint="Every 15 minutes the server compares the embeddings of this project's items with those of the projects it reads and suggests links in the review queue. No item text leaves the server. Each suggestion needs an editor to accept it."
        checked={enabled}
        disabled={patch.isPending}
        onChange={(e) =>
          patch.mutate(
            { settings: { links: { scan: { enabled: e.target.checked } } } },
            {
              onSuccess: () => toast.success('Link scan setting saved.'),
              onError: (err) => toast.error(err),
            },
          )
        }
      />
      <JudgeSetting
        on={judgeOn}
        pending={patch.isPending}
        onChange={(v) =>
          patch.mutate(
            { settings: { links: { scan: { judge: v } } } },
            {
              onSuccess: () => toast.success('AI judge setting saved.'),
              onError: (err) => toast.error(err),
            },
          )
        }
      />
      {differ.length > 0 && (
        <p className="mt-2 text-xs text-muted">
          Models differ: {differ.map((l) => l.provider.slug).join(', ')} use{differ.length === 1 ? 's' : ''} a
          different embedding model than this project, so the scan skips{' '}
          {differ.length === 1 ? 'that link' : 'those links'}. Embeddings of two models cannot be compared.
        </p>
      )}
    </section>
  )
}

/**
 * `links.scan.judge` (project-links.md section 11): item text of this project may be sent to the instance's AI judge. The
 * switch is disabled until an instance admin has enabled a provider, and says where the text would go.
 */
function JudgeSetting({
  on,
  pending,
  onChange,
}: {
  on: boolean
  pending: boolean
  onChange: (v: boolean) => void
}) {
  const status = useJudgeStatus()
  const d = status.data?.destination
  const available = status.data?.available === true
  let hint: string
  if (!status.data) hint = 'Checking whether an AI judge is set up.'
  else if (!available)
    hint = 'No AI judge is set up. An instance admin can add a provider under Instance, AI judge.'
  else if (d?.local) {
    hint = `A model judges the best candidate pairs and gives a reason. Item text of this project is sent to ${d.kind} at ${d.host}, which is on this instance's own network and does not leave it. Both projects of a pair must switch this on. A person still accepts every link.`
  } else {
    hint = `A model judges the best candidate pairs and gives a reason. Item text of this project is sent to ${d?.kind ?? 'the provider'} at ${d?.host ?? ''}, outside this instance. Both projects of a pair must switch this on. A person still accepts every link.`
  }
  return (
    <div className="mt-3">
      <Checkbox
        label="Let an AI judge rate candidate links"
        hint={hint}
        checked={on}
        disabled={pending || (!available && !on)}
        onChange={(e) => onChange(e.target.checked)}
      />
      {on && status.data && !available && (
        <p className="mt-1 text-xs text-muted">
          This is on, but no AI judge is enabled at the moment, so nothing is sent.
        </p>
      )}
    </div>
  )
}

function Outgoing({ links, onRevoke }: { links: LinkJson[]; onRevoke: (l: LinkJson) => void }) {
  return (
    <section aria-label="Projects this project reads">
      <h3 className="text-sm font-semibold">Projects this project reads</h3>
      {links.length === 0 ? (
        <EmptyState title="No outgoing links.">Request a link above to read another project.</EmptyState>
      ) : (
        <Table caption="Outgoing links">
          <THead>
            <tr>
              <Th>Project</Th>
              <Th>Status</Th>
              <Th>Embedding</Th>
              <Th>Requested</Th>
              <Th>
                <span className="sr-only">Actions</span>
              </Th>
            </tr>
          </THead>
          <TBody>
            {links.map((l) => (
              <Tr key={l.id}>
                <Td>
                  <div className="font-medium">{l.provider.name}</div>
                  <div className="text-xs text-muted">{l.provider.slug}</div>
                </Td>
                <Td>
                  <Badge tone={STATUS_TONE[l.status]}>{l.status}</Badge>
                  {l.status === 'active' && l.write_mode === 'propose' && (
                    <Badge tone="accent" className="ml-1">
                      proposals
                    </Badge>
                  )}
                </Td>
                <Td>{l.embedding_egress_ack ? 'Queries may go to its provider' : 'Own provider only'}</Td>
                <Td className="whitespace-nowrap">{dateTime(l.created_at)}</Td>
                <Td>
                  {l.status !== 'revoked' && (
                    <Button size="sm" variant="danger" onClick={() => onRevoke(l)}>
                      {l.status === 'pending' ? 'Withdraw' : 'Revoke'}
                      <span className="sr-only"> link to {l.provider.slug}</span>
                    </Button>
                  )}
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      )}
    </section>
  )
}

function Incoming({
  slug,
  links,
  onRevoke,
  onError,
}: {
  slug: string
  links: LinkJson[]
  onRevoke: (l: LinkJson) => void
  onError: (m: string | null) => void
}) {
  const decide = useDecideLink(slug)
  const setMode = useSetLinkWriteMode(slug)
  const toast = useToast()
  return (
    <section aria-label="Projects that read this project">
      <h3 className="text-sm font-semibold">Projects that read this project</h3>
      {links.length === 0 ? (
        <EmptyState title="No incoming links.">Requests from other projects show up here.</EmptyState>
      ) : (
        <Table caption="Incoming links">
          <THead>
            <tr>
              <Th>Project</Th>
              <Th>Status</Th>
              <Th>Write mode</Th>
              <Th>Requested</Th>
              <Th>
                <span className="sr-only">Actions</span>
              </Th>
            </tr>
          </THead>
          <TBody>
            {links.map((l) => (
              <Tr key={l.id}>
                <Td className="min-w-48">
                  <div className="font-medium">{l.consumer.name}</div>
                  <div className="text-xs text-muted">
                    {l.consumer.slug}
                    {l.requested_by ? ` · requested by ${l.requested_by}` : ''}
                  </div>
                  {l.status === 'active' && <ServiceTokens slug={slug} link={l} />}
                </Td>
                <Td>
                  <Badge tone={STATUS_TONE[l.status]}>{l.status}</Badge>
                </Td>
                <Td>
                  {l.status === 'revoked' ? (
                    <span className="text-muted">-</span>
                  ) : (
                    <Select
                      label={`Write mode for ${l.consumer.slug}`}
                      hideLabel
                      value={l.write_mode}
                      options={WRITE_OPTIONS}
                      inputClassName="w-48"
                      onChange={(e) => {
                        onError(null)
                        setMode.mutate(
                          { id: l.id, write_mode: e.target.value as LinkWriteMode },
                          { onError: (err) => onError(msg(err)) },
                        )
                      }}
                    />
                  )}
                </Td>
                <Td className="whitespace-nowrap">{dateTime(l.created_at)}</Td>
                <Td>
                  <div className="flex gap-2">
                    {l.status === 'pending' && (
                      <>
                        <Button
                          size="sm"
                          variant="primary"
                          onClick={() => {
                            onError(null)
                            decide.mutate(
                              { id: l.id, how: 'approve' },
                              {
                                onSuccess: () =>
                                  toast.success(`${l.consumer.slug} may now read this project.`),
                                onError: (err) => onError(msg(err)),
                              },
                            )
                          }}
                        >
                          Approve
                          <span className="sr-only"> request of {l.consumer.slug}</span>
                        </Button>
                        <Button
                          size="sm"
                          onClick={() => {
                            onError(null)
                            decide.mutate(
                              { id: l.id, how: 'reject' },
                              { onError: (err) => onError(msg(err)) },
                            )
                          }}
                        >
                          Reject
                          <span className="sr-only"> request of {l.consumer.slug}</span>
                        </Button>
                      </>
                    )}
                    {l.status === 'active' && (
                      <Button size="sm" variant="danger" onClick={() => onRevoke(l)}>
                        Revoke
                        <span className="sr-only"> link of {l.consumer.slug}</span>
                      </Button>
                    )}
                  </div>
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      )}
    </section>
  )
}

/** The consumer's service tokens this project's admin may approve for the link (a user token needs no approval). */
function ServiceTokens({ slug, link }: { slug: string; link: LinkJson }) {
  const [open, setOpen] = useState(false)
  const tokens = useLinkTokens(slug, link.id, open)
  const set = useSetLinkToken(slug, link.id)
  return (
    <div className="mt-2">
      <Button size="sm" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        Service tokens
        <span className="sr-only"> of {link.consumer.slug}</span>
      </Button>
      {open && (
        <div className="mt-2 space-y-2 text-sm">
          <p className="text-muted">
            Members of {link.consumer.slug} read through a user token only while they are also members here. A
            service token reads only when you approve it.
          </p>
          {tokens.isPending ? (
            <SkeletonRows rows={2} />
          ) : tokens.isError ? (
            <ErrorState error={tokens.error} onRetry={() => tokens.refetch()} />
          ) : (
            <ul className="space-y-1">
              {tokens.data.approved.map((t) => (
                <li key={t.id} className="flex items-center gap-2">
                  <Badge tone="success">approved</Badge>
                  <span>
                    {t.name}{' '}
                    <span className="text-xs text-muted">
                      ({t.prefix}, {t.role})
                    </span>
                  </span>
                  <Button
                    size="sm"
                    onClick={() => set.mutate({ tokenId: t.id, approve: false })}
                    disabled={set.isPending}
                  >
                    Remove
                    <span className="sr-only"> approval of {t.name}</span>
                  </Button>
                </li>
              ))}
              {tokens.data.available.map((t) => (
                <li key={t.id} className="flex items-center gap-2">
                  <span>
                    {t.name}{' '}
                    <span className="text-xs text-muted">
                      ({t.prefix}, {t.role})
                    </span>
                  </span>
                  <Button
                    size="sm"
                    onClick={() => set.mutate({ tokenId: t.id, approve: true })}
                    disabled={set.isPending}
                  >
                    Approve
                    <span className="sr-only"> token {t.name}</span>
                  </Button>
                </li>
              ))}
              {tokens.data.approved.length + tokens.data.available.length === 0 && (
                <li className="text-muted">{link.consumer.slug} has no service tokens.</li>
              )}
            </ul>
          )}
          {set.error && <Alert tone="danger">{set.error.message}</Alert>}
        </div>
      )}
    </div>
  )
}
