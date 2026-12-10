import { randomUUID } from 'node:crypto'
import { BlockList, isIPv4 } from 'node:net'
import Fastify from 'fastify'
import type { FastifyError, FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { AccountStore } from '../accounts/account-store.js'
import { registerBlockRoutes } from '../accounts/block-routes.js'
import { BlockStore } from '../accounts/block-store.js'
import { registerAccountRoutes } from '../accounts/routes.js'
import { registerUsernameLinkOwnerRoutes, registerUsernameLinkResolveRoute } from '../accounts/username-link-routes.js'
import { UsernameLinkStore } from '../accounts/username-link-store.js'
import { registerUsernameRoutes } from '../accounts/username-routes.js'
import { UsernameStore } from '../accounts/username-store.js'
import { AttachmentStore } from '../attachments/attachment-store.js'
import { registerAttachmentRoutes } from '../attachments/routes.js'
import { installDeviceAuth } from '../auth/device-auth.js'
import { BackupStore } from '../backups/backup-store.js'
import { registerBackupRoutes } from '../backups/routes.js'
import { StubSubscriptionProvider } from '../backups/subscriptions.js'
import type { SubscriptionProvider } from '../backups/subscriptions.js'
import { registerCallingRoutes } from '../calling/routes.js'
import { TurnCredentialIssuer } from '../calling/turn.js'
import { registerClientConfigRoutes } from '../clientconfig/routes.js'
import { rateLimitHooks } from '../auth/rate-limit.js'
import { installCompatGate } from '../compat/policy.js'
import { configDigest } from '../config.js'
import type { Config } from '../config.js'
import { ConnectionRegistry, installWebsocketDelivery } from '../delivery/websocket.js'
import { DeviceStore } from '../devices/device-store.js'
import { registerConversationDisbandRoutes } from '../conversations/disbands.js'
import { registerDeviceLinkRoute, registerDeviceRoutes } from '../devices/routes.js'
import { DiscoveryStore } from '../discovery/discovery-store.js'
import { registerDiscoveryRoutes } from '../discovery/routes.js'
import { GroupStore } from '../groups/group-store.js'
import { registerGroupRoutes } from '../groups/routes.js'
import { KeyStore } from '../keys/key-store.js'
import { registerKeyRoutes } from '../keys/routes.js'
import { MessageStore } from '../messages/message-store.js'
import { MailboxNotifier } from '../messages/notifier.js'
import { registerMessageRoutes } from '../messages/routes.js'
import { DeliveryMetrics, METRICS_CONTENT_TYPE, MetricsRegistry } from '../metrics/registry.js'
import { createObjectStore } from '../profiles/object-store.js'
import type { ObjectStore } from '../profiles/object-store.js'
import { ProfileStore } from '../profiles/profile-store.js'
import { registerProfileRoutes } from '../profiles/routes.js'
import { PushMetrics } from '../push/metrics.js'
import { createPushSenders } from '../push/push-sender.js'
import type { PushSenders } from '../push/push-sender.js'
import { registerPushRoutes } from '../push/routes.js'
import { PushTokenStore } from '../push/token-store.js'
import { PushWaker } from '../push/wake.js'
import { ProvisioningRegistry } from '../provisioning/registry.js'
import { registerProvisioningRoutes } from '../provisioning/routes.js'
import { registerRegistrationRoutes } from '../registration/routes.js'
import { RegistrationSessionStore } from '../registration/session-store.js'
import { createVerificationSender } from '../registration/verification-sender.js'
import type { VerificationSenderPort } from '../registration/verification-sender.js'
import { clientIp, errorSchema, noQuery, sendError } from './http.js'

/**
 * Field names that must never reach a log line: phone number, credentials,
 * verification codes, (MSGR-2.1) the nickname a username is reserved for
 * and the reservation token that confirms it, (MSGR-1.8) a push token,
 * which addresses one phone through Apple or Google, (MSGR-2.4) a username
 * link's ciphertext, which must not linger in log storage, (MSGR-2.3-SERVER)
 * the discovery pepper and the number hashes a caller looks up — an address
 * book the relay must not keep, in a log or anywhere else, and
 * (MSGR-2.2-SERVER) the profile ciphertexts plus the presigned avatar URLs,
 * whose signatures are bearer credentials for the object until they expire,
 * and (MSGR-5.1-SERVER) the presigned attachment download URL, for the same
 * reason (an attachment upload URL is already covered by uploadUrl), and
 * (MSGR-9.1-SERVER) a backup's archive download URL plus the store receipt
 * PUT /v1/backups/tier hands its subscription provider. An issued
 * TURN credential (MSGR-8.1-SERVER) is covered by 'password'.
 */
export const REDACTED_FIELDS: readonly string[] = [
  'number',
  'password',
  'pin',
  'code',
  'authorization',
  'nickname',
  'reservationToken',
  'token',
  'usernameCiphertext',
  'pepper',
  'hashes',
  'numberHash',
  'nameCiphertext',
  'aboutCiphertext',
  'uploadUrl',
  'avatarUrl',
  'downloadUrl',
  'archiveDownloadUrl',
  'receipt',
  // MSGR-7.1: a link code, and every field of the provisioning envelope the server relays but must never keep.
  'linkCode',
  'ephemeralPublicKey',
  'nonce',
  'ciphertext',
]

// pino's redact paths are literal with single-segment wildcards, so each field is
// listed at the top level and one/two levels deep (e.g. { body: { password } },
// req.headers.authorization) — the shapes a handler or serializer actually logs.
const REDACT_PATHS: string[] = REDACTED_FIELDS.flatMap((field) => [
  field,
  `*.${field}`,
  `*.*.${field}`,
])

/**
 * Proxy hops whose X-Forwarded-For entry is trusted for request.ip. WHY exactly
 * one: TLS terminates at the edge proxy and the server is never exposed
 * directly, so the last hop is our proxy appending the real peer. Trusting
 * every hop would read the LEFTMOST entry, which the client writes itself,
 * letting anyone dodge the per-IP registration limit with a forged header.
 */
export const TRUSTED_PROXY_HOPS = 1

/** What the registration routes need; main.ts always passes it, unit tests may omit it. */
export interface RegistrationDeps {
  /** The Postgres pool registration sessions live in. */
  readonly pool: Pool
  /** Code delivery; built from config.verificationSender with the app logger when absent. */
  readonly sender?: VerificationSenderPort
}

/** What the account routes need; main.ts always passes it, unit tests may omit it. */
export interface AccountDeps {
  /** The Postgres pool accounts, devices and registration sessions live in. */
  readonly pool: Pool
  /** Milliseconds clock for the rate limiters; Date.now when absent. Tests inject a fake. */
  readonly now?: () => number
}

/** Push wake (MSGR-1.8) knobs; everything defaults for production. */
export interface PushDeps {
  /** One sender per platform; createPushSenders(config) (real providers, or loud-failing unconfigured ones) when absent. */
  readonly senders?: PushSenders
  /** Milliseconds clock for the wake debounce; opts.accounts.now, then Date.now, when absent. */
  readonly now?: () => number
  /** Wake debounce window; WAKE_DEBOUNCE_MS (10 s) when absent. */
  readonly debounceMs?: number
}

/** Secure backups (MSGR-9.1-SERVER) knobs, wired with opts.accounts; production defaults when absent. */
export interface BackupDeps {
  /** Tier entitlement; the P2 StubSubscriptionProvider (grants any tier) when absent. Tests pass a denying fake. */
  readonly subscriptions?: SubscriptionProvider
}

/** Options a caller (main.ts or a test) may pass to buildApp. */
export interface BuildAppOptions {
  /** Where JSON log lines go; stdout (pino's default) when absent. Tests inject a capture stream. */
  readonly logStream?: NodeJS.WritableStream
  /** pino level; 'info' when absent. */
  readonly logLevel?: string
  /** Registration session routes (MSGR-1.3) are registered only when given. */
  readonly registration?: RegistrationDeps
  /**
   * Accounts (MSGR-1.4) are wired only when given: POST /v1/registration (with
   * opts.registration) and the authenticated scope behind device auth and the
   * rate limiter, which also holds the MSGR-1.5 prekey routes, the MSGR-1.6
   * mailbox route, the MSGR-2.1 username routes, the MSGR-2.3 discovery
   * routes and the MSGR-2.5 block routes on the same pool.
   */
  readonly accounts?: AccountDeps
  /**
   * The new-mail signal PUT /v1/messages fires after each committed batch;
   * a fresh, listener-less one when absent. main.ts passes the instance that
   * WebSocket delivery and push wake subscribe to; tests pass a spy.
   */
  readonly mailbox?: MailboxNotifier
  /** The counters GET /metrics serves; a fresh registry when absent. Later tickets register theirs on it. */
  readonly metrics?: MetricsRegistry
  /** Live delivery sockets by device (MSGR-1.7); a fresh registry when absent. Push wake (MSGR-1.8) asks it has(). */
  readonly connections?: ConnectionRegistry
  /** WebSocket ping interval in ms; HEARTBEAT_INTERVAL_MS (30 s) when absent. Tests shorten it. */
  readonly heartbeatMs?: number
  /** Push wake on new mail (MSGR-1.8), wired with opts.accounts; production defaults when absent. */
  readonly push?: PushDeps
  /**
   * The object store for avatars (MSGR-2.2-SERVER) and attachments
   * (MSGR-5.1-SERVER), wired with opts.accounts; createObjectStore(config) (S3,
   * or one answering 503 when OBJECT_STORE_* is unset) when absent. main.ts
   * passes the instance its attachment sweep deletes through; tests pass an
   * InMemoryObjectStore.
   */
  readonly objectStore?: ObjectStore
  /** Provisioning sockets waiting for a linking envelope (MSGR-7.1), wired with opts.accounts; a fresh registry when absent. */
  readonly provisioning?: ProvisioningRegistry
  /** Secure backups (MSGR-9.1-SERVER), wired with opts.accounts; production defaults when absent. */
  readonly backups?: BackupDeps
}

/**
 * The /metrics allow list as a BlockList (used as an allow list). An
 * IPv4-mapped IPv6 peer (::ffff:10.0.0.1, what a dual-stack socket reports)
 * is checked as the IPv4 address it carries.
 */
function metricsAllowList(cidrs: readonly string[]): (ip: string) => boolean {
  const list = new BlockList()
  for (const cidr of cidrs) {
    const slash = cidr.lastIndexOf('/')
    const address = cidr.slice(0, slash)
    list.addSubnet(address, Number(cidr.slice(slash + 1)), isIPv4(address) ? 'ipv4' : 'ipv6')
  }
  return (ip) => {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1]
    if (mapped !== undefined) return list.check(mapped, 'ipv4')
    return list.check(ip, isIPv4(ip) ? 'ipv4' : 'ipv6')
  }
}

