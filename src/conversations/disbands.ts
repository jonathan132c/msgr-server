import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { FastifyInstance } from 'fastify'
import { authenticatedDevice } from '../auth/device-auth.js'
import { withTransaction } from '../db/pool.js'
import { ACI_PATTERN } from '../messages/routes.js'
import { API_PREFIX, noQuery, sendError } from '../server/http.js'

interface Disband {
  id: string
  kind: 'direct' | 'group'
  target: string
  cutoff: number
}

interface Pending extends Omit<Disband, 'cutoff'> {
  cutoff: string
}

const PAGE_SIZE = 100
const PATH = `${API_PREFIX}/conversation-disbands`
const uuid = { type: 'string', pattern: ACI_PATTERN } as const
const eventSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'kind', 'target', 'cutoff'],
  properties: { id: uuid, kind: { enum: ['direct', 'group'] }, target: uuid, cutoff: { type: 'integer', minimum: 0 } },
} as const

async function event(tx: PoolClient, kind: Disband['kind'], target: string): Promise<Disband> {
  const { rows } = await tx.query<{ cutoff: string }>(
    'SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS cutoff',
  )
  return { id: randomUUID(), kind, target, cutoff: Number(rows[0]!.cutoff) }
}

const insert = `INSERT INTO conversation_disbands (aci, device_id, kind, target, id, cutoff)`
const replace = `ON CONFLICT (aci, device_id, kind, target) DO UPDATE
  SET id = EXCLUDED.id, cutoff = EXCLUDED.cutoff
  WHERE conversation_disbands.cutoff <= EXCLUDED.cutoff`

/** Record the deletion for the roster in the transaction that deletes the group. */
export async function queueGroupDisband(tx: PoolClient, groupId: string): Promise<void> {
  const { id, cutoff } = await event(tx, 'group', groupId)
  // Lock the selected devices before inserting so a racing unlink can neither
  // strand a queue row nor fail the entire disband's foreign-key check.
  await tx.query(
    `${insert}
     SELECT d.aci, d.device_id, 'group', $1, $2, $3
     FROM group_members m JOIN devices d ON d.aci = m.aci
     WHERE m.group_id = $1
     ORDER BY d.aci, d.device_id
     FOR KEY SHARE OF d
     ${replace}`,
    [groupId, id, cutoff],
  )
}

async function queueDirectDisband(pool: Pool, caller: string, peer: string): Promise<Disband> {
  return withTransaction(pool, async (tx) => {
    const deletion = await event(tx, 'direct', peer)
    // A closed peer account has no recipient. The caller still receives the
    // local wipe response without retaining rows for arbitrary missing peers.
    await tx.query(
      `${insert}
       SELECT d.aci, d.device_id, 'direct', CASE WHEN d.aci = $1 THEN $2::uuid ELSE $1::uuid END, $3, $4
       FROM devices d
       WHERE d.aci IN ($1, $2) AND EXISTS (SELECT 1 FROM accounts WHERE aci = $2)
       ORDER BY d.aci, d.device_id
       FOR KEY SHARE OF d
       ${replace}`,
      [caller, peer, deletion.id, deletion.cutoff],
    )
    return deletion
  })
}

/** Disband applies only to the authenticated caller's own 1:1 chat with the given peer. */
export function registerConversationDisbandRoutes(scope: FastifyInstance, pool: Pool): void {
  scope.post<{ Body: { peer: string } }>(`${PATH}/direct`, {
    schema: {
      querystring: noQuery,
      body: { type: 'object', additionalProperties: false, required: ['peer'], properties: { peer: uuid } },
      response: { 200: eventSchema },
    },
  }, async (request, reply) => {
    const { aci } = authenticatedDevice(request)
    const peer = request.body.peer.toLowerCase()
    if (aci === peer) return sendError(request, reply, 400, 'VALIDATION_FAILED', 'cannot disband a chat with yourself')
    return reply.header('cache-control', 'no-store').send(await queueDirectDisband(pool, aci, peer))
  })

  scope.get(PATH, {
    schema: {
      querystring: noQuery,
      response: {
        200: { type: 'object', required: ['events'], properties: { events: { type: 'array', maxItems: PAGE_SIZE, items: eventSchema } } },
      },
    },
  }, async (request, reply) => {
    const { aci, deviceId } = authenticatedDevice(request)
    const { rows } = await pool.query<Pending>(
      `SELECT id, kind, target, cutoff FROM conversation_disbands
       WHERE aci = $1 AND device_id = $2 ORDER BY cutoff, id LIMIT $3`,
      [aci, deviceId, PAGE_SIZE],
    )
    return reply.header('cache-control', 'no-store').send({ events: rows.map((row) => ({ ...row, cutoff: Number(row.cutoff) })) })
  })

  scope.delete<{ Params: { id: string } }>(`${PATH}/:id`, {
    // An event id is shared by the devices involved in the disband.
    logLevel: 'warn',
    schema: {
      querystring: noQuery,
      params: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: uuid } },
      response: { 204: { type: 'null' } },
    },
  }, async (request, reply) => {
    const { aci, deviceId } = authenticatedDevice(request)
    await pool.query('DELETE FROM conversation_disbands WHERE aci = $1 AND device_id = $2 AND id = $3', [aci, deviceId, request.params.id])
    return reply.status(204).send()
  })
}
