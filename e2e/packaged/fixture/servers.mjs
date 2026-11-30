// The local services the packaged Client calls, on the identical harness's addresses (fixture.ts ADDRESS):
//   - native gRPC on 127.0.0.1:8081 (GRPC_URL): demo.Auth from the fixture's auth.proto, and e2enum.Numbers (u64).
//     A call that carries the SPEC headers is checked by the SPEC receiver's own verify() (tests/request-signing/
//     receiver.mjs, written from the SPEC alone and sharing no code with the sidecar); a bad signature is refused.
//   - gRPC-Web on 127.0.0.1:8080 (URL): demo.Auth/SendSmsCode, framed by hand from the gRPC-Web wire format.
// Every call is appended to <evidence>/server-calls.jsonl, which the specs read. Each answer is held `holdMs`, so a
// process scan can run while the call is under way.
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { verify } from '../../../tests/request-signing/receiver.mjs'

const identity = (bytes) => bytes
const SENT_TRUE = Buffer.from([0x08, 0x01]) // SendSmsCodeResponse { sent: true }
const EMPTY = Buffer.alloc(0)
// MaxResponse { value: 18446744073709551615 (u64 max), smallest: -9223372036854775808 (i64 min) }
const MAX_RESPONSE = Buffer.from([
  0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01,
  0x10, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01,
])

const unary = (path) => ({ path, requestStream: false, responseStream: false, requestSerialize: identity,
  requestDeserialize: identity, responseSerialize: identity, responseDeserialize: identity })

export async function startClientServers({ grpcModules, evidenceDir, keys, holdMs = 1500 }) {
  const grpc = createRequire(join(grpcModules, 'noop.js'))('@grpc/grpc-js')
  const log = (entry) => appendFileSync(join(evidenceDir, 'server-calls.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
  const hold = () => new Promise((resolve) => setTimeout(resolve, holdMs))

  const server = new grpc.Server()
  const handler = (method, reply) => async (call, callback) => {
    const headers = {}
    for (const [name, value] of Object.entries(call.metadata.getMap())) headers[name] = String(value)
    const signed = 'x-hmac-signature' in headers || 'x-requester-id' in headers
    const result = signed ? verify({ headers, method, body: call.request, keysFor: (id) => keys[id], now: Date.now(), maxAgeMs: 60_000 }) : null
    log({ server: 'grpc', method, bodyHex: call.request.toString('hex'), bodySha256: createHash('sha256').update(call.request).digest('hex'),
      headerNames: Object.keys(headers).sort(), requesterId: headers['x-requester-id'] ?? null, verify: result })
    await hold()
    if (result && !result.ok) return callback({ code: grpc.status.UNAUTHENTICATED, details: `HMAC verification failed: ${result.reason}` })
    callback(null, reply)
  }
  server.addService({ SendSmsCode: unary('/demo.Auth/SendSmsCode'), VerifySmsCode: unary('/demo.Auth/VerifySmsCode') },
    { SendSmsCode: handler('SendSmsCode', SENT_TRUE), VerifySmsCode: handler('VerifySmsCode', EMPTY) })
  server.addService({ Max: unary('/e2enum.Numbers/Max') }, { Max: handler('Max', MAX_RESPONSE) })
  await new Promise((resolve, reject) => server.bindAsync('127.0.0.1:8081', grpc.ServerCredentials.createInsecure(), (error) => (error ? reject(error) : resolve())))

  // gRPC-Web: one length-prefixed message frame, then the trailer frame (flag 0x80).
  const frame = (flag, payload) => {
    const header = Buffer.alloc(5)
    header[0] = flag
    header.writeUInt32BE(payload.length, 1)
    return Buffer.concat([header, payload])
  }
  const web = createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', async () => {
      const raw = Buffer.concat(chunks)
      const message = raw.length >= 5 ? raw.subarray(5, 5 + raw.readUInt32BE(1)) : EMPTY
      log({ server: 'grpc-web', path: request.url, method: request.method, httpVersion: request.httpVersion,
        headers: Object.fromEntries(Object.entries(request.headers).filter(([name]) => name !== 'authorization')),
        bodyHex: message.toString('hex') })
      if (request.method !== 'POST' || request.url !== '/demo/demo.Auth/SendSmsCode') {
        response.writeHead(404).end()
        return
      }
      await hold()
      response.writeHead(200, { 'content-type': 'application/grpc-web+proto' })
      response.end(Buffer.concat([frame(0x00, SENT_TRUE), frame(0x80, Buffer.from('grpc-status:0\r\ngrpc-message:\r\n'))]))
    })
  })
  await new Promise((resolve, reject) => { web.once('error', reject); web.listen(8080, '127.0.0.1', resolve) })

  return {
    async stop() {
      await new Promise((resolve) => web.close(resolve))
      await new Promise((resolve) => server.tryShutdown(resolve))
    },
  }
}