interface ErrorEnvelope {
  error: { code: string, message: string, requestId: string }
}

/** The global error envelope schema every non-2xx response follows. */
export const errorEnvelopeSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      additionalProperties: false,
      required: ['code', 'message', 'requestId'],
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
        requestId: { type: 'string' },
      },
    },
  },
} as const

/**
 * Build the fastify app without listening, so tests can app.inject() against
 * the exact production wiring: redacting JSON logger with a per-request id,
 * strict schema validation, the global error envelope, GET /healthz, and —
 * when opts.registration is given — the /v1/registration/session routes;
 * when opts.accounts is given, POST /v1/registration and every authenticated
 * route (the registration lock, PUT /v1/keys, GET /v1/keys/count,
 * GET /v1/keys/:aci/:deviceId, PUT /v1/messages/:aci, GET /v1/messages,
 * DELETE /v1/messages/:guid, the /v1/accounts/username routes, POST/DELETE
 * /v1/accounts/username/link, PUT/DELETE /v1/accounts/push, GET /v1/calling/turn,
 * PUT /v1/accounts/discoverability, the /v1/discovery routes, PUT /v1/profile,
 * GET /v1/profile/:aci, POST /v1/profile/avatar/upload-url,
 * POST /v1/attachments/upload-url, GET /v1/attachments/:attachmentId/download-url,
 * POST /v1/devices/link-code, GET /v1/devices, DELETE /v1/devices/:deviceId
 * and PUT /v1/provisioning/:address), the unauthenticated
 * GET /v1/accounts/username/link/:linkId and PUT /v1/devices/link, the
 * recovery-key-signed /v1/backups routes (MSGR-9.1-SERVER), plus
 * WebSocket delivery on /v1/websocket and /websocket, the provisioning socket
 * on /v1/provisioning/address and /provisioning/address, and push wake for
 * devices without a live socket. GET /metrics is always
 * registered, answering only callers inside config.metricsAllowCidrs.
 */
