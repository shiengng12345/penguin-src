
const path = require('path');
const fs = require('fs');
const input = JSON.parse(process.argv[1]);
process.argv[1] = '';
// A signing key lives in this one variable, used once below.
let signing = input.signing;
delete input.signing;

const modulePath = path.join(input.packagesDir, 'node_modules');
module.paths.unshift(modulePath);

const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');

const target = input.url.replace(/^https?:\/\//, '');
const useTls = input.url.startsWith('https://');

const nodeModules = path.join(input.packagesDir, 'node_modules');
const pkgJson = JSON.parse(fs.readFileSync(path.join(input.packagesDir, 'package.json'), 'utf-8'));
const userDeps = Object.keys(pkgJson.dependencies || {}).filter(d => !d.startsWith('@grpc/'));

function findProtos(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...findProtos(full));
    else if (entry.name.endsWith('.proto')) results.push(full);
  }
  return results;
}

const allProtos = [];
const protoOwners = new Map();
const pkgIncludeDirs = new Map();
for (const dep of userDeps) {
  const pkgProtoDir = path.join(nodeModules, dep, 'dist', 'protos');
  const found = findProtos(pkgProtoDir);
  if (found.length === 0) continue;
  const dirs = new Set([pkgProtoDir]);
  for (const p of found) {
    allProtos.push(p);
    protoOwners.set(p, dep);
    dirs.add(path.dirname(p));
  }
  pkgIncludeDirs.set(dep, [...dirs]);
}

if (allProtos.length === 0) {
  console.log(JSON.stringify({ error: 'No .proto files found for packages: ' +userDeps.join(', '), statusCode: 0, body: '', headers: {} }));
  process.exit(0);
}

// Find which proto file(s) define the target service to avoid duplicate symbol errors
const svcShortName = input.typeName.split('.').pop();
const matchingProtos = allProtos.filter(p => {
  try {
    const content = fs.readFileSync(p, 'utf-8');
    return content.includes('service ' +svcShortName);
  } catch { return false; }
});

const protosToLoad = matchingProtos.length > 0 ? matchingProtos : allProtos;

// Group protos by owning package and load each group with ONLY that
// package's proto dirs: several packages ship same-named protos (e.g.
// common.proto), and a shared includeDirs list lets an import resolve to
// another package's copy, breaking type references.
const protosByPkg = new Map();
for (const proto of protosToLoad) {
  const dep = protoOwners.get(proto);
  if (!protosByPkg.has(dep)) protosByPkg.set(dep, []);
  protosByPkg.get(dep).push(proto);
}

function loadProtoGroup(protos, includeDirs) {
  return protoLoader.loadSync(protos, {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: false,
    oneofs: true,
    includeDirs: includeDirs,
  });
}

const packageDef = {};
let lastLoadError = null;

function mergeDefinition(single) {
  for (const [k, v] of Object.entries(single)) {
    if (!packageDef[k]) packageDef[k] = v;
  }
}

for (const [dep, protos] of protosByPkg) {
  const includeDirs = pkgIncludeDirs.get(dep) || [];
  try {
    mergeDefinition(loadProtoGroup(protos, includeDirs));
  } catch (loadErr) {
    // Fallback: load one proto at a time and merge, skipping duplicates
    for (const proto of protos) {
      try {
        mergeDefinition(loadProtoGroup([proto], includeDirs));
      } catch (protoErr) {
        lastLoadError = protoErr;
      }
    }
    if (!lastLoadError) lastLoadError = loadErr;
  }
}

const grpcObj = grpc.loadPackageDefinition(packageDef);

function findService(obj, typeName) {
  const parts = typeName.split('.');
  let current = obj;
  for (const p of parts) {
    if (!current || !current[p]) return null;
    current = current[p];
  }
  return current;
}

const ServiceClass = findService(grpcObj, input.typeName);
if (!ServiceClass || !ServiceClass.service) {
  let notFound = 'Service not found: ' +input.typeName;
  if (lastLoadError) {
    notFound += ' (proto load failed: ' +(lastLoadError.message || String(lastLoadError)) +')';
  }
  console.log(JSON.stringify({ error: notFound, statusCode: 0, body: '', headers: {} }));
  process.exit(0);
}

const creds = useTls
  ? grpc.credentials.createSsl()
  : grpc.credentials.createInsecure();

const client = new ServiceClass(target, creds);

const meta = new grpc.Metadata();
for (const [k, v] of Object.entries(input.metadata || {})) {
  if (k && v) meta.set(k, v);
}

let reqBody;
try {
  reqBody = JSON.parse(input.body);
} catch {
  reqBody = {};
}

const method = client[input.methodName];
if (!method) {
  console.log(JSON.stringify({ error: 'Method not found: ' +input.methodName +'. Available: ' +Object.keys(ServiceClass.service).join(', '), statusCode: 0, body: '', headers: {} }));
  client.close();
  process.exit(0);
}

function refuseSigned(message) {
  console.log(JSON.stringify({ error: message, statusCode: 0, body: '', headers: {} }));
  client.close();
  process.exit(0);
}

