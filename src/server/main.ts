import Fastify from 'fastify'

// M0 skeleton: one liveness route. Real health/config/logging land in the next ticket.
const app = Fastify()

app.get('/healthz', async () => ({ ok: true }))

const port = Number(process.env['PORT'] ?? 8080)
await app.listen({ port, host: '0.0.0.0' })
