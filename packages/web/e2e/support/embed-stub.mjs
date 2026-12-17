// An OpenAI-compatible embedding server for the Playwright run (docs/design/embedding-providers.md section 15):
// `POST /v1/embeddings` answers deterministic bag-of-words vectors, `GET /v1/models` lists the stub's models. The
// admin Embedding steps add an `openai_compatible` provider with base URL `http://127.0.0.1:<port>/v1` (a loopback
// host, so no key and no `allow_plain_http` are needed) and a custom model whose width the test embed detects.
//
// Models: `stub-embed` (64 dims) and `stub-embed-wide` (128 dims). `dimensions` in the request overrides the width
// (Matryoshka-style), any other model name is 404 `model not found`, an empty input is 400. No key is checked; a
// request with `Authorization` is answered the same way.
//
// Use:
//   import { startEmbedStub } from './embed-stub.mjs'
//   const stub = await startEmbedStub()          // a random port on 127.0.0.1
//   stub.url                                     // 'http://127.0.0.1:<port>/v1'
//   stub.requests                                // [{ model, inputs }], for assertions
//   await stub.close()
// or on its own: `node e2e/support/embed-stub.mjs [port]` (prints the base URL).
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'

export const STUB_MODELS = { 'stub-embed': 64, 'stub-embed-wide': 128 }

function hash32(s) {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** A unit vector of `dims`: each word adds to one coordinate, so texts sharing words are close. */
export function stubVector(text, dims) {
  const v = new Array(dims).fill(0)
  for (const w of String(text)
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [])
    v[hash32(w) % dims] += 1
  if (v.every((x) => x === 0)) v[0] = 1
  const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0))
  return v.map((x) => x / n)
}

function send(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

async function readBody(req) {
  const parts = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 8 * 1024 * 1024) throw new Error('body too large')
    parts.push(chunk)
  }
  return Buffer.concat(parts).toString('utf8')
}

function trimTrailingSlashes(p) {
  let end = p.length
  while (end > 0 && p[end - 1] === '/') end--
  return p.slice(0, end)
}

export async function startEmbedStub({ port = 0, host = '127.0.0.1' } = {}) {
  const requests = []
  const server = createServer(async (req, res) => {
    const path = trimTrailingSlashes(new URL(req.url ?? '/', 'https://stub').pathname)
    try {
      if (req.method === 'GET' && path === '/v1/models') {
        return send(res, 200, {
          object: 'list',
          data: Object.keys(STUB_MODELS).map((id) => ({ id, object: 'model', owned_by: 'stub' })),
        })
      }
      if (req.method === 'POST' && path === '/v1/embeddings') {
        let body
        try {
          body = JSON.parse(await readBody(req))
        } catch {
          return send(res, 400, { error: { message: 'invalid JSON body', type: 'invalid_request_error' } })
        }
        const width = STUB_MODELS[body.model]
        if (!width) return send(res, 404, { error: { message: `model ${body.model} not found` } })
        const inputs = typeof body.input === 'string' ? [body.input] : body.input
        if (!Array.isArray(inputs) || inputs.length === 0)
          return send(res, 400, { error: { message: 'input must be a non-empty string or array' } })
        const dims = Number.isInteger(body.dimensions) && body.dimensions > 0 ? body.dimensions : width
        requests.push({ model: body.model, inputs: inputs.length })
        return send(res, 200, {
          object: 'list',
          model: body.model,
          data: inputs.map((t, index) => ({ object: 'embedding', index, embedding: stubVector(t, dims) })),
          usage: { prompt_tokens: inputs.length, total_tokens: inputs.length },
        })
      }
      return send(res, 404, { error: { message: `no route ${req.method} ${path}` } })
    } catch (err) {
      return send(res, 500, { error: { message: String(err?.message ?? err) } })
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  const address = server.address()
  const url = `http://${host}:${address.port}/v1`
  return {
    url,
    port: address.port,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const stub = await startEmbedStub({ port: Number(process.argv[2] ?? 0) })
  console.log(`[embed stub] ${stub.url}`)
}
