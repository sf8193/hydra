// Web Push as Apple and Google take it: the message encrypted for one phone (RFC 8291) and signed as this server (VAPID). Pure.

import { createCipheriv, createECDH, createPrivateKey, hkdfSync, sign, type ECDH } from 'crypto'

/** What the service is told of who sends: an address that names nobody, since they ask only for a URL. */
const SUBJECT = 'https://example.com'
const TOKEN_LIFE_S = 12 * 3600

export type Phone = { endpoint: string; p256dh: string; auth: string }
/** The server's key pair, base64url, as it is stored. */
export type VapidKeys = { publicKey: string; privateKey: string }

const bytes = (s: string) => Buffer.from(s, 'base64url')
const base64 = (b: Buffer | string) => Buffer.from(b).toString('base64url')

export function newVapidKeys(): VapidKeys {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  return { publicKey: base64(ecdh.getPublicKey()), privateKey: base64(ecdh.getPrivateKey()) }
}

/** The body of an `aes128gcm` push. `sender` and `salt` are new for every message. */
export function encrypt(text: string, phone: Pick<Phone, 'p256dh' | 'auth'>, sender: ECDH, salt: Buffer): Buffer {
  const theirs = bytes(phone.p256dh), ours = sender.getPublicKey()
  const derive = (ikm: Buffer, salt: Buffer, info: Buffer | string, length: number) => Buffer.from(hkdfSync('sha256', ikm, salt, info, length))
  const ikm = derive(sender.computeSecret(theirs), bytes(phone.auth), Buffer.concat([Buffer.from('WebPush: info\0'), theirs, ours]), 32)
  const cipher = createCipheriv('aes-128-gcm', derive(ikm, salt, 'Content-Encoding: aes128gcm\0', 16), derive(ikm, salt, 'Content-Encoding: nonce\0', 12))
  // One record: the salt, its size, our public key, then the text with the last-record mark.
  const header = Buffer.concat([salt, Buffer.from([0, 0, 0x10, 0, ours.length]), ours])
  return Buffer.concat([header, cipher.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()])
}

/** The `Authorization` header for a push to `audience`, the origin of the phone's address. */
export function authorization(keys: VapidKeys, audience: string, nowS: number): string {
  const pub = bytes(keys.publicKey)
  const key = createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: keys.privateKey, x: base64(pub.subarray(1, 33)), y: base64(pub.subarray(33)) } })
  const unsigned = `${base64(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))}.${base64(JSON.stringify({ aud: audience, exp: nowS + TOKEN_LIFE_S, sub: SUBJECT }))}`
  return `vapid t=${unsigned}.${base64(sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' }))}, k=${keys.publicKey}`
}
