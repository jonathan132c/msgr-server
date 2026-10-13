import { describe, expect, it } from 'vitest'
import { testConfig } from '../testing/fixtures.js'
import {
  ATTACHMENT_MAX_BYTES,
  AVATAR_MAX_BYTES,
  BACKUP_ARCHIVE_MAX_BYTES,
  BACKUP_FREE_ARCHIVE_MAX_BYTES,
  BACKUP_MEDIA_MAX_BYTES,
  InMemoryObjectStore,
  ObjectStoreError,
  ObjectStoreUnavailableError,
  S3ObjectStore,
  UnconfiguredObjectStore,
  createObjectStore,
  objectMaxBytes,
  presignS3Url,
} from './object-store.js'
import type { ObjectStoreFetch } from './object-store.js'

const S3_CONFIG = {
  endpoint: 'https://s3.example.test',
  region: 'eu-west-1',
  bucket: 'msgr-avatars',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'test-secret-not-a-real-key',
} as const

const AT = new Date('2026-10-08T12:00:00Z')
const KEY = 'avatars/7c3f2a0e-1b2c-4d5e-8f90-123456789abc/AAAAAAAAAAAAAAAAAAAAAA'
const ATTACHMENT_KEY = 'attachments/3d1c9a7e-5b2f-4c8d-9e0a-1f2b3c4d5e6f'

describe('objectMaxBytes (MSGR-5.1-SERVER)', () => {
  it('caps by the key\'s server-minted prefix: 1 MiB for an avatar, 100 MiB for an attachment', () => {
    expect(objectMaxBytes(KEY)).toBe(AVATAR_MAX_BYTES)
    expect(objectMaxBytes(ATTACHMENT_KEY)).toBe(104_857_600)
    expect(ATTACHMENT_MAX_BYTES).toBe(100 * 1024 * 1024)
  })

  it('MSGR-9.1: caps a backup archive at 5 GiB and a backup media object at a re-sealed 100 MiB attachment', () => {
    const archive = 'backups/2f1c9a7e-5b2f-4c8d-9e0a-1f2b3c4d5e6f/archive'
    const media = 'backup-media/2f1c9a7e-5b2f-4c8d-9e0a-1f2b3c4d5e6f/AbC_-123'
    expect(BACKUP_ARCHIVE_MAX_BYTES).toBe(5 * 1024 ** 3)
    expect(BACKUP_FREE_ARCHIVE_MAX_BYTES).toBe(100 * 1024 * 1024)
    // 100 MiB plaintext + 12-byte base nonce + 101 chunk tags of 16 bytes.
    expect(BACKUP_MEDIA_MAX_BYTES).toBe(104_857_600 + 12 + 1616)
    expect(objectMaxBytes(archive)).toBe(BACKUP_ARCHIVE_MAX_BYTES)
    expect(objectMaxBytes(media)).toBe(BACKUP_MEDIA_MAX_BYTES)
    const store = new S3ObjectStore(S3_CONFIG, { now: () => AT })
    expect(store.signedUploadUrl(archive, BACKUP_ARCHIVE_MAX_BYTES, 3600).headers['content-length']).toBe('5368709120')
    expect(() => store.signedUploadUrl(archive, BACKUP_ARCHIVE_MAX_BYTES + 1, 3600)).toThrow(RangeError)
    expect(store.signedUploadUrl(media, BACKUP_MEDIA_MAX_BYTES, 3600).headers['content-length']).toBe(String(BACKUP_MEDIA_MAX_BYTES))
    expect(() => store.signedUploadUrl(media, BACKUP_MEDIA_MAX_BYTES + 1, 3600)).toThrow(RangeError)
  })

  it.each(['other/x', 'attachment/x', 'backup/x', 'backupmedia/x', 'x', '', 'toString/x', '__proto__/x'])('has no cap for the unknown prefix %j', (key) => {
    expect(objectMaxBytes(key)).toBeUndefined()
  })
})

