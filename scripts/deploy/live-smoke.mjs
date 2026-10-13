// Opt-in production smoke. Use only disposable accounts supplied by the live client harness.
// Never prints credentials, presigned URLs, identifiers, or ciphertext.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { PrivateKey } from '@signalapp/libsignal-client'
import WebSocket from 'ws'

const root = process.env.MSGR_LIVE_DIR
assert(root, 'MSGR_LIVE_DIR must name the private disposable-account directory')
const read = async name => JSON.parse(await readFile(`${root}/${name}.json`, 'utf8'))
const { baseURL } = await read('ios-session')
assert.equal(new URL(baseURL).protocol, 'https:')
const a = await read('ios-ready')
const b = await read('android-ready')
const auth = c => `Basic ${Buffer.from(`${c.aci}.${c.deviceId ?? 1}:${c.password}`).toString('base64')}`
const checks = []
const pass = name => { checks.push(name); console.log(`PASS ${name}`) }
async function request(method, path, body, credential = a, status = 200, extra = {}) {
  const headers = { ...extra }
  if (credential) headers.authorization = auth(credential)
  if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${baseURL}/v1${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  })
  assert.equal(response.status, status, `${method} route status`)
  const text = await response.text()
  return text ? JSON.parse(text) : undefined
}
async function upload(grant, bytes) {
  const response = await fetch(grant.uploadUrl, {
    method: 'PUT', headers: grant.uploadHeaders, body: bytes, signal: AbortSignal.timeout(15000),
  })
  assert.equal(response.status, 200, 'private object upload')
}
async function download(url, bytes) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) })
  assert.equal(response.status, 200, 'signed object download')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)
  const unsigned = new URL(url); unsigned.search = ''
  assert.equal((await fetch(unsigned, { signal: AbortSignal.timeout(15000) })).status, 403)
}

await request('GET', '/messages', undefined, null, 401)
pass('unauthenticated mailbox denied')
const reserved = await request('PUT', '/accounts/username/reserve', { nickname: `proof_${randomBytes(5).toString('hex')}` })
await request('PUT', '/accounts/username/confirm', { reservationToken: reserved.reservationToken }, a, 204)
const digest = createHash('sha256').update(reserved.username.toLowerCase()).digest('hex')
assert.equal((await request('GET', `/accounts/username/${digest}`, undefined, b)).aci, a.aci)
const opaque = randomBytes(40).toString('base64url')
const link = await request('POST', '/accounts/username/link', { usernameCiphertext: opaque })
assert.equal((await request('GET', `/accounts/username/link/${link.linkId}`, undefined, null)).usernameCiphertext, opaque)
await request('DELETE', '/accounts/username/link', undefined, a, 204)
await request('GET', `/accounts/username/link/${link.linkId}`, undefined, null, 404)
await request('DELETE', '/accounts/username', undefined, a, 204)
await request('GET', `/accounts/username/${digest}`, undefined, b, 404)
pass('username reserve, confirm, hash lookup, encrypted link, revocation')

await request('PUT', '/accounts/registration-lock', { pin: '938571' }, a, 204)
await request('DELETE', '/accounts/registration-lock', undefined, a, 204)
await request('PUT', '/accounts/discoverability', { byNumber: false }, a, 204)
pass('registration lock and discoverability settings')

const bytes = randomBytes(1024)
const attachment = await request('POST', '/attachments/upload-url', { contentLength: bytes.length })
await upload(attachment, bytes)
const attachmentGet = await request('GET', `/attachments/${attachment.attachmentId}/download-url`, undefined, b)
await download(attachmentGet.downloadUrl, bytes)
const avatar = await request('POST', '/profile/avatar/upload-url', { contentLength: bytes.length })
await upload(avatar, bytes)
const profile = { nameCiphertext: randomBytes(32).toString('base64'), aboutCiphertext: randomBytes(40).toString('base64'), avatarKey: avatar.avatarKey }
await request('PUT', '/profile', profile, a, 204)
const fetchedProfile = await request('GET', `/profile/${a.aci}`, undefined, b)
assert.equal(fetchedProfile.nameCiphertext, profile.nameCiphertext)
await download(fetchedProfile.avatarUrl, bytes)
pass('private attachment and encrypted profile/avatar round trips')

