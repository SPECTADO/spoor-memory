/**
 * Full stack, no mocks: BRIEF.md definition of done item 4 ("the web UI lists, searches, renders, edits (with
 * history) and administers everything above") plus the browser half of the device login, against the built
 * server and SPA (playwright.config.ts). Also covers the smoke test of web-ui.md §10.
 *
 * Walk: bootstrap admin logs in → creates a project and an invite → the invitee accepts in a second browser
 * context → the admin adds them as a member → memory, decision and doc are written in the editor → search
 * finds all three → the dashboard previews the digest → an edit shows up in the history with a diff → a stale save meets the revision conflict
 * dialog → an item made old in SQL goes stale through the cleanup job and shows in the review queue →
 * Verify clears it → a possible duplicate is marked "Not a duplicate" → a token is shown once → the device page approves a code requested through the public
 * API → the export downloads a zip → it re-imports into a new, empty project from the settings page. Later
 * blocks add the library, skills, live agent sessions and backups.
 */
import { readFileSync } from 'node:fs'
import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test'
import { sql } from './support/db'
import { startEmbedStub } from './support/embed-stub.mjs'
import { ADMIN, BASE_URL } from './support/env'

const SLUG = 'acme'
const DEV = { email: 'dev@example.com', name: 'Dev Eloper', password: 'dev-password-e2e-1' }
// one rare word in all three items, so the search hits exactly them
const WORD = 'zephyrine'

// serial stateful walk on a database created once per run: a retry would rerun from the first test on leftover state
test.describe.configure({ mode: 'serial', retries: 0 })
test.setTimeout(180_000)

let admin: Page
let devContext: BrowserContext
let dev: Page

test.beforeAll(async ({ browser }: { browser: Browser }) => {
  admin = await (await browser.newContext({ baseURL: BASE_URL, acceptDownloads: true })).newPage()
  devContext = await browser.newContext({ baseURL: BASE_URL })
  dev = await devContext.newPage()
})

let stub: Awaited<ReturnType<typeof startEmbedStub>> | undefined

test.afterAll(async () => {
  await admin?.context().close()
  await devContext?.close()
  await stub?.close()
})

/** Type into the CodeMirror editor (web-ui.md §5.1: the smoke test types into `.cm-content`). */
async function typeBody(page: Page, text: string, replace = false) {
  const editor = page.locator('.cm-content')
  await editor.click()
  if (replace) {
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Delete')
  } else {
    await page.keyboard.press('ControlOrMeta+End')
  }
  await page.keyboard.type(text)
}

async function createItem(
  page: Page,
  space: 'memories' | 'decisions' | 'docs',
  title: string,
  body: string,
  slug = SLUG,
): Promise<string> {
  await page.goto(`/projects/${slug}/${space}`)
  const label = { memories: 'New memory', decisions: 'New decision', docs: 'New doc' }[space]
  await page.getByRole('link', { name: label }).click()
  await page.getByLabel('Title').fill(title)
  await typeBody(page, body)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible()
  const handle = decodeURIComponent(page.url().split('/i/')[1] ?? '')
  expect(handle).not.toBe('')
  return handle
}

const handles: Record<'memory' | 'decision' | 'doc', string> = { memory: '', decision: '', doc: '' }
let exportFile = ''
// the secret of the token made in "a new token is shown exactly once"; the live-session test reports with it
let laptopToken = ''

