/**
 * A software authenticator: real WebAuthn answers signed with `node:crypto` keys, so the tests go through the real
 * verifier of @simplewebauthn/server instead of a mock. Everything a genuine authenticator would fix (origin, relying
 * party, user verification, counter, user handle, challenge) can be overridden to build a bad answer.
 */
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto'
import { isoCBOR } from '@simplewebauthn/server/helpers'
import type {
  PasskeyAssertionJson,
  PasskeyCreationOptionsJson,
  PasskeyRegistrationJson,
  PasskeyRequestOptionsJson,
} from '@spoor/shared'
import { TEST_ORIGIN } from './http.js'

export type Algorithm = 'ES256' | 'EdDSA' | 'RS256'

export interface Overrides {
  origin?: string
  rpId?: string
  challenge?: string
  type?: string
  userVerified?: boolean
  userPresent?: boolean
  counter?: number
  /** null = the authenticator leaves the user handle out. */
  userHandle?: string | null
  /** Sign with another key than the registered one. */
  wrongKey?: boolean
  /** Claim another credential id than the signed one. */
  id?: string
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url')
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest()

function keyPair(alg: Algorithm): { privateKey: KeyObject; cose: Uint8Array } {
  const part = (jwk: Record<string, unknown>, name: string) =>
    new Uint8Array(Buffer.from(jwk[name] as string, 'base64url'))
  const encode = (entries: [number, number | Uint8Array][]) => isoCBOR.encode(new Map(entries))
  if (alg === 'ES256') {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>
    return {
      privateKey,
      cose: encode([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, part(jwk, 'x')],
        [-3, part(jwk, 'y')],
      ]),
    }
  }
  if (alg === 'EdDSA') {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>
    return {
      privateKey,
      cose: encode([
        [1, 1],
        [3, -8],
        [-1, 6],
        [-2, part(jwk, 'x')],
      ]),
    }
  }
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>
  return {
    privateKey,
    cose: encode([
      [1, 3],
      [3, -257],
      [-1, part(jwk, 'n')],
      [-2, part(jwk, 'e')],
    ]),
  }
}

export class SoftAuthenticator {
  readonly credentialId = b64(randomBytes(32))
  readonly publicKey: Uint8Array
  /** Set by `create`, as a discoverable credential keeps it. */
  userHandle: string | null = null
  /** 0 = it does not count (a synced passkey). */
  counter: number
  readonly #privateKey: KeyObject
  readonly #synced: boolean

  constructor(
    readonly algorithm: Algorithm = 'ES256',
    opts: { counter?: number; synced?: boolean } = {},
  ) {
    const { privateKey, cose } = keyPair(algorithm)
    this.#privateKey = privateKey
    this.publicKey = cose
    this.counter = opts.counter ?? 1
    this.#synced = opts.synced ?? false
  }

  #flags(o: Overrides, attested: boolean): number {
    const synced = this.#synced ? 0x08 | 0x10 : 0
    return (
      (o.userPresent === false ? 0 : 1) | (o.userVerified === false ? 0 : 4) | synced | (attested ? 0x40 : 0)
    )
  }

  #authData(rpId: string, o: Overrides, attested?: Buffer): Buffer {
    const counter = Buffer.alloc(4)
    counter.writeUInt32BE(o.counter ?? this.counter)
    const head = [sha256(o.rpId ?? rpId), Buffer.from([this.#flags(o, attested !== undefined)]), counter]
    return Buffer.concat(attested ? [...head, attested] : head)
  }

  #clientData(type: string, challenge: string, o: Overrides): Buffer {
    return Buffer.from(
      JSON.stringify({
        type: o.type ?? type,
        challenge: o.challenge ?? challenge,
        origin: o.origin ?? TEST_ORIGIN,
        crossOrigin: false,
      }),
    )
  }

  /** navigator.credentials.create() */
  create(options: PasskeyCreationOptionsJson, o: Overrides = {}): PasskeyRegistrationJson {
    const rawId = Buffer.from(this.credentialId, 'base64url')
    const length = Buffer.alloc(2)
    length.writeUInt16BE(rawId.length)
    const attested = Buffer.concat([Buffer.alloc(16), length, rawId, this.publicKey])
    const authData = this.#authData(options.rp.id ?? '', o, attested)
    this.userHandle = options.user.id
    const id = o.id ?? this.credentialId
    return {
      id,
      rawId: id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(this.#clientData('webauthn.create', options.challenge, o)),
        attestationObject: b64(
          isoCBOR.encode(
            new Map<string, string | Uint8Array | Map<string, string>>([
              ['fmt', 'none'],
              ['attStmt', new Map()],
              ['authData', new Uint8Array(authData)],
            ]),
          ),
        ),
        transports: ['internal'],
      },
    }
  }

  /** navigator.credentials.get(). Counts up, unless the authenticator does not count. */
  get(options: PasskeyRequestOptionsJson, o: Overrides = {}): PasskeyAssertionJson {
    if (this.counter > 0 && o.counter === undefined) this.counter++
    const authData = this.#authData(options.rpId ?? '', o)
    const clientData = this.#clientData('webauthn.get', options.challenge, o)
    const key = o.wrongKey ? keyPair(this.algorithm).privateKey : this.#privateKey
    const signed = Buffer.concat([authData, sha256(clientData)])
    const handle = o.userHandle === undefined ? this.userHandle : o.userHandle
    const id = o.id ?? this.credentialId
    return {
      id,
      rawId: id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(clientData),
        authenticatorData: b64(authData),
        signature: b64(sign(this.algorithm === 'EdDSA' ? null : 'sha256', signed, key)),
        ...(handle === null ? {} : { userHandle: handle }),
      },
    }
  }
}