describe('presignS3Url (SigV4 query presigning)', () => {
  it('matches a presigned GET produced by an independent SigV4 implementation (aws-cli / botocore)', () => {
    // Reference generated once, offline, with the dummy credentials above:
    //   AWS_ACCESS_KEY_ID=AKIDEXAMPLE AWS_SECRET_ACCESS_KEY=test-secret-not-a-real-key \
    //   aws s3 presign s3://msgr-avatars/<KEY> --expires-in 600 --region eu-west-1 \
    //     --endpoint-url https://s3.example.test   (s3.addressing_style = path)
    // so the hand-rolled signer is checked against code it shares nothing with.
    const store = new S3ObjectStore(S3_CONFIG, { now: () => new Date('2026-10-08T16:28:56Z') })
    expect(store.signedGetUrl(KEY, 600)).toBe(
      `https://s3.example.test/msgr-avatars/${KEY}?X-Amz-Algorithm=AWS4-HMAC-SHA256` +
        '&X-Amz-Credential=AKIDEXAMPLE%2F20261008%2Feu-west-1%2Fs3%2Faws4_request' +
        '&X-Amz-Date=20261008T162856Z&X-Amz-Expires=600&X-Amz-SignedHeaders=host' +
        '&X-Amz-Signature=bf2f1fb9ae55584c31fa9c6bb5707b127d8f7113c77818773a87b726ae46e998',
    )
  })
})