// The wire, for the Client's 「请求详情」: the metadata as sent (after signing), the transport headers grpc-js adds
// itself, then the response headers and trailers as they arrive.
const pairs = (m) => {
  const out = [];
  for (const [name, values] of Object.entries(m ? m.toJSON() : {})) {
    for (const value of [].concat(values)) out.push({ name, value: Buffer.isBuffer(value) ? value.toString('base64') : String(value) });
  }
  return out;
};
let grpcVersion = '';
try { grpcVersion = require('@grpc/grpc-js/package.json').version; } catch (_) {}
const wire = { method: 'POST', url: input.url, request: [], response: [], trailers: [] };
const recordRequest = (path) => {
  wire.url = (useTls ? 'https://' : 'http://') + target + path;
  wire.request = [
    { name: ':method', value: 'POST' },
    { name: ':scheme', value: useTls ? 'https' : 'http' },
    { name: ':path', value: path },
    { name: ':authority', value: target },
    { name: 'content-type', value: 'application/grpc' },
    { name: 'te', value: 'trailers' },
    { name: 'user-agent', value: 'grpc-node-js/' + grpcVersion },
    ...pairs(meta),
  ];
};
const watch = (call) => {
  call.on('metadata', (m) => { wire.response = pairs(m); });
  call.on('status', (s) => { wire.trailers = [{ name: 'grpc-status', value: String(s.code) }, ...(s.details ? [{ name: 'grpc-message', value: String(s.details) }] : []), ...pairs(s.metadata)]; });
};

const finish = (err, response) => {
  // grpc-js gives the trailers ('status') right after this callback: print once they are in.
  setImmediate(() => print(err, response));
};
const print = (err, response) => {
  const signed = signing ? { signed: true } : {};
  signing = null;
  if (err) {
    console.log(JSON.stringify({
      error: err.message || err.details,
      statusCode: err.code || 0,
      body: JSON.stringify({ code: err.code, details: err.details, metadata: err.metadata?.toJSON() }, null, 2),
      headers: err.metadata ? err.metadata.toJSON() : {},
      ...signed,
      wire,
    }));
  } else {
    console.log(JSON.stringify({
      statusCode: 0,
      body: JSON.stringify(response, null, 2),
      headers: {},
      ...signed,
      wire,
    }));
  }
  client.close();
  process.exit(0);
};

if (!signing) {
  const known = ServiceClass.service[input.methodName] || Object.values(ServiceClass.service).find((d) => d.originalName === input.methodName);
  recordRequest(known && known.path ? known.path : '/' + input.typeName + '/' + input.methodName);
  watch(method.call(client, reqBody, meta, finish));
} else {
  if (typeof signing.key !== 'string' || !signing.key || typeof signing.requesterId !== 'string') {
    refuseSigned('Request signing is on but its key or requester id is missing. Nothing was sent.');
  }
  if (!/^[!-~]+$/.test(signing.requesterId)) {
    refuseSigned('The requester id must be visible ASCII to travel in a gRPC header. Nothing was sent.');
  }
  // client[name] also answers to the camelCase alias: find the definition either way.
  const definition = Object.values(ServiceClass.service).find((d) => d === ServiceClass.service[input.methodName] || d.originalName === input.methodName);
  if (!definition) refuseSigned('Method not found: ' +input.methodName);
  if (definition.requestStream || definition.responseStream) {
    refuseSigned('Request signing covers unary methods only; this is a stream method. Nothing was sent.');
  }
  // SPEC §5: serialize once, sign those bytes, send those bytes.
  let bytes;
  try {
    bytes = Buffer.from(definition.requestSerialize(reqBody));
  } catch (error) {
    refuseSigned('The request body could not be serialized: ' +(error.message || String(error)));
  }
  const timestamp = String(Date.now());
  const signBytes = function signBytes(crypto, { secret, requesterId, timestamp, method, body }) {
    const bodyHash = crypto.createHash("sha256").update(body).digest("hex");
    const field = (value) => new TextEncoder().encode(value).length + ":" + value;
    const canonical = [requesterId, timestamp, method, bodyHash].map(field).join("\n");
    const signature = "v1:" + crypto.createHmac("sha256", secret).update(canonical, "utf8").digest("hex");
    return { bodyHash, canonical, signature };
};
  const { signature } = signBytes(require('node:crypto'), {
    secret: signing.key,
    requesterId: signing.requesterId,
    timestamp,
    method: definition.path.split('/').pop(),
    body: bytes,
  });
  // A grpc-js transparent retry reuses this signature, inside the window.
  // After the request's own metadata: set() replaces, so these cannot be overridden.
  meta.set('x-requester-id', signing.requesterId);
  meta.set('x-hmac-timestamp', timestamp);
  meta.set('x-hmac-signature', signature);
  signing.key = '';
  recordRequest(definition.path);
  watch(client.makeUnaryRequest(definition.path, (b) => b, definition.responseDeserialize, bytes, meta, finish));
}
