import { isWire } from "./grpc-native-client.js";
import type { ResponseState, MetadataEntry } from "./types.js";
import type { SidecarRunner, SidecarScript } from "./sidecar-runner.js";

export interface SdkCallParams {
  url: string;
  serviceName: string;
  methodName: string;
  body: string;
  metadata: MetadataEntry[];
  packagesDir: string;
}

// Exported so the desktop build can embed the exact body in Rust.
export const SDK_SIDECAR_SCRIPT = `
const { pathToFileURL } = require('url');
const path = require('path');
const fs = require('fs');

const sdkLogs = [];
// The last request the SDK sent and its answer's headers (the Client's 「请求详情」).
let wire = null;
const origLog = console.log;
const origWarn = console.warn;
const origInfo = console.info;
console.log = (...args) => { sdkLogs.push(['log', args.map(stringify).join(' ')]); };
console.warn = (...args) => { sdkLogs.push(['warn', args.map(stringify).join(' ')]); };
console.info = (...args) => { sdkLogs.push(['info', args.map(stringify).join(' ')]); };

function stringify(v) {
  if (v instanceof Error) return v.message +(v.stack ? '\\n' +v.stack : '');
  if (typeof v === 'object' && v !== null) return JSON.stringify(v);
  return String(v);
}

async function run() {
  const input = JSON.parse(process.argv[1]);
  process.argv[1] = '';
  // Owner rule: signing on is never sent unsigned, and signing covers native gRPC only.
  if (input.signing) {
    process.stdout.write(JSON.stringify({ error: 'Request signing covers native gRPC only. Nothing was sent.', statusCode: 0, body: '', headers: {} }) +'\\n');
    process.exit(0);
  }
  const { url, serviceName, methodName, body, metadata, packagesDir } = input;

  const sdkEntry = path.join(packagesDir, 'node_modules', '@snsoft', 'js-sdk', 'dist', 'bundle.esm.js');
    if (!fs.existsSync(sdkEntry)) {
    process.stdout.write(JSON.stringify({ error: 'SDK not found at ' +sdkEntry, statusCode: 0, body: '', headers: {}, sdkLogs, wire }) +'\\n');
    process.exit(0);
  }

  // @snsoft/js-sdk publishes a broken Auth class as the default export: the
  // exported \`jn\` only has 24 methods (stops at facebookVerifyPhoneNumber), while
  // the complete Auth (\`kn\`, with lookupNationalId / verifyDob / playerRegister /
  // checkEmailAvailability / etc.) is defined in the bundle but not exported.
  // Patch the bundle in-place so dynamic import loads the working class.
  // Idempotent — checks first, only writes if needed. Re-runs after npm reinstall.
  try {
    const bundleSrc = fs.readFileSync(sdkEntry, 'utf8');
    if (bundleSrc.includes('jn as Auth,')) {
      fs.writeFileSync(sdkEntry, bundleSrc.replace('jn as Auth,', 'kn as Auth,'));
      sdkLogs.push(['sdk-patch', 'replaced jn as Auth -> kn as Auth in bundle.esm.js']);
    }
  } catch (patchErr) {
    sdkLogs.push(['sdk-patch-error', String((patchErr && patchErr.message) || patchErr)]);
  }

  const meta = (metadata || []).filter(m => m.enabled && m.key).reduce((acc, m) => { acc[m.key] = m.value; return acc; }, {});
  const token = meta.Authorization?.replace(/^Bearer\\s+/i, '') || meta.token || meta.Token || '';
  const eId = meta.eId || meta.EId || meta.eid || '';
  const playerId = meta.playerId || meta.PlayerId || eId || '';
  const platformId = meta['platform-id'] || meta.platformId || meta.PlatformId || '50';
  // Headers to inject on every fetch issued by the SDK so SDK calls
  // forward x-env-tag, platform-id, etc. like gRPC-Web does.
  const extraHeaders = Object.entries(meta);

  let env = 1;
  const urlLower = url.toLowerCase();
  if (urlLower.includes('platform88') || urlLower.includes('client8') || urlLower.includes('fpms88')) {
    env = 3;
  } else if (urlLower.includes('platform99') || urlLower.includes('client9') || urlLower.includes('fpms99')) {
    env = 2;
  } else if (urlLower.includes('platform10') || urlLower.includes('fpms10')) {
    env = 2;
  }

  const baseUrl = url.replace(/\\/?$/, '');
  let domain = '';
  try { domain = new URL(url).hostname; } catch (_) { domain = url.replace(/^https?:\\/\\//, '').replace(/[\\/:].*$/, ''); }

  let targetOrigin;
  try { targetOrigin = new URL(url).origin; } catch (_) { targetOrigin = baseUrl; }

  const origFetch = globalThis.fetch;
  const headerList = (h) => { const out = []; new Headers(h || undefined).forEach((value, name) => out.push({ name, value })); return out; };
  const recorded = (target, opts) => {
    const one = { method: (opts && opts.method) || 'GET', url: typeof target === 'string' ? target : (target && target.url) || '', request: headerList(opts && opts.headers), response: [], trailers: [] };
    wire = one;
    return origFetch(target, opts).then((res) => { one.response = headerList(res.headers); return res; });
  };
  globalThis.fetch = function(innerUrl, opts) {
    const newOpts = opts ? Object.assign({}, opts) : {};
    if (extraHeaders.length) {
      const h = new Headers(newOpts.headers || undefined);
      for (var i = 0; i < extraHeaders.length; i++) {
        var k = extraHeaders[i][0];
        var v = extraHeaders[i][1];
        if (k && v != null) h.set(k, String(v));
      }
      newOpts.headers = h;
    }
    let urlStr = typeof innerUrl === 'string' ? innerUrl : innerUrl?.url || '';
    try {
      const parsed = new URL(urlStr);
      const host = parsed.hostname;
      if (host.includes('platform88') || host.includes('platform99') ||
          host.includes('platform10') || host.includes('fpms88') ||
          host.includes('fpms99') || host.includes('fpms10') ||
          host.includes('client8') || host.includes('client9') ||
          host.includes('casinoplus') || host.includes('fpms-nt')) {
        const rewritten = targetOrigin +parsed.pathname +parsed.search;
        sdkLogs.push(['fetch-rewrite', host +parsed.pathname +' -> ' +rewritten]);
        return recorded(rewritten, newOpts);
      }
    } catch (_) {}
    return recorded(innerUrl, newOpts);
  };

  try {
    const sdkMod = await import(pathToFileURL(sdkEntry).href);
    const sdk = sdkMod.default || sdkMod;

    const GlobalConfig = sdk.GlobalConfig || sdkMod.GlobalConfig;
    const GC = GlobalConfig;
    if (GC && typeof GC.init === 'function') {
      await GC.init(
        {
          uniqueKey: 'penguin-' +Date.now(),
          platformId: platformId,
          deviceType: 1,
          isNT: true,
          initGrpc: true,
          initWebSocket: false,
          autoEId: false,
          autoAuthenticate: false,
          isDebug: false,
          enableLog: false,
          domain,
          playerInfo: {
            playerId: playerId || undefined,
            token: token || undefined,
          },
        },
        env,
        false
      );
    }

    if (token && GC?.setToken) GC.setToken(token);
    if (playerId) {
      if (GC?.setPlayerId) GC.setPlayerId(playerId);
      if (GC) GC.playerId = playerId;
      if (GC) GC.cur_player = playerId;
    }
    if (eId && GC) GC.defaultEId = eId;
    if (playerId && GC?.setPlayerAuthInfo) {
      GC.setPlayerAuthInfo({ playerId, token: token || undefined });
    }

    sdkLogs.push(['config', 'playerId=' +(GC?.playerId || '(empty)') +' defaultEId=' +(GC?.defaultEId || '(empty)') +' token=' +(GC?.token ? '***' : '(empty)')]);

    const ServiceClass = sdk[serviceName] || sdkMod[serviceName];
    if (!ServiceClass) {
      process.stdout.write(JSON.stringify({ error: 'Service not found: ' +serviceName, statusCode: 0, body: '', headers: {}, sdkLogs, wire }) +'\\n');
      process.exit(0);
    }

    let reqBody = {};
    try {
      reqBody = JSON.parse(body || '{}');
    } catch (_) {
      try {
        const fixed = (body || '{}')
          .replace(/([{,]\\s*)(\\w+)\\s*:/g, '$1"$2":')
          .replace(/'/g, '"');
        reqBody = JSON.parse(fixed);
      } catch (_2) {
        sdkLogs.push(['warn', 'Failed to parse request body: ' +body]);
      }
    }
    sdkLogs.push(['request', 'service=' +serviceName +' method=' +methodName +' body=' +JSON.stringify(reqBody)]);

    let result;
    let instance;
    try {
      instance = typeof ServiceClass === 'function' ? new ServiceClass() : ServiceClass;
    } catch (initErr) {
      process.stdout.write(JSON.stringify({ error: 'Failed to create service instance: ' +(initErr.message || initErr), statusCode: 0, body: '', headers: {}, sdkLogs, wire }) +'\\n');
      process.exit(0);
    }

    const method = instance[methodName];
    if (typeof method !== 'function') {
      const available = Object.getOwnPropertyNames(instance).filter(k => typeof instance[k] === 'function' && !k.startsWith('_'));
      process.stdout.write(JSON.stringify({ error: 'Method not found: ' +methodName +'. Available: ' +available.join(', '), statusCode: 0, body: '', headers: {}, sdkLogs, wire }) +'\\n');
      process.exit(0);
    }

    result = await method.call(instance, reqBody);

    const fullResult = result && typeof result === 'object' ? result : { data: result };

    const nestedData = fullResult.data && typeof fullResult.data === 'object' ? fullResult.data : null;
    const baseStatus = fullResult.baseResponse?.status || fullResult.status;
    const nestedStatus = nestedData ? nestedData.status : undefined;

    const isBaseError = baseStatus && baseStatus !== 'STATUS_SUCCESS' && baseStatus !== 200 && baseStatus !== '200';
    const isNestedError = nestedStatus !== undefined && nestedStatus !== 'STATUS_SUCCESS' && nestedStatus !== 200 && nestedStatus !== '200' && nestedData?.errorMessage;
    const isError = isBaseError || isNestedError;

    const errorMsg = isError
      ? (nestedData?.displayMessage || nestedData?.errorMessage || fullResult.baseResponse?.message || fullResult.message || fullResult.error || '')
      : undefined;
    const statusCode = isError
      ? (nestedStatus || fullResult.baseResponse?.status || fullResult.statusCode || 400)
      : 200;

    process.stdout.write(JSON.stringify({
      statusCode,
      body: JSON.stringify(fullResult),
      headers: {},
      sdkLogs,
      wire,
      error: errorMsg || undefined,
    }) +'\\n');
  } catch (err) {
    const errObj = err && typeof err === 'object' ? err : { message: String(err) };
    const msg = errObj.message || errObj.msg || errObj.error || JSON.stringify(errObj);
    const code = errObj.status ?? errObj.statusCode ?? errObj.code ?? 0;
    process.stdout.write(JSON.stringify({ error: msg, statusCode: code, body: '', headers: {}, sdkLogs, wire }) +'\\n');
  }
  process.exit(0);
}

run();
`;