const permissions = Object.fromEntries(['addMembers', 'sendMessages', 'editInfo', 'pinMessages'].map(k => [k, 'admins']))
const group = await request('POST', '/groups', { members: [{ aci: a.aci, role: 'admin' }, { aci: b.aci, role: 'member' }], permissions, stateCiphertext: bytes.toString('base64') })
assert.equal((await request('GET', `/groups/${group.id}`, undefined, b)).stateCiphertext, bytes.toString('base64'))
const change = { revision: group.revision, stateCiphertext: randomBytes(32).toString('base64') }
await request('PATCH', `/groups/${group.id}`, change, b, 403)
const updated = await request('PATCH', `/groups/${group.id}`, change)
assert.equal(updated.revision, group.revision + 1)
await request('PATCH', `/groups/${group.id}`, change, a, 409)
pass('group encrypted state, member permissions, optimistic revision conflict')

const code = await request('POST', '/devices/link-code')
const linkedPassword = randomUUID() + randomUUID()
const linked = await request('PUT', '/devices/link', { linkCode: code.linkCode, registrationId: 123, device: { name: 'Disposable live proof', password: linkedPassword } }, null)
assert.equal(linked.aci, a.aci)
assert((await request('GET', '/devices')).devices.some(d => d.deviceId === linked.deviceId))
await request('DELETE', `/devices/${linked.deviceId}`, undefined, a, 204)
await request('GET', '/devices', undefined, { ...linked, password: linkedPassword }, 401)
pass('device link, list, unlink and revoked credential denial')

const bundle = await request('GET', `/keys/${b.aci}/*`)
const batch = { timestamp: Date.now(), messages: bundle.devices.map(d => ({ destinationDeviceId: d.deviceId, destinationRegistrationId: d.registrationId, type: 'ciphertext', content: bytes.toString('base64') })) }
await request('PUT', `/accounts/blocks/${a.aci}`, undefined, b, 204)
assert((await request('GET', '/accounts/blocks', undefined, b)).blocks.includes(a.aci))
await request('PUT', `/messages/${b.aci}`, batch)
assert.equal((await request('GET', '/messages', undefined, b)).messages.length, 0)
await request('DELETE', `/accounts/blocks/${a.aci}`, undefined, b, 204)
pass('block list and silent message drop')

const socket = new WebSocket(`${baseURL.replace('https:', 'wss:')}/v1/websocket`, { headers: { authorization: auth(b) }, handshakeTimeout: 15000 })
try {
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
  const envelopePromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('websocket delivery timeout')), 15000)
    socket.once('message', data => { clearTimeout(timer); resolve(JSON.parse(data.toString())) })
  })
  await request('PUT', `/messages/${b.aci}`, batch)
  const envelope = await envelopePromise
  assert.equal(envelope.sourceAci, a.aci)
  assert.equal(envelope.content, bytes.toString('base64'))
  socket.send(JSON.stringify({ ack: envelope.guid }))
  let empty = false
  for (let i = 0; i < 20; i++) {
    if ((await request('GET', '/messages', undefined, b)).messages.length === 0) { empty = true; break }
    await new Promise(r => setTimeout(r, 100))
  }
  assert(empty, 'socket acknowledgement must remove the durable envelope')
} finally { socket.close() }
pass('WSS delivery and acknowledgement removes durable mailbox envelope')

const turn = await request('GET', '/calling/turn')
assert(turn.uris.some(uri => uri.startsWith('turns:')))
assert.equal(turn.ttl, 3600)
await writeFile(`${root}/turn.json`, JSON.stringify(turn), { mode: 0o600 })
pass('authenticated expiring TURN credentials')

const key = PrivateKey.generate()
const backupId = randomBytes(16).toString('base64')
await request('PUT', '/backups/auth', { publicKey: Buffer.from(key.getPublicKey().serialize()).toString('base64') }, null, 204, { 'x-backup-id': backupId })
async function backup(method, path, body, status = 200, signingKey = key) {
  const timestamp = String(Date.now())
  const hash = createHash('sha256').update(body === undefined ? '' : JSON.stringify(body)).digest('hex')
  const signature = Buffer.from(signingKey.sign(Buffer.from(`${method}\n/v1${path}\n${timestamp}\n${hash}`))).toString('base64')
  return request(method, path, body, null, status, { 'x-backup-id': backupId, 'x-backup-timestamp': timestamp, 'x-backup-signature': signature })
}
await backup('GET', '/backups/info', undefined, 401, PrivateKey.generate())
const backupUpload = await backup('POST', '/backups/upload-url', { contentLength: bytes.length })
await upload(backupUpload, bytes)
const info = await backup('GET', '/backups/info')
assert.equal(info.archiveBytes, bytes.length)
await download(info.archiveDownloadUrl, bytes)
await backup('DELETE', '/backups', undefined, 204)
await backup('GET', '/backups/info', undefined, 404)
pass('recovery-key signed backup upload, restore bytes, wrong-key refusal and deletion')
await writeFile(`${root}/server-result.json`, JSON.stringify({ result: 'passed', checks }, null, 2), { mode: 0o600 })