test('the bootstrap admin logs in and sees the project list', async () => {
  await admin.goto('/projects/acme')
  await expect(admin).toHaveURL(/\/login\?next=/)
  await admin.getByLabel('Email').fill(ADMIN.email)
  await admin.getByLabel('Password').fill(ADMIN.password)
  await admin.getByRole('button', { name: 'Log in' }).click()
  // `next` pointed at a project that does not exist yet: Not found, inside the shell
  await expect(admin.getByRole('heading', { name: 'Not found' })).toBeVisible()
  await admin.goto('/projects')
  await expect(admin.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible()
  await expect(admin.getByRole('main').getByText('Shared knowledge').first()).toBeVisible()
})

test('creates a project', async () => {
  await admin.getByRole('button', { name: 'New project' }).first().click()
  const dialog = admin.getByRole('dialog', { name: 'New project' })
  await dialog.getByLabel('Name').fill('Acme')
  await expect(dialog.getByLabel('Slug')).toHaveValue(SLUG)
  await dialog.getByRole('button', { name: 'Create project' }).click()
  await expect(admin).toHaveURL(`/projects/${SLUG}`)
  await expect(admin.getByRole('navigation', { name: 'Project' })).toBeVisible()
})

test('invites a user who accepts in a second browser, then adds them as a member', async () => {
  await admin.goto('/admin/invites')
  await admin.getByRole('button', { name: 'New invite' }).click()
  await admin.getByLabel('Email (optional)').fill(DEV.email)
  await admin.getByRole('button', { name: 'Create invite' }).click()
  const link = await admin.getByLabel('Invite link').inputValue()
  expect(link).toMatch(new RegExp(`^${BASE_URL}/invite#spi_`))
  await admin.getByRole('button', { name: 'Done' }).click()
  await expect(admin.getByRole('cell', { name: DEV.email })).toBeVisible()

  await dev.goto(link)
  await expect(dev.getByRole('heading', { name: 'Accept your invite' })).toBeVisible()
  await dev.getByLabel('Name').fill(DEV.name)
  await expect(dev.getByLabel('Email')).toHaveValue(DEV.email)
  await dev.getByLabel(/^Password/).fill(DEV.password)
  await dev.getByLabel('Repeat the password').fill(DEV.password)
  await dev.getByRole('button', { name: 'Create account' }).click()
  await expect(dev).toHaveURL('/projects')
  await expect(dev.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible()

  await admin.goto(`/projects/${SLUG}/members`)
  await admin.getByLabel('Add member by email').fill(DEV.email)
  await admin.getByLabel('Role', { exact: true }).selectOption('editor')
  await admin.getByRole('button', { name: 'Add member' }).click()
  await expect(admin.getByLabel(`Role of ${DEV.email}`)).toHaveValue('editor')

  // the new member now sees the project
  await dev.reload()
  await expect(dev.getByRole('link', { name: /Acme/ }).first()).toBeVisible()
})

test('creates a memory, a decision and a doc in the editor and renders them', async () => {
  handles.memory = await createItem(
    admin,
    'memories',
    `Sessions use ${WORD} cookies`,
    `Session cookies are signed with the ${WORD} key.\nRotate it **yearly**.`,
  )
  await expect(admin.getByRole('region', { name: 'Body' }).locator('strong')).toHaveText('yearly')

  handles.decision = await createItem(
    admin,
    'decisions',
    `Adopt ${WORD} for session signing`,
    `We sign sessions with ${WORD}. See [[${handles.memory}]].`,
  )
  expect(handles.decision).toMatch(/^ADR-\d{4}$/)
  await expect(admin.getByText('proposed').first()).toBeVisible()

  handles.doc = await createItem(
    admin,
    'docs',
    `${WORD} runbook`,
    `How to rotate the ${WORD} key. Background: [[${handles.decision}]].`,
  )
  // the wikilink renders as a link through the resolver and lands on the decision
  await admin.getByRole('region', { name: 'Body' }).getByRole('link', { name: handles.decision }).click()
  await expect(
    admin.getByRole('heading', { level: 1, name: `Adopt ${WORD} for session signing` }),
  ).toBeVisible()
  await expect(admin).toHaveURL(new RegExp(`/i/${handles.decision}$`))

  // the space lists show them
  await admin.goto(`/projects/${SLUG}/memories`)
  await expect(admin.getByRole('link', { name: `Sessions use ${WORD} cookies` })).toBeVisible()
})

test('search finds all three', async () => {
  await admin.getByRole('searchbox', { name: 'Search this project' }).fill(WORD)
  await admin.keyboard.press('Enter')
  await expect(admin).toHaveURL(new RegExp(`/search\\?q=${WORD}`))
  const results = admin.getByRole('list', { name: 'Search results' })
  await expect(results.getByRole('listitem')).toHaveCount(3)
  for (const title of [
    `Sessions use ${WORD} cookies`,
    `Adopt ${WORD} for session signing`,
    `${WORD} runbook`,
  ]) {
    await expect(results.getByRole('link', { name: title })).toBeVisible()
  }
})

test('the dashboard counts the items and previews the digest', async () => {
  await admin.goto(`/projects/${SLUG}`)
  await expect(admin.getByRole('link', { name: `Sessions use ${WORD} cookies` })).toBeVisible()
  // the status overview counts the items created above; the admin also sees the latest agent requests
  const status = admin.getByRole('region', { name: 'Status' })
  await expect(status.getByRole('img', { name: /Item changes per day/ })).toBeVisible()
  await expect(
    admin.getByRole('region', { name: 'Latest activity' }).getByText('Latest agent requests'),
  ).toBeVisible()
  await admin.getByRole('button', { name: 'Preview digest' }).click()
  const dialog = admin.getByRole('dialog', { name: 'Digest preview' })
  await dialog.getByLabel(/Query/).fill(WORD)
  await dialog.getByRole('button', { name: 'Show digest' }).click()
  const digest = dialog.getByRole('region', { name: 'Digest' })
  await expect(digest).toContainText(/About \d+ of 1,500 tokens/)
  await expect(digest.locator('pre')).toContainText(handles.memory)
  await admin.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
})

test('an edit is saved as a new revision and shows in the history with a diff', async () => {
  await admin.goto(`/projects/${SLUG}/i/${handles.memory}`)
  await admin.getByRole('link', { name: 'Edit' }).click()
  await expect(admin.getByText('editing r1')).toBeVisible()
  await typeBody(admin, '\nAlso rotate after an incident.')
  await admin.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(admin.getByRole('status').getByText('Saved as r2')).toBeVisible()
  await expect(admin.getByRole('region', { name: 'Body' })).toContainText('Also rotate after an incident.')

  await admin.getByRole('link', { name: 'History' }).first().click()
  const revisions = admin.getByRole('navigation', { name: 'Revisions' })
  await expect(revisions.getByRole('button')).toHaveCount(2)
  await expect(revisions.getByRole('button', { name: /r2/ })).toHaveAttribute('aria-current', 'true')
  await expect(admin.getByRole('group').getByText('Also rotate after an incident.')).toBeVisible()
})

test('a stale save meets the revision conflict dialog', async () => {
  await admin.goto(`/projects/${SLUG}/i/${handles.memory}/edit`)
  await expect(admin.getByText('editing r2')).toBeVisible()

  // meanwhile the other user saves r3 (the SPA's own API, with their session)
  const res = await dev.request.patch(`/api/v1/projects/${SLUG}/items/${handles.memory}`, {
    headers: { origin: BASE_URL },
    data: { revision: 2, title: `Sessions use ${WORD} cookies (signed)` },
  })
  expect(res.status(), await res.text()).toBe(200)

  await typeBody(admin, '\nKeys live in the vault.')
  await admin.getByRole('button', { name: 'Save', exact: true }).click()
  const dialog = admin.getByRole('dialog', { name: 'Someone saved a newer version' })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText(`${handles.memory} is now r3, saved by ${DEV.email}`)
  await expect(dialog).toContainText('You were editing r2')
  // field-level merge: their title stays, my body goes on top of r3
  await dialog.getByRole('button', { name: 'Save my version over r3' }).click()
  await expect(admin.getByRole('status').getByText('Saved as r4')).toBeVisible()
  await expect(admin.getByRole('heading', { level: 1 })).toHaveText(`Sessions use ${WORD} cookies (signed)`)
  await expect(admin.getByRole('region', { name: 'Body' })).toContainText('Keys live in the vault.')
})

test('an unverified memory goes stale and shows in the review queue; Verify clears it', async () => {
  await admin.goto(`/projects/${SLUG}/review`)
  await expect(admin.getByText('Nothing needs review.')).toBeVisible()

  // 40 days without verification, change or use (the default stale_days is 30)
  const updated = await sql(
    `UPDATE items SET last_verified_at = now() - interval '40 days', updated_at = now() - interval '40 days',
       last_used_at = NULL
     WHERE project_id = (SELECT id FROM projects WHERE slug = $1) AND space = 'memories' AND number = $2`,
    [SLUG, Number(handles.memory.replace(/^m/, ''))],
  )
  expect(updated.rowCount).toBe(1)

  // the cleanup job, started from the admin's jobs page
  await admin.goto('/admin/jobs')
  await admin.getByRole('button', { name: 'Run cleanup now' }).click()
  await expect(
    admin.getByRole('status').getByText(/cleanup (started|did not start: it is already running)/),
  ).toBeVisible()

  // wait until the run has finished, so the list and the section counts agree
  await expect(async () => {
    const runs = await sql(
      `SELECT count(*) FILTER (WHERE finished_at IS NOT NULL)::int AS done,
              count(*) FILTER (WHERE finished_at IS NULL)::int AS running
       FROM job_runs WHERE name = 'cleanup' AND started_at >= now() - interval '5 minutes'`,
    )
    expect(runs.rows[0]?.running).toBe(0)
    expect(runs.rows[0]?.done).toBeGreaterThan(0)
  }).toPass({ timeout: 30_000 })

  const row = admin.getByRole('row', { name: new RegExp(handles.memory) })
  await expect(async () => {
    await admin.goto(`/projects/${SLUG}/review`)
    await expect(row).toBeVisible({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
  await expect(admin.getByRole('navigation', { name: 'Review sections' })).toContainText(/Stale\D*1/)
  await expect(row).toContainText(`Sessions use ${WORD} cookies (signed)`)

  await row.getByRole('button', { name: 'Verify' }).click()
  await expect(admin.getByRole('status').getByText(`Verified ${handles.memory}.`)).toBeVisible()
  await expect(admin.getByText('Nothing needs review.')).toBeVisible()
  const lifecycle = await sql(
    `SELECT lifecycle FROM items WHERE project_id = (SELECT id FROM projects WHERE slug = $1) AND number = $2
       AND space = 'memories'`,
    [SLUG, Number(handles.memory.replace(/^m/, ''))],
  )
  expect(lifecycle.rows[0]?.lifecycle).toBe('active')
})

test('a possible duplicate shows in the review queue; Not a duplicate clears it', async () => {
  const second = await createItem(
    admin,
    'memories',
    'Deploys wait for a green build',
    'A second memory for the pair.',
  )
  // the pair a create saved next to a similar item records (cos from the real model is not under test here)
  const inserted = await sql(
    `INSERT INTO duplicate_pairs (project_id, new_item_id, existing_item_id, cos)
     SELECT p.id, n.id, e.id, 0.91 FROM projects p
       JOIN items n ON n.project_id = p.id AND n.space = 'memories' AND n.number = $2
       JOIN items e ON e.project_id = p.id AND e.space = 'memories' AND e.number = $3
     WHERE p.slug = $1
     ON CONFLICT (new_item_id, existing_item_id) DO UPDATE SET cos = 0.91`,
    [SLUG, Number(second.replace(/^m/, '')), Number(handles.memory.replace(/^m/, ''))],
  )
  expect(inserted.rowCount).toBe(1)
  await admin.goto(`/projects/${SLUG}/review?section=duplicates`)
  await expect(admin.getByRole('navigation', { name: 'Review sections' })).toContainText(
    /Possible duplicates\D*1/,
  )
  await expect(admin.getByText('Similarity 0.91', { exact: false })).toBeVisible()
  await expect(admin.getByRole('link', { name: second, exact: true })).toBeVisible()
  await expect(admin.getByRole('link', { name: handles.memory, exact: true })).toBeVisible()
  await admin.getByRole('button', { name: 'Not a duplicate' }).click()
  await expect(admin.getByRole('status').getByText('Marked as not a duplicate.')).toBeVisible()
  await expect(admin.getByText('Nothing needs review.')).toBeVisible()
  const pair = await sql(
    `SELECT dismissed_at, dismissed_by_label FROM duplicate_pairs d JOIN projects p ON p.id = d.project_id
     WHERE p.slug = $1`,
    [SLUG],
  )
  expect(pair.rows[0]?.dismissed_by_label).toBe(ADMIN.email)
  expect(pair.rows[0]?.dismissed_at).not.toBeNull()
})

test('a new token is shown exactly once', async () => {
  await admin.goto(`/projects/${SLUG}/tokens`)
  await admin.getByRole('button', { name: 'New token' }).click()
  const create = admin.getByRole('dialog', { name: 'New token' })
  await create.getByLabel('Name').fill('laptop')
  await create.getByRole('button', { name: 'Create token' }).click()

  const shown = admin.getByRole('dialog', { name: 'Token created' })
  await expect(shown).toContainText('This is the only time you can see it')
  const secret = await shown.getByLabel('Token').inputValue()
  expect(secret).toMatch(/^spr_/)
  laptopToken = secret
  // cannot be dismissed before "I have copied it"
  await expect(shown.getByRole('button', { name: 'Done' })).toBeDisabled()
  await admin.keyboard.press('Escape')
  await expect(shown).toBeVisible()
  await shown.getByLabel('I have copied it').check()
  await shown.getByRole('button', { name: 'Done' }).click()
  await expect(shown).toBeHidden()

  await expect(admin.getByRole('button', { name: 'Revoke laptop' })).toBeVisible()
  await expect(admin.locator('body')).not.toContainText(secret)
  // the secret works for the CLI's bearer API
  const whoami = await admin.request.get(`/p/${SLUG}/api/whoami`, {
    headers: { authorization: `Bearer ${secret}` },
  })
  expect(whoami.status()).toBe(200)
  expect((await whoami.json()).token.name).toBe('laptop')
})

test('the device page approves a code requested through the public API', async () => {
  const code = await admin.request.post(`/p/${SLUG}/device/code`, { data: { client_name: 'spoor-cli/e2e' } })
  expect(code.status()).toBe(200)
  const { device_code, user_code } = (await code.json()) as { device_code: string; user_code: string }

  const poll = () =>
    admin.request.post(`/p/${SLUG}/device/token`, {
      data: { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code },
    })
  const pending = await poll()
  expect(pending.status()).toBe(400)
  expect((await pending.json()).error).toBe('authorization_pending')

  // the developer approves in their own browser session
  await dev.goto('/device')
  await dev.getByLabel('Code').fill(user_code)
  await dev.getByRole('button', { name: 'Continue' }).click()
  await expect(dev.getByText('spoor-cli/e2e')).toBeVisible()
  await expect(dev.getByText('reported by the requester (unverified)', { exact: false })).toBeVisible()
  await dev.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(dev.getByText('Approved for Acme')).toBeVisible()

  // the next poll gets the token, which carries the approver's role
  await expect(async () => {
    const res = await poll()
    expect(res.status(), await res.text()).toBe(200)
    const body = await res.json()
    expect(body.access_token).toMatch(/^spr_/)
    expect(body.project).toBe(SLUG)
    expect(body.role).toBe('editor')
  }).toPass({ timeout: 15_000, intervals: [1_000, 5_000] })
})

test('the export downloads a zip', async () => {
  await admin.goto(`/projects/${SLUG}/settings?tab=data`)
  const [download] = await Promise.all([
    admin.waitForEvent('download'),
    admin.getByRole('link', { name: 'Download export' }).click(),
  ])
  expect(download.suggestedFilename()).toMatch(new RegExp(`^spoor-${SLUG}-\\d{8}\\.zip$`))
  const file = await download.path()
  expect(readFileSync(file).subarray(0, 2).toString('latin1')).toBe('PK')
  exportFile = file
})

test('the usage page shows a host sample the admin took from the jobs page, and fits a phone screen', async () => {
  await admin.goto('/admin/jobs')
  await admin.getByRole('button', { name: 'Run resource-sample now' }).click()
  await expect(async () => {
    const r = await sql('SELECT count(*)::int AS n FROM resource_samples')
    expect(r.rows[0]?.n).toBeGreaterThan(0)
  }).toPass({ timeout: 30_000 })

  await admin.goto('/admin/status')
  await admin.getByRole('link', { name: 'Usage over time' }).click()
  await expect(admin.getByRole('heading', { level: 1, name: 'Usage' })).toBeVisible()
  await expect(admin.getByLabel('Totals for the last 14 days')).toBeVisible()
  await expect(admin.getByRole('img', { name: /Agent requests per day/ })).toBeVisible()
  const host = admin.getByRole('region', { name: 'Host resources' })
  await expect(host.getByText(/Sampled every 5 minutes on/)).toBeVisible()
  await expect(host.getByRole('img', { name: /Memory \(RSS\), last 24 hours: now \d/ })).toBeVisible()
  await host.getByRole('button', { name: '14 days' }).click()
  await expect(host.getByRole('img', { name: /Memory \(RSS\), last 14 days/ })).toBeVisible()

  await admin.setViewportSize({ width: 375, height: 800 })
  try {
    await expect(host).toBeVisible()
    const fits = await admin.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    )
    expect(fits).toBe(true)
  } finally {
    await admin.setViewportSize({ width: 1280, height: 720 })
  }
})

test('the admin opens the Embedding page from the admin navigation', async () => {
  await admin.goto('/admin/status')
  await admin
    .getByRole('navigation', { name: 'Instance administration' })
    .getByRole('link', { name: 'Embedding' })
    .click()
  await expect(admin).toHaveURL(/\/admin\/embedding$/)
  await expect(admin.getByRole('heading', { level: 1, name: 'Embedding' })).toBeVisible()
  // server.mjs runs the database registry: the provider cards and the three tabs
  const tabs = admin.getByRole('navigation', { name: 'Embedding sections' })
  await expect(tabs).toBeVisible()
  await expect(admin.getByRole('article', { name: /Built-in/ })).toBeVisible()
  await tabs.getByRole('link', { name: /Failures/ }).click()
  await expect(admin).toHaveURL(/tab=failures/)
  await expect(admin.getByText('Nothing is failing')).toBeVisible()
  await tabs.getByRole('link', { name: /Pulls/ }).click()
  await expect(admin.getByText('No pulls yet')).toBeVisible()
})

test('an OpenAI-compatible provider and a custom model with detected dims; a project re-embeds onto it (embedding-providers.md section 15)', async () => {
  stub = await startEmbedStub()
  const EMBED_SLUG = 'embed-switch'
  const TAG = 'stub:stub-embed/64'

  // a project with one item on the built-in model
  await admin.goto('/projects')
  await admin.getByRole('button', { name: 'New project' }).first().click()
  const newProject = admin.getByRole('dialog', { name: 'New project' })
  await newProject.getByLabel('Name').fill('Embed switch')
  await expect(newProject.getByLabel('Slug')).toHaveValue(EMBED_SLUG)
  await newProject.getByRole('button', { name: 'Create project' }).click()
  await expect(admin).toHaveURL(`/projects/${EMBED_SLUG}`)
  await createItem(admin, 'memories', 'Stub embedding note', 'Vectors from the stub server.', EMBED_SLUG)

  // the provider, pointing at the stub on a loopback host (no key)
  await admin.goto('/admin/embedding')
  await admin.getByRole('button', { name: 'Add provider' }).click()
  const addProvider = admin.getByRole('dialog', { name: 'Add an embedding provider' })
  await addProvider.getByLabel('Kind').selectOption('openai_compatible')
  await addProvider.getByLabel(/^Id/).fill('stub')
  await addProvider.getByLabel('Label').fill('Embed stub')
  await addProvider.getByLabel('Base URL').fill(stub.url)
  await addProvider.getByRole('button', { name: 'Save and test' }).click()
  await expect(addProvider.getByText('Connection test passed')).toBeVisible()
  await addProvider.getByText('Close', { exact: true }).click()

  // a custom model; the test embed detects its width
  const card = admin.getByRole('article', { name: /Embed stub/ })
  await card.getByRole('button', { name: 'Add model' }).click()
  const addModel = admin.getByRole('dialog', { name: 'Add a model to Embed stub' })
  await addModel.getByLabel('Custom').check()
  await addModel.getByLabel(/Model name/).fill('stub-embed')
  await addModel.getByRole('button', { name: 'Add and test' }).click()
  await expect(addModel.getByText(/The test embed passed: 64 dims/)).toBeVisible()
  await addModel.getByText('Close', { exact: true }).click()
  await expect(card.getByText('stub-embed', { exact: true })).toBeVisible()

  // the project pins it: the re-embed starts (the PATCH answers the target), then the project switches over
  await admin.goto(`/projects/${EMBED_SLUG}/settings`)
  await admin.getByLabel('Model').selectOption(`m:${TAG}`)
  const patched = admin.waitForResponse(
    (r) => r.request().method() === 'PATCH' && r.url().endsWith(`/api/v1/projects/${EMBED_SLUG}`),
  )
  await admin.getByRole('button', { name: 'Save model' }).click()
  const res = await patched
  expect(res.status()).toBe(200)
  expect(((await res.json()) as { embedding: { target: string | null } }).embedding.target).toBe(TAG)

  await admin.goto('/projects')
  const line = admin.getByText('stub-embed · Embed stub · 64')
  const reembedding = admin.getByText(/re-embedding · \d+ left/)
  await expect(line.or(reembedding).first()).toBeVisible()
  // the cut-over runs in the re-embed job once embed-pending filled the target chunks; run it now rather than wait
  // for its next minute
  await expect(async () => {
    await admin.goto('/admin/jobs')
    await admin.getByRole('button', { name: 'Run reembed now' }).click()
    await admin.goto('/projects')
    await expect(line).toBeVisible({ timeout: 5_000 })
  }).toPass({ timeout: 90_000 })
  await expect(reembedding).toHaveCount(0)
  expect(stub.requests.some((r) => r.model === 'stub-embed')).toBe(true)
})

test('the export re-imports into a new, empty project from the settings page (DoD 6 in the UI)', async () => {
  await admin.goto('/projects')
  await admin.getByRole('button', { name: 'New project' }).first().click()
  const dialog = admin.getByRole('dialog', { name: 'New project' })
  await dialog.getByLabel('Name').fill('Acme copy')
  await expect(dialog.getByLabel('Slug')).toHaveValue('acme-copy')
  await dialog.getByRole('button', { name: 'Create project' }).click()
  await expect(admin).toHaveURL('/projects/acme-copy')
  await admin.goto('/projects/acme-copy/settings?tab=data')
  await admin.getByLabel('Archive (.zip)').setInputFiles(exportFile)
  // the ids already exist in acme, so the lossless import needs new ones
  await admin.getByLabel('Re-create ids').check()
  await admin.getByRole('button', { name: 'Import', exact: true }).click()
  await expect(admin.getByText('Import finished')).toBeVisible()
  await expect(admin.getByText(/ids re-created/)).toBeVisible()
  await admin.goto('/projects/acme-copy/memories')
  await expect(admin.getByRole('link', { name: new RegExp(WORD, 'i') }).first()).toBeVisible()
})

// ---------------------------------------------------------------- library (ADR-0014) ----

const LIB_WORD = 'quillfeather'
const ADMIN2 = { email: 'admin2@example.com', name: 'Second Admin', password: 'admin2-password-e2e-1' }
let admin2Context: BrowserContext
let admin2: Page

test('the admin creates a library page and sees it in the nav, the list, the search and five dashboard cards', async () => {
  await admin.goto(`/projects/${SLUG}`)
  await admin.getByRole('navigation', { name: 'Project' }).getByRole('link', { name: 'Library' }).click()
  await expect(admin).toHaveURL(`/projects/${SLUG}/library`)
  await expect(admin.getByRole('heading', { level: 1, name: 'Library' })).toBeVisible()
  await admin.getByRole('link', { name: 'New page' }).first().click()
  await admin.getByLabel('Title').fill(`Graphics ${LIB_WORD} guide`)
  await typeBody(admin, `Use the ${LIB_WORD} palette for every diagram.`)
  await admin.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(admin.getByRole('heading', { level: 1, name: `Graphics ${LIB_WORD} guide` })).toBeVisible()
  const handle = decodeURIComponent(admin.url().split('/i/')[1] ?? '')
  expect(handle).toMatch(/^L\d+$/)
  // no pin or verify on a library page
  await expect(admin.getByRole('button', { name: 'Pin' })).toHaveCount(0)
  await expect(admin.getByRole('button', { name: 'Verify' })).toHaveCount(0)

  await admin.goto(`/projects/${SLUG}/library`)
  await expect(admin.getByRole('link', { name: `Graphics ${LIB_WORD} guide` })).toBeVisible()

  await admin.getByRole('searchbox', { name: 'Search this project' }).fill(LIB_WORD)
  await admin.keyboard.press('Enter')
  const results = admin.getByRole('list', { name: 'Search results' })
  await expect(results.getByRole('link', { name: `Graphics ${LIB_WORD} guide` })).toBeVisible()

  await admin.goto(`/projects/${SLUG}`)
  const cards = admin.getByRole('region', { name: 'Items per space' })
  // memories, decisions, docs, library and skills
  await expect(cards.getByRole('listitem')).toHaveCount(5)
  // the card's text runs together ("Library1activenever stale..."), so assert on the active-count line itself
  const libCard = cards
    .getByRole('listitem')
    .filter({ has: admin.getByRole('link', { name: 'Library', exact: true }) })
  await expect(libCard.locator('p').first()).toHaveText(/^1\s*active$/)
})

test('an editor without the library flag sees the page but no New button', async () => {
  await dev.goto(`/projects/${SLUG}/library`)
  await expect(dev.getByRole('link', { name: `Graphics ${LIB_WORD} guide` })).toBeVisible()
  await expect(dev.getByRole('link', { name: 'New page' })).toHaveCount(0)
})

test('after the admin ticks the Library editor flag the editor sees New', async () => {
  await admin.goto(`/projects/${SLUG}/members`)
  const saved = admin.waitForResponse(
    (r) => r.request().method() === 'PUT' && r.url().includes('/members/') && r.ok(),
  )
  await admin.getByLabel(`Library editor ${DEV.email}`).click()
  await saved
  await expect(admin.getByLabel(`Library editor ${DEV.email}`)).toBeChecked()
  await dev.reload()
  await expect(dev.getByRole('link', { name: 'New page' })).toBeVisible()
})

test('demoting a second admin to editor removes New for that user', async ({ browser }) => {
  // the last project admin cannot be demoted (even by an instance admin), so the project needs two
  async function inviteAdmin(who: { email: string; name: string; password: string }) {
    const invite = await admin.request.post('/api/v1/invites', {
      headers: { origin: BASE_URL },
      data: { email: who.email, grants: [{ project: SLUG, role: 'admin' }] },
    })
    expect(invite.status()).toBe(201)
    const { token } = (await invite.json()) as { token: string }
    const context = await browser.newContext({ baseURL: BASE_URL })
    const accepted = await context.request.post('/api/v1/invites/accept', {
      headers: { origin: BASE_URL },
      data: { token, name: who.name, password: who.password },
    })
    expect(accepted.status()).toBe(201)
    return context
  }
  const keeper = await inviteAdmin({
    email: 'admin3@example.com',
    name: 'Third Admin',
    password: 'admin3-password-e2e-1',
  })
  await keeper.close()
  admin2Context = await inviteAdmin(ADMIN2)
  admin2 = await admin2Context.newPage()
  await admin2.goto(`/projects/${SLUG}/library`)
  await expect(admin2.getByRole('link', { name: 'New page' })).toBeVisible()

  await admin.goto(`/projects/${SLUG}/members`)
  const demoted = admin.waitForResponse(
    (r) => r.request().method() === 'PUT' && r.url().includes('/members/') && r.ok(),
  )
  await admin.getByLabel(`Role of ${ADMIN2.email}`).selectOption('editor')
  await demoted
  await expect(admin.getByLabel(`Role of ${ADMIN2.email}`)).toHaveValue('editor')
  await expect(admin.getByLabel(`Library editor ${ADMIN2.email}`)).not.toBeChecked()

  await admin2.reload()
  await expect(admin2.getByRole('link', { name: `Graphics ${LIB_WORD} guide` })).toBeVisible()
  await expect(admin2.getByRole('link', { name: 'New page' })).toHaveCount(0)
  await admin2Context.close()
})

// ---------------------------------------------------------------- skills (ADR-0044) ----

const SKILL_WORD = 'thimblewick'
const OWN_SKILL = `review-${SKILL_WORD}`
const REQUIRED_SKILL = `house-${SKILL_WORD}`
const OPTIONAL_SKILL = `adr-${SKILL_WORD}`

/** Fill the skill form (title, name, description, body) and save; returns the new handle. */
async function createSkill(
  page: Page,
  base: string,
  skill: { title: string; name: string; description: string; body: string; required?: boolean },
): Promise<string> {
  await page.goto(`${base}/skills`)
  await page.getByRole('link', { name: 'New skill' }).first().click()
  await page.getByLabel('Title').fill(skill.title)
  await page.getByRole('textbox', { name: /^Name/ }).fill(skill.name)
  await page.getByRole('textbox', { name: /^Description/ }).fill(skill.description)
  if (skill.required) await page.getByRole('switch', { name: 'Required in every project' }).check()
  await typeBody(page, skill.body)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: skill.title })).toBeVisible()
  const handle = decodeURIComponent(page.url().split('/i/')[1] ?? '')
  expect(handle).toMatch(/^K\d+$/)
  return handle
}

test('the admin writes a skill with a checked name and sees it in the nav, the list, the search and the dashboard', async () => {
  await admin.goto(`/projects/${SLUG}`)
  await admin.getByRole('navigation', { name: 'Project' }).getByRole('link', { name: 'Skills' }).click()
  await expect(admin).toHaveURL(`/projects/${SLUG}/skills`)
  await expect(admin.getByRole('heading', { level: 1, name: 'Skills' })).toBeVisible()

  await admin.getByRole('link', { name: 'New skill' }).first().click()
  await admin.getByLabel('Title').fill(`Review ${SKILL_WORD}`)
  const name = admin.getByRole('textbox', { name: /^Name/ })
  // the name follows the title until it is typed, and is checked by the agentskills.io rules as typed
  await expect(name).toHaveValue(OWN_SKILL)
  await name.fill('Review PRs')
  await expect(admin.getByText('Only lower-case letters, digits and hyphens.')).toBeVisible()
  await expect(admin.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
  await name.fill(OWN_SKILL)
  await admin
    .getByRole('textbox', { name: /^Description/ })
    .fill(`Review a ${SKILL_WORD} change. Use when asked to review one.`)
  // a project's own skill is always active: no Required switch here
  await expect(admin.getByRole('switch', { name: 'Required in every project' })).toHaveCount(0)
  await typeBody(admin, `Read the ${SKILL_WORD} diff first.`)
  await admin.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(admin.getByRole('heading', { level: 1, name: `Review ${SKILL_WORD}` })).toBeVisible()
  expect(decodeURIComponent(admin.url().split('/i/')[1] ?? '')).toMatch(/^K\d+$/)
  const meta = admin.getByRole('region', { name: 'Skill', exact: true })
  await expect(meta.getByText(OWN_SKILL, { exact: true })).toBeVisible()
  await expect(meta.getByText(`Review a ${SKILL_WORD} change. Use when asked to review one.`)).toBeVisible()
  // no pin or verify on a skill
  await expect(admin.getByRole('button', { name: 'Pin' })).toHaveCount(0)
  await expect(admin.getByRole('button', { name: 'Verify' })).toHaveCount(0)

  await admin.goto(`/projects/${SLUG}/skills`)
  await expect(admin.getByRole('link', { name: `Review ${SKILL_WORD}` })).toBeVisible()

  await admin.getByRole('searchbox', { name: 'Search this project' }).fill(SKILL_WORD)
  await admin.keyboard.press('Enter')
  const results = admin.getByRole('list', { name: 'Search results' })
  await expect(results.getByRole('link', { name: `Review ${SKILL_WORD}` })).toBeVisible()

  await admin.goto(`/projects/${SLUG}`)
  const cards = admin.getByRole('region', { name: 'Items per space' })
  const skillCard = cards
    .getByRole('listitem')
    .filter({ has: admin.getByRole('link', { name: 'Skills', exact: true }) })
  await expect(skillCard.locator('p').first()).toHaveText(/^1\s*active$/)
})

test('a second skill with the same name is refused on the name field', async () => {
  await admin.goto(`/projects/${SLUG}/skills/new`)
  await admin.getByLabel('Title').fill(`Another ${SKILL_WORD} review`)
  await admin.getByRole('textbox', { name: /^Name/ }).fill(OWN_SKILL)
  await admin.getByRole('textbox', { name: /^Description/ }).fill('The same name again.')
  await admin.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(admin.getByText(`A skill named "${OWN_SKILL}" already exists here.`)).toBeVisible()
  // leave the editor without the unsaved-changes dialog getting in the way of the next test
  await admin.getByRole('button', { name: 'Cancel' }).click()
  await admin.getByRole('button', { name: 'Discard changes' }).click()
  await expect(admin).toHaveURL(`/projects/${SLUG}/skills`)
})

test('an editor reads the skill but gets no New button', async () => {
  // the Library editor flag was ticked for this user above; take it away again first
  await admin.goto(`/projects/${SLUG}/members`)
  const saved = admin.waitForResponse(
    (r) => r.request().method() === 'PUT' && r.url().includes('/members/') && r.ok(),
  )
  await admin.getByLabel(`Library editor ${DEV.email}`).click()
  await saved
  await expect(admin.getByLabel(`Library editor ${DEV.email}`)).not.toBeChecked()

  await dev.goto(`/projects/${SLUG}/skills`)
  await expect(dev.getByRole('link', { name: `Review ${SKILL_WORD}` })).toBeVisible()
  await expect(dev.getByRole('link', { name: 'New skill' })).toHaveCount(0)
})

test('shared skills: a required one is always on, an optional one is switched on by the project admin', async () => {
  await createSkill(admin, '/shared', {
    title: `House ${SKILL_WORD} style`,
    name: REQUIRED_SKILL,
    description: `How we write ${SKILL_WORD} text. Use for every text.`,
    body: `Write ${SKILL_WORD} plainly.`,
    required: true,
  })
  await expect(admin.getByText('required in every project')).toBeVisible()
  await createSkill(admin, '/shared', {
    title: `Write a ${SKILL_WORD} ADR`,
    name: OPTIONAL_SKILL,
    description: `Record a ${SKILL_WORD} decision. Use when a decision is made.`,
    body: `Use the ${SKILL_WORD} ADR template.`,
  })
  await expect(admin.getByText('optional · projects switch it on')).toBeVisible()

  // the shared list says which is which
  await admin.goto('/shared/skills')
  const sharedRow = (title: string) =>
    admin.getByRole('row').filter({ has: admin.getByRole('link', { name: title }) })
  await expect(sharedRow(`House ${SKILL_WORD} style`).getByText('required', { exact: true })).toBeVisible()
  await expect(sharedRow(`Write a ${SKILL_WORD} ADR`).getByText('optional', { exact: true })).toBeVisible()

  // the project's Skills page: required is on and locked, optional is off until the admin flips it
  await admin.goto(`/projects/${SLUG}/skills`)
  const panel = admin.getByRole('region', { name: 'Shared skills' })
  const required = panel.getByRole('switch', { name: `Use ${REQUIRED_SKILL} in this project` })
  await expect(required).toBeChecked()
  await expect(required).toBeDisabled()
  const optional = panel.getByRole('switch', { name: `Use ${OPTIONAL_SKILL} in this project` })
  await expect(optional).not.toBeChecked()
  const patched = admin.waitForResponse(
    (r) => r.request().method() === 'PATCH' && r.url().endsWith(`/projects/${SLUG}`) && r.ok(),
  )
  // a click, not check(): the switch shows the stored state, which follows once the PATCH answered
  await optional.click()
  await patched
  await expect(optional).toBeChecked()
  await admin.reload()
  await expect(admin.getByRole('switch', { name: `Use ${OPTIONAL_SKILL} in this project` })).toBeChecked()

  // an editor sees the same state but cannot change it
  await dev.goto(`/projects/${SLUG}/skills`)
  const devOptional = dev.getByRole('switch', { name: `Use ${OPTIONAL_SKILL} in this project` })
  await expect(devOptional).toBeChecked()
  await expect(devOptional).toBeDisabled()
  await expect(dev.getByRole('switch', { name: `Use ${REQUIRED_SKILL} in this project` })).toBeDisabled()
})

test('a project skill with the name of a shared one replaces it, and the page says so', async () => {
  const own = await createSkill(admin, `/projects/${SLUG}`, {
    title: `Our own ${SKILL_WORD} ADR`,
    name: OPTIONAL_SKILL,
    description: `This project's way to record a ${SKILL_WORD} decision.`,
    body: 'Ours.',
  })
  await admin.goto(`/projects/${SLUG}/skills`)
  const panel = admin.getByRole('region', { name: 'Shared skills' })
  const row = panel.getByRole('listitem').filter({ hasText: OPTIONAL_SKILL })
  await expect(row.getByText(/has the same name and replaces it/)).toBeVisible()
  await expect(row.getByRole('link', { name: own, exact: true })).toHaveAttribute(
    'href',
    `/projects/${SLUG}/i/${own}`,
  )
})

// ---------------------------------------------------------------- 0.9 live agent sessions ----

const LIVE_SESSION = 'e2e-live-session-1'

/** One event of the CLI reporter, sent as the CLI sends it: bearer token, one JSON event per request. */
async function reportLive(event: string, extra: Record<string, unknown> = {}) {
  return admin.request.post(`/p/${SLUG}/api/live`, {
    headers: { authorization: `Bearer ${laptopToken}` },
    data: {
      v: 1,
      session_id: LIVE_SESSION,
      event,
      ts: Date.now(),
      client: 'claude-code',
      detail: true,
      ...extra,
    },
  })
}

test('a session reported through the bearer API shows on the Live page, ends, and stops when switched off', async () => {
  expect(laptopToken).toMatch(/^spr_/)
  await admin.goto(`/projects/${SLUG}/live`)
  await expect(admin.getByRole('heading', { level: 1, name: 'Live' })).toBeVisible()
  await expect(admin.getByText('No agent is running')).toBeVisible()

  // a model name as long as the server stores (a cloud inference profile): the card must still fit a phone
  const MODEL = 'arn:aws:bedrock:eu-central-1:123456789012:inference-profile/eu.claude-e2e-model1'
  expect(MODEL).toHaveLength(80)
  const base = { model: MODEL, effort: 'high' }
  for (const [event, extra] of [
    ['session_start', { title: 'Jitter for retries' }],
    [
      'prompt',
      { prompt: 'make the retries use jitter', skills: [{ name: 'spoor:house-rules', by: 'user' }] },
    ],
    ['tool', { tool: { name: 'mcp__spoor__spoor_search' } }],
    ['tool', { tool: { name: 'Skill', target: 'simplify' }, skills: [{ name: 'simplify', by: 'model' }] }],
    ['tool', { tool: { name: 'Bash', target: 'Run the tests' } }],
    ['tool', { tool: { name: 'Grep', target: 'jitter' }, agent: { id: 'agent-1', type: 'Explore' } }],
  ] as const) {
    expect((await reportLive(event, { ...base, ...extra })).status(), event).toBe(204)
  }

  // the page polls every 5 s: the card appears without a reload
  const running = admin.getByRole('list', { name: 'Running now' })
  const card = running.getByRole('listitem').filter({ has: admin.getByRole('heading', { name: ADMIN.name }) })
  await expect(card).toBeVisible({ timeout: 15_000 })
  await expect(card.getByText('Working')).toBeVisible()
  await expect(card).toContainText('token laptop, claude-code')
  await expect(card.getByTitle(MODEL)).toBeVisible()
  await expect(card).toContainText('effort high')
  await expect(card).toContainText('Jitter for retries')
  await expect(card).toContainText('make the retries use jitter')
  await expect(card).toContainText('Now: Bash Run the tests')
  await expect(card.getByRole('list', { name: 'Subagents' })).toContainText('Explore: Grep jitter')
  await expect(card.getByText('Spoor calls').locator('xpath=following-sibling::dd')).toHaveText('1')
  await expect(card.getByText('Skills used').locator('xpath=following-sibling::dd')).toContainText(
    '1 from Spoor / 1 other',
  )
  await expect(admin.getByText('1 session · 1 working · 1 subagent')).toBeVisible()

  // a phone-wide window: nothing overflows
  await admin.setViewportSize({ width: 375, height: 800 })
  try {
    await expect(card).toBeVisible()
    const fits = await admin.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    )
    expect(fits).toBe(true)
    const [badge, box] = await Promise.all([card.getByTitle(MODEL).boundingBox(), card.boundingBox()])
    expect((badge?.x ?? 0) + (badge?.width ?? 0)).toBeLessThanOrEqual((box?.x ?? 0) + (box?.width ?? 0))
  } finally {
    await admin.setViewportSize({ width: 1280, height: 720 })
  }

  // the dashboard counts it and links back
  await admin.goto(`/projects/${SLUG}`)
  const tile = admin.getByLabel('Project numbers').locator('div').filter({ hasText: 'Agents live now' })
  await expect(tile).toContainText('1')
  await expect(tile).toContainText('1 working')
  await tile.getByRole('link', { name: 'Agents live now' }).click()
  await expect(admin).toHaveURL(new RegExp(`/projects/${SLUG}/live$`))

  // the turn ends: waiting for input; the session ends: it moves to "Last finished"
  expect((await reportLive('agent_stop', { agent: { id: 'agent-1' } })).status()).toBe(204)
  expect((await reportLive('turn_end', base)).status()).toBe(204)
  await expect(card.getByText('Waiting for input.')).toBeVisible({ timeout: 15_000 })
  await expect(card.getByText('Turns').locator('xpath=following-sibling::dd')).toHaveText('1')
  expect((await reportLive('session_end')).status()).toBe(204)
  const finished = admin.getByRole('list', { name: 'Last finished' })
  await expect(finished.getByRole('heading', { name: ADMIN.name })).toBeVisible({ timeout: 15_000 })
  await expect(finished.getByText('Ended', { exact: true })).toBeVisible()
  await expect(admin.getByText('No agent is running')).toBeVisible()

  // a member who is not an admin sees the page too
  await dev.goto(`/projects/${SLUG}`)
  await dev.getByRole('navigation', { name: 'Project' }).getByRole('link', { name: 'Live' }).click()
  await expect(dev.getByRole('list', { name: 'Last finished' })).toContainText('Jitter for retries')

  // switched off in the settings: the page says so, the stored session is gone, a report is refused
  await admin.goto(`/projects/${SLUG}/settings`)
  await admin.getByLabel('Agents report what they are doing').uncheck()
  await admin.getByRole('button', { name: 'Save live sessions' }).click()
  await expect(admin.getByText('Live sessions settings saved.')).toBeVisible()
  // the dashboard shows no count for what is not reported (reached without a reload: the save refreshed it)
  await admin.getByRole('navigation', { name: 'Project' }).getByRole('link', { name: 'Dashboard' }).click()
  await expect(admin.getByRole('heading', { name: 'Status' })).toBeVisible()
  await expect(admin.getByText('Agents live now')).toHaveCount(0)
  const refused = await reportLive('session_start')
  expect(refused.status()).toBe(403)
  expect((await refused.json()).error).toBe('live_disabled')
  await admin.goto(`/projects/${SLUG}/live`)
  await expect(admin.getByText('Live reporting is switched off for this project.')).toBeVisible()
  await expect(dev.getByText('A project admin can switch it on in Settings.')).toBeVisible({
    timeout: 15_000,
  })
  const stored = await sql('SELECT count(*)::int AS n FROM live_sessions')
  expect(stored.rows[0]?.n).toBe(0)

  // and on again, as the other projects have it
  await admin.getByRole('main').getByRole('link', { name: 'Settings' }).click()
  await admin.getByLabel('Agents report what they are doing').check()
  await admin.getByRole('button', { name: 'Save live sessions' }).click()
  await expect(admin.getByText('Live sessions settings saved.')).toBeVisible()
})

// ---------------------------------------------------------------- 0.8 backups (ADR-0038, ADR-0041) ----

test('a Markdown zip is prepared in the background on the data tab and downloads', async () => {
  await admin.goto(`/projects/${SLUG}/settings?tab=data`)
  await admin.getByRole('button', { name: 'Prepare Markdown zip' }).click()
  const table = admin.getByRole('table', { name: 'Markdown zips of this project' })
  // the list polls every 5 s while the task is queued or running
  const link = table.getByRole('link', { name: new RegExp(`Download spoor-${SLUG}-markdown-\\d{8}\\.zip`) })
  await expect(link).toBeVisible({ timeout: 30_000 })
  const [download] = await Promise.all([admin.waitForEvent('download'), link.click()])
  expect(download.suggestedFilename()).toMatch(new RegExp(`^spoor-${SLUG}-markdown-\\d{8}\\.zip$`))
  const zip = readFileSync(await download.path())
  expect(zip.subarray(0, 2).toString()).toBe('PK')
  expect(zip.includes(Buffer.from('README.md'))).toBe(true)
})

test('the backups page shows the status; with pg tools a manual backup restores a project as a copy', async () => {
  await admin.goto('/admin/backups')
  await expect(admin.getByRole('heading', { level: 1, name: 'Backups' })).toBeVisible()
  await expect(admin.getByText('Directory', { exact: true })).toBeVisible()
  const res = await admin.request.get('/api/v1/backups')
  expect(res.status()).toBe(200)
  const { status } = (await res.json()) as { status: { available: boolean; reason: string | null } }
  if (!status.available) {
    // no usable pg client here (CI installs postgresql-client-17; locally use
    // SPOOR_PG_BIN_DIR=<repo>/packages/server/test/pg-shim with `pnpm test:db:up`)
    expect(status.reason).toMatch(/^(pg_tools_missing|pg_version_mismatch)$/)
    await expect(admin.getByText('Backups are not available', { exact: true })).toBeVisible()
    await expect(admin.getByRole('button', { name: 'Back up now' })).toBeDisabled()
    test.info().annotations.push({ type: 'skip-rest', description: `backups unavailable: ${status.reason}` })
    return
  }
  await admin.getByRole('button', { name: 'Back up now' }).click()
  const projectsButton = admin.getByRole('button', { name: /^Projects in backup \d{8}T\d{6}Z-manual$/ })
  await expect(projectsButton).toBeVisible({ timeout: 90_000 })
  await projectsButton.click()
  const dialog = admin.getByRole('dialog', { name: 'Projects in this backup' })
  await dialog.getByRole('button', { name: 'Restore Acme as copy' }).click()
  const form = dialog.getByRole('form', { name: 'Restore Acme as copy form' })
  await expect(form.getByLabel('Slug of the copy')).toHaveValue(/^acme-r\d{8}$/)
  await form.getByRole('button', { name: 'Restore as copy' }).click()
  await expect(dialog.getByText('Restored as a new project')).toBeVisible({ timeout: 30_000 })
  await dialog.getByRole('link', { name: /^Acme \(restored / }).click()
  await expect(admin.getByText(/Restored copy/).first()).toBeVisible()
  await admin.goto(`${new URL(admin.url()).pathname}/memories`)
  await expect(admin.getByRole('link', { name: new RegExp(WORD, 'i') }).first()).toBeVisible()
})