// Builds the sidecar script and its JSON input for one SDK call.
// Exposed so MCP / CLI consumers can run it themselves via child_process.
export function buildSdkScript(params: SdkCallParams): SidecarScript {
  const request = {
    url: params.url,
    serviceName: params.serviceName,
    methodName: params.methodName,
    body: params.body,
    metadata: params.metadata,
    packagesDir: params.packagesDir,
  };
  return { kind: "sdk", script: SDK_SIDECAR_SCRIPT, input: JSON.stringify(request) };
}

export async function callSdk(
  params: SdkCallParams,
  runner: SidecarRunner,
): Promise<ResponseState> {
  const startTime = performance.now();

  try {
    const { kind, script, input } = buildSdkScript(params);
    const output = await runner(script, input, kind);
    const duration = performance.now() - startTime;

    if (output.code !== 0) {
      return {
        status: "ERROR",
        statusCode: 0,
        body: "",
        headers: {},
        duration: Math.round(duration),
        error: output.stderr || "Node sidecar process failed",
      };
    }

    const lines = output.stdout.trim().split("\n");
    let lastJson = "";
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (line.startsWith("{") && line.endsWith("}")) {
        lastJson = line;
        break;
      }
    }

    if (!lastJson) {
      return {
        status: "ERROR",
        statusCode: 0,
        body: output.stdout,
        headers: {},
        duration: Math.round(duration),
        error: "No JSON response from SDK sidecar",
      };
    }

    let result: {
      error?: string;
      statusCode?: number;
      body?: string;
      headers?: Record<string, string>;
      sdkLogs?: unknown[];
    };

    try {
      result = JSON.parse(lastJson);
    } catch {
      return {
        status: "ERROR",
        statusCode: 0,
        body: lastJson,
        headers: {},
        duration: Math.round(duration),
        error: "Invalid JSON in sidecar output",
      };
    }

    const wire = (result as { wire?: unknown }).wire;
    const headers: Record<string, string> = { ...(result.headers || {}) };
    if (result.sdkLogs && Array.isArray(result.sdkLogs)) {
      headers["x-sdk-logs"] = JSON.stringify(result.sdkLogs);
    }

    return {
      status: result.error ? `SDK ${result.statusCode ?? 0}` : "OK",
      statusCode: result.statusCode ?? 0,
      body: result.body ?? "",
      headers,
      duration: Math.round(duration),
      error: result.error,
      ...(isWire(wire) ? { wire } : {}),
    };
  } catch (error) {
    const duration = performance.now() - startTime;
    return {
      status: "ERROR",
      statusCode: 0,
      body: "",
      headers: {},
      duration: Math.round(duration),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