export function buildApp(config: Config, opts: BuildAppOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: {
      level: opts.logLevel ?? 'info',
      redact: { paths: REDACT_PATHS, censor: '[Redacted]' },
      ...(opts.logStream === undefined ? {} : { stream: opts.logStream }),
    },
    // Server-minted ids only: a client-supplied id header is never trusted into the logs.
    requestIdHeader: false,
    // Fastify's typings omit the numeric hop form, so spell out what proxy-addr
    // compiles a hop count to: hop 0 is the socket peer, trusted up to the count.
    trustProxy: (_address: string, hop: number) => hop < TRUSTED_PROXY_HOPS,
    genReqId: () => randomUUID(),
    ajv: {
      // Fastify's defaults silently strip unknown keys, coerce types and fill
      // defaults; with these off, a schema's additionalProperties: false turns
      // an unknown key into a 400 instead of a quietly-accepted request.
      customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false },
    },
  })

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const isValidation = error.validation !== undefined
    const status = isValidation
      ? 400
      : error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 600
        ? error.statusCode
        : 500
    if (status >= 500) request.log.error({ err: error }, 'request failed')
    const body: ErrorEnvelope = {
      error: {
        code: isValidation ? 'VALIDATION_FAILED' : status >= 500 ? 'INTERNAL' : (error.code ?? 'BAD_REQUEST'),
        // 5xx messages can carry internals (SQL, paths); clients get a fixed string.
        message: status >= 500 ? 'Internal Server Error' : error.message,
        requestId: request.id,
      },
    }
    return reply.status(status).send(body)
  })

  app.setNotFoundHandler((request, reply) => {
    const body: ErrorEnvelope = {
      error: { code: 'NOT_FOUND', message: `route ${request.method} ${request.url} not found`, requestId: request.id },
    }
    return reply.status(404).send(body)
  })

  const digest = configDigest(config)

  app.get(
    '/healthz',
    {
      schema: {
        querystring: { type: 'object', additionalProperties: false, properties: {} },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['buildSha', 'configDigest', 'uptimeSeconds'],
            properties: {
              buildSha: { type: 'string', minLength: 1 },
              configDigest: { type: 'string', minLength: 1 },
              uptimeSeconds: { type: 'integer', minimum: 0 },
            },
          },
        },
      },
    },
    async () => ({
      buildSha: config.buildSha,
      configDigest: digest,
      uptimeSeconds: Math.round(process.uptime()),
    }),
  )

  const metrics = opts.metrics ?? new MetricsRegistry()
  const delivery = new DeliveryMetrics(metrics)
  const metricsAllowed = metricsAllowList(config.metricsAllowCidrs)

  // Outside /v1 and outside device auth, like /healthz: it is for the operator's
  // scraper, so the gate is the network (clientIp honours TRUSTED_PROXY_HOPS),
  // and with no CIDR configured nobody is inside it. Counters only, no labels.
  app.get(
    '/metrics',
    {
      schema: {
        querystring: noQuery,
        response: { 200: { type: 'string' }, 403: errorSchema },
      },
    },
    async (request, reply) => {
      if (!metricsAllowed(clientIp(request))) return sendError(request, reply, 403, 'FORBIDDEN', 'forbidden')
      return reply.status(200).type(METRICS_CONTENT_TYPE).send(metrics.render())
    },
  )

  const accounts = opts.accounts === undefined ? undefined : new AccountStore(opts.accounts.pool, config)
  // One limiter for the whole app, so an IP has a single budget across
  // POST /v1/registration and the authenticated scope.
  const now = opts.accounts?.now
  const limits = accounts === undefined
    ? undefined
    : rateLimitHooks({ perMin: config.rateLimitPerMin, ...(now === undefined ? {} : { now }) })

  if (opts.registration !== undefined) {
    registerRegistrationRoutes(app, {
      store: new RegistrationSessionStore(opts.registration.pool, config),
      sender: opts.registration.sender ?? createVerificationSender(config, app.log),
      // POST /v1/registration sits on the root instance, outside the scope below,
      // so it takes the per-IP hook explicitly: an anonymous caller must not be
      // able to buy unlimited Argon2id hashes with schema-valid bodies.
      ...(accounts === undefined || limits === undefined ? {} : { accounts, registrationRateLimit: limits.perIp }),
    })
  }

  const pool = opts.accounts?.pool
  if (accounts !== undefined && limits !== undefined && pool !== undefined) {
    const messages = new MessageStore(pool)
    const mailbox = opts.mailbox ?? new MailboxNotifier()
    const connections = opts.connections ?? new ConnectionRegistry()
    const provisioning = opts.provisioning ?? new ProvisioningRegistry()
    installWebsocketDelivery(app, {
      messages,
      mailbox,
      metrics: delivery,
      verifier: accounts,
      connections,
      provisioning,
      compat: config.compat,
      rateLimitPerMin: config.rateLimitPerMin,
      trustedProxyHops: TRUSTED_PROXY_HOPS,
      ...(now === undefined ? {} : { now }),
      ...(opts.heartbeatMs === undefined ? {} : { heartbeatMs: opts.heartbeatMs }),
    })
    const objects = opts.objectStore ?? createObjectStore(config)
    // preClose for the same reason as delivery's: the HTTP server only finishes
    // closing once its upgraded sockets are gone.
    app.addHook('preClose', async () => {
      await provisioning.close()
    })
    const devices = new DeviceStore(pool, config)
    // On the root instance like POST /v1/registration: the new device has no
    // credential yet, so it takes the per-IP hook explicitly.
    registerDeviceLinkRoute(app, { devices, rateLimit: limits.perIp })
    const pushTokens = new PushTokenStore(pool)
    const usernameLinks = new UsernameLinkStore(pool)
    // Root app, outside device auth: a link holder has no credential. It carries
    // its own per-IP limiter (USERNAME_LINK_RESOLVE_PER_MIN) instead.
    registerUsernameLinkResolveRoute(app, {
      links: usernameLinks,
      resolvePerMin: config.usernameLinkResolvePerMin,
      ...(now === undefined ? {} : { now }),
    })
    // Root app, outside device auth: a backup belongs to a recovery key, not an
    // account, so a wiped phone restores before it registers. Every request but
    // PUT /v1/backups/auth is signed by the backup's auth key instead.
    registerBackupRoutes(app, {
      backups: new BackupStore(pool),
      objects,
      subscriptions: opts.backups?.subscriptions ?? new StubSubscriptionProvider(),
      rateLimit: limits.perIp,
      ...(now === undefined ? {} : { now }),
    })
    const senders = opts.push?.senders ?? createPushSenders(config)
    const pushNow = opts.push?.now ?? now
    const debounceMs = opts.push?.debounceMs
    const waker = new PushWaker({
      notifier: mailbox,
      connections,
      pending: messages,
      tokens: pushTokens,
      senders,
      metrics: new PushMetrics(metrics),
      logger: app.log,
      ...(pushNow === undefined ? {} : { now: pushNow }),
      ...(debounceMs === undefined ? {} : { debounceMs }),
    })
    waker.start()
    // MSGR-8.1-SERVER: undefined without TURN_*, and GET /v1/calling/turn then answers 503.
    const turn = config.turn === undefined ? undefined : new TurnCredentialIssuer(config.turn, now ?? Date.now)
    // preClose, not onClose: onClose hooks run in reverse registration order, so
    // main.ts's pool.end() would run before an onClose hook added here. Stopping
    // first and letting in-flight wakes settle means none queries a closed pool.
    app.addHook('preClose', async () => {
      waker.stop()
      await waker.idle()
      senders.apns.close?.()
      senders.fcm.close?.()
      // Shares the apns sender's transport (MSGR-8.1), whose close is idempotent.
      senders['apns-voip'].close?.()
    })
    // One encapsulated scope holds every device-authenticated route, so a route a
    // later ticket registers in it inherits the same hooks in the same order:
    // per-IP limit (onRequest: before any Argon2id work, so password guessing is
    // throttled too) -> device auth -> compat gate (MSGR-1.11) -> per-account limit.
    void app.register(async (scope) => {
      scope.addHook('onRequest', limits.perIp)
      installDeviceAuth(scope, accounts)
      installCompatGate(scope, config.compat)
      scope.addHook('preHandler', limits.perAccount)
      registerAccountRoutes(scope, { accounts, connections, objects })
      registerPushRoutes(scope, { tokens: pushTokens })
      registerCallingRoutes(scope, { turn })
      registerClientConfigRoutes(scope, { hdDefault: config.mediaHdDefault })
      registerKeyRoutes(scope, {
        keys: new KeyStore(pool),
        bundleFetchPerMin: config.bundleFetchPerMin,
        ...(now === undefined ? {} : { now }),
      })
      registerMessageRoutes(scope, { messages, notifier: mailbox, metrics: delivery })
      registerUsernameRoutes(scope, {
        usernames: new UsernameStore(pool),
        lookupPerMin: config.usernameLookupPerMin,
        ...(now === undefined ? {} : { now }),
      })
      registerUsernameLinkOwnerRoutes(scope, { links: usernameLinks })
      registerBlockRoutes(scope, { blocks: new BlockStore(pool) })
      registerConversationDisbandRoutes(scope, pool)
      registerGroupRoutes(scope, { groups: new GroupStore(pool), notifier: mailbox })
      registerDiscoveryRoutes(scope, {
        discovery: new DiscoveryStore(pool),
        lookupsPerMin: config.discoveryLookupsPerMin,
        hashesPerDay: config.discoveryHashesPerDay,
        numberHashPepper: config.numberHashPepper,
        ...(now === undefined ? {} : { now }),
      })
      registerProfileRoutes(scope, { profiles: new ProfileStore(pool), objects })
      registerAttachmentRoutes(scope, {
        attachments: new AttachmentStore(pool),
        objects,
        ...(now === undefined ? {} : { now }),
      })
      registerDeviceRoutes(scope, {
        devices,
        closeDevice: (aci, deviceId, code, reason) => {
          connections.closeDevice(aci, deviceId, code, reason)
        },
      })
      registerProvisioningRoutes(scope, { provisioning })
    })
  }

  return app
}