describe('S3ObjectStore', () => {
  const store = new S3ObjectStore(S3_CONFIG, { now: () => AT })

  it('AC2: the upload URL is a path-style PUT whose signature covers content-length, capped at 1 MiB', () => {
    const upload = store.signedUploadUrl(KEY, AVATAR_MAX_BYTES, 300)
    const url = new URL(upload.url)
    expect(`${url.origin}${url.pathname}`).toBe(`https://s3.example.test/msgr-avatars/${KEY}`)
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;host')
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300')
    expect(url.searchParams.get('X-Amz-Credential')).toBe('AKIDEXAMPLE/20261008/eu-west-1/s3/aws4_request')
    expect(upload.headers).toEqual({ 'content-length': String(AVATAR_MAX_BYTES) })

    // The signature is a function of the content-length value: re-signing the
    // same request for one more byte gives a different signature, so the store
    // refuses a 1 MiB + 1 byte body sent against this URL.
    const resign = (length: number) => new URL(presignS3Url({
      method: 'PUT',
      url: new URL(`https://s3.example.test/msgr-avatars/${KEY}`),
      region: S3_CONFIG.region,
      accessKeyId: S3_CONFIG.accessKeyId,
      secretAccessKey: S3_CONFIG.secretAccessKey,
      at: AT,
      expiresSeconds: 300,
      headers: { 'content-length': String(length) },
    })).searchParams.get('X-Amz-Signature')
    const signature = url.searchParams.get('X-Amz-Signature')
    expect(signature).toMatch(/^[0-9a-f]{64}$/)
    expect(resign(AVATAR_MAX_BYTES)).toBe(signature)
    expect(resign(AVATAR_MAX_BYTES + 1)).not.toBe(signature)
  })

  it.each([0, AVATAR_MAX_BYTES + 1, 1.5])('AC2: refuses to sign an upload of %s bytes', (length) => {
    expect(() => store.signedUploadUrl(KEY, length, 300)).toThrow(RangeError)
  })

  it('MSGR-5.1 AC1: an attachment upload URL\'s signature covers a content-length capped at 100 MiB, valid 1 hour', () => {
    const upload = store.signedUploadUrl(ATTACHMENT_KEY, ATTACHMENT_MAX_BYTES, 3600)
    const url = new URL(upload.url)
    expect(`${url.origin}${url.pathname}`).toBe(`https://s3.example.test/msgr-avatars/${ATTACHMENT_KEY}`)
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;host')
    expect(url.searchParams.get('X-Amz-Expires')).toBe('3600')
    expect(upload.headers).toEqual({ 'content-length': '104857600' })
    const resign = (length: number) => new URL(presignS3Url({
      method: 'PUT',
      url: new URL(`https://s3.example.test/msgr-avatars/${ATTACHMENT_KEY}`),
      region: S3_CONFIG.region,
      accessKeyId: S3_CONFIG.accessKeyId,
      secretAccessKey: S3_CONFIG.secretAccessKey,
      at: AT,
      expiresSeconds: 3600,
      headers: { 'content-length': String(length) },
    })).searchParams.get('X-Amz-Signature')
    const signature = url.searchParams.get('X-Amz-Signature')
    expect(resign(ATTACHMENT_MAX_BYTES)).toBe(signature)
    expect(resign(ATTACHMENT_MAX_BYTES + 1)).not.toBe(signature)
    // A 100 MiB + 1 byte attachment is never signed at all.
    expect(() => store.signedUploadUrl(ATTACHMENT_KEY, ATTACHMENT_MAX_BYTES + 1, 3600)).toThrow(RangeError)
  })

  it('keeps the 1 MiB avatar cap: a 2 MiB avatar is refused while a 2 MiB attachment is signed', () => {
    expect(() => store.signedUploadUrl(KEY, 2 * AVATAR_MAX_BYTES, 300)).toThrow(RangeError)
    expect(store.signedUploadUrl(ATTACHMENT_KEY, 2 * AVATAR_MAX_BYTES, 3600).headers).toEqual({ 'content-length': String(2 * AVATAR_MAX_BYTES) })
  })

  it('refuses to sign an upload for a key with no known prefix (fail loud, never uncapped)', () => {
    expect(() => store.signedUploadUrl('other/x', 1, 300)).toThrow(RangeError)
  })

  it('signs a 10-minute GET over host only', () => {
    const url = new URL(store.signedGetUrl(KEY, 600))
    expect(url.pathname).toBe(`/msgr-avatars/${KEY}`)
    expect(url.searchParams.get('X-Amz-Expires')).toBe('600')
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('host')
  })

  it('keeps an endpoint path prefix and its port in the signed URL', () => {
    const prefixed = new S3ObjectStore({ ...S3_CONFIG, endpoint: 'http://minio.local:9000/s3/' }, { now: () => AT })
    const url = new URL(prefixed.signedGetUrl(KEY, 600))
    expect(url.host).toBe('minio.local:9000')
    expect(url.pathname).toBe(`/s3/msgr-avatars/${KEY}`)
  })

  it('deletes with a presigned DELETE through the injected fetch, accepting 204 and 404', async () => {
    const calls: Array<{ url: string, method: string }> = []
    let status = 204
    const fetchFn: ObjectStoreFetch = async (url, init) => {
      calls.push({ url, method: init.method })
      return { status }
    }
    const deleting = new S3ObjectStore(S3_CONFIG, { now: () => AT, fetch: fetchFn })
    await deleting.deleteObject(KEY)
    status = 404
    await deleting.deleteObject(KEY)
    expect(calls).toHaveLength(2)
    expect(calls[0]?.method).toBe('DELETE')
    const url = new URL(calls[0]?.url ?? '')
    expect(url.pathname).toBe(`/msgr-avatars/${KEY}`)
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('rejects a delete the store refuses, naming only the status', async () => {
    const deleting = new S3ObjectStore(S3_CONFIG, { now: () => AT, fetch: async () => ({ status: 403 }) })
    await expect(deleting.deleteObject(KEY)).rejects.toThrow(ObjectStoreError)
    await expect(deleting.deleteObject(KEY)).rejects.toThrow('object store answered 403')
  })

  it('never puts the secret access key in a URL', () => {
    expect(store.signedUploadUrl(KEY, 10, 300).url).not.toContain(S3_CONFIG.secretAccessKey)
    expect(store.signedGetUrl(KEY, 600)).not.toContain(S3_CONFIG.secretAccessKey)
  })
})

describe('InMemoryObjectStore', () => {
  it('AC2: refuses a 1 MiB + 1 byte PUT to its upload URL', () => {
    const store = new InMemoryObjectStore()
    const upload = store.signedUploadUrl(KEY, AVATAR_MAX_BYTES, 300)
    expect(store.putViaUploadUrl(upload.url, Buffer.alloc(AVATAR_MAX_BYTES + 1))).toBe('too-large')
    expect(store.keys()).toEqual([])
    // Exactly 1 MiB is accepted.
    expect(store.putViaUploadUrl(upload.url, Buffer.alloc(AVATAR_MAX_BYTES))).toBe('stored')
    expect(store.keys()).toEqual([KEY])
  })

  it('MSGR-5.1 AC1: refuses a 100 MiB + 1 byte PUT to an attachment upload URL and stores exactly 100 MiB', () => {
    const store = new InMemoryObjectStore()
    const upload = store.signedUploadUrl(ATTACHMENT_KEY, ATTACHMENT_MAX_BYTES, 3600)
    const big = Buffer.alloc(ATTACHMENT_MAX_BYTES + 1)
    expect(store.putViaUploadUrl(upload.url, big)).toBe('too-large')
    expect(store.keys()).toEqual([])
    expect(store.putViaUploadUrl(upload.url, big.subarray(0, ATTACHMENT_MAX_BYTES))).toBe('stored')
    expect(store.keys()).toEqual([ATTACHMENT_KEY])
  })

  it('stores a 2 MiB attachment but still refuses a 1 MiB + 1 byte avatar body', () => {
    const store = new InMemoryObjectStore()
    const body = Buffer.alloc(2 * AVATAR_MAX_BYTES)
    expect(store.putViaUploadUrl(store.signedUploadUrl(ATTACHMENT_KEY, body.length, 3600).url, body)).toBe('stored')
    const avatar = store.signedUploadUrl(KEY, AVATAR_MAX_BYTES, 300)
    expect(store.putViaUploadUrl(avatar.url, Buffer.alloc(AVATAR_MAX_BYTES + 1))).toBe('too-large')
    expect(store.keys()).toEqual([ATTACHMENT_KEY])
  })

  it('refuses a body PUT to a URL whose key has no known prefix, and never signs one', () => {
    const store = new InMemoryObjectStore()
    expect(() => store.signedUploadUrl('other/x', 1, 300)).toThrow(RangeError)
    expect(store.putViaUploadUrl('http://object-store.invalid/other/x?op=put', Buffer.from('a'))).toBe('too-large')
    expect(store.keys()).toEqual([])
  })

  it('refuses a body whose length differs from the signed one, a tampered URL and an expired one', () => {
    let now = AT.getTime()
    const store = new InMemoryObjectStore({ now: () => now })
    const upload = store.signedUploadUrl(KEY, 4, 300)
    expect(store.putViaUploadUrl(upload.url, Buffer.from('abc'))).toBe('length-mismatch')
    expect(store.putViaUploadUrl(upload.url.replace('length=4', 'length=3'), Buffer.from('abc'))).toBe('bad-signature')
    // A GET URL is not an upload URL.
    expect(store.putViaUploadUrl(store.signedGetUrl(KEY, 600), Buffer.from('abcd'))).toBe('bad-signature')
    now += 301_000
    expect(store.putViaUploadUrl(upload.url, Buffer.from('abcd'))).toBe('expired')
    expect(store.keys()).toEqual([])
  })

  it('serves an object through its signed GET URL until it is deleted', async () => {
    const store = new InMemoryObjectStore()
    const upload = store.signedUploadUrl(KEY, 4, 300)
    expect(store.putViaUploadUrl(upload.url, Buffer.from('abcd'))).toBe('stored')
    const get = store.signedGetUrl(KEY, 600)
    expect(store.getViaUrl(get)?.toString()).toBe('abcd')
    await store.deleteObject(KEY)
    expect(store.getViaUrl(get)).toBeUndefined()
    expect(store.keys()).toEqual([])
  })
})

describe('createObjectStore', () => {
  it('is S3 when OBJECT_STORE_* is configured', () => {
    const config = testConfig({
      OBJECT_STORE_ENDPOINT: S3_CONFIG.endpoint,
      OBJECT_STORE_REGION: S3_CONFIG.region,
      OBJECT_STORE_BUCKET: S3_CONFIG.bucket,
      OBJECT_STORE_ACCESS_KEY_ID: S3_CONFIG.accessKeyId,
      OBJECT_STORE_SECRET_ACCESS_KEY: S3_CONFIG.secretAccessKey,
    })
    expect(createObjectStore(config)).toBeInstanceOf(S3ObjectStore)
  })

  it('fails every call loudly when OBJECT_STORE_* is unset', async () => {
    const store = createObjectStore(testConfig())
    expect(store).toBeInstanceOf(UnconfiguredObjectStore)
    expect(() => store.signedUploadUrl(KEY, 1, 300)).toThrow(ObjectStoreUnavailableError)
    expect(() => store.signedGetUrl(KEY, 600)).toThrow(ObjectStoreUnavailableError)
    await expect(store.deleteObject(KEY)).rejects.toThrow(ObjectStoreUnavailableError)
  })
})
