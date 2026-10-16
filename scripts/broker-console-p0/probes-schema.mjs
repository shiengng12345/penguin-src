// scripts/broker-console-p0/probes-schema.mjs
import { admin, exec, result, topicPath, topicUri, writeEvidence } from "./harness.mjs";

const AVRO_V1 = JSON.stringify({ type: "record", name: "Order", fields: [{ name: "id", type: "long" }] });
const AVRO_V2 = JSON.stringify({ type: "record", name: "Order", fields: [{ name: "id", type: "long" }, { name: "note", type: ["null", "string"], default: null }] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function schemaPath(ctx, name) {
  return `/admin/v2/schemas/${ctx.ns}/${encodeURIComponent(name)}/schema`;
}

async function upload(ctx, name, type, schema, properties = {}) {
  return admin(ctx, "POST", schemaPath(ctx, name), { body: JSON.stringify({ type, schema, properties }) });
}

const brief = (r) => ({ status: r.status, body: r.text.slice(0, 600) });

// Hand-encoded protobuf wire format of descriptor.proto for: syntax="proto3"; message Order { int64 id = 1; } in order.proto
const varint = (n) => { const b = []; while (n > 127) { b.push((n & 127) | 128); n >>>= 7; } b.push(n); return Buffer.from(b); };
const lenField = (num, buf) => Buffer.concat([varint((num << 3) | 2), varint(buf.length), buf]);
const strField = (num, str) => lenField(num, Buffer.from(str, "utf8"));
const intField = (num, n) => Buffer.concat([varint(num << 3), varint(n)]);
export function orderFileDescriptorSet() {
  const field = Buffer.concat([strField(1, "id"), intField(3, 1), intField(4, 1), intField(5, 3), strField(10, "id")]);
  const message = Buffer.concat([strField(1, "Order"), lenField(2, field)]);
  const file = Buffer.concat([strField(1, "order.proto"), lenField(4, message), strField(12, "proto3")]);
  return lenField(1, file);
}
// Broker-verified encoding: KEY_VALUE data is a JSON object whose key/value are schema definitions as JSON OBJECTS (strings are accepted but stored as empty), plus key.schema.type/value.schema.type properties.
const KV_KEY = JSON.stringify({ type: "record", name: "OrderKey", fields: [{ name: "k", type: "string" }] });
const KV_VALUE = JSON.stringify({ type: "record", name: "OrderValue", fields: [{ name: "id", type: "long" }] });

export const schemaProbes = [
  {
    id: "V13",
    async run(ctx) {
      const out = {};
      await admin(ctx, "PUT", topicPath(ctx, "v13-avro"));
      out.avroV1 = brief(await upload(ctx, "v13-avro", "AVRO", AVRO_V1));
      out.avroV2 = brief(await upload(ctx, "v13-avro", "AVRO", AVRO_V2));
      out.latest = (await admin(ctx, "GET", schemaPath(ctx, "v13-avro"))).json;
      const v0 = await admin(ctx, "GET", `${schemaPath(ctx, "v13-avro")}/0`);
      const v1 = await admin(ctx, "GET", `${schemaPath(ctx, "v13-avro")}/1`);
      out.byVersion0 = v0.json; out.byVersion1 = v1.json;
      out.byVersion0Status = v0.status; out.byVersion1Status = v1.status;
      out.allVersions = (await admin(ctx, "GET", `/admin/v2/schemas/${ctx.ns}/v13-avro/schemas`)).json;
      await admin(ctx, "PUT", topicPath(ctx, "v13-json"));
      out.json = brief(await upload(ctx, "v13-json", "JSON", AVRO_V1));
      const roundTrip = async (name, type, schema, properties) => {
        await admin(ctx, "PUT", topicPath(ctx, name));
        const up = await upload(ctx, name, type, schema, properties);
        const got = await admin(ctx, "GET", `${schemaPath(ctx, name)}/0`);
        const typeOk = got.json?.type === type;
        const dataOk = type === "KEY_VALUE" ? (() => { try { const g = JSON.parse(got.json?.data), w = JSON.parse(schema); return JSON.stringify(g.key) === JSON.stringify(w.key) && JSON.stringify(g.value) === JSON.stringify(w.value); } catch { return false; } })()
          : type === "PROTOBUF_NATIVE" ? (() => { try { return JSON.stringify(JSON.parse(got.json?.data)) === JSON.stringify(JSON.parse(schema)); } catch { return false; } })()
          : got.json?.data === schema;
        return { upload: brief(up), fetch: { status: got.status, type: got.json?.type, data: String(got.json?.data ?? "").slice(0, 400), properties: got.json?.properties }, ok: up.status === 200 && got.status === 200 && typeOk && dataOk };
      };
      out.jsonRT = await roundTrip("v13-json", "JSON", AVRO_V1, {});
      out.fileDescriptorSetBase64 = orderFileDescriptorSet().toString("base64");
      out.protoRT = await roundTrip("v13-proto", "PROTOBUF_NATIVE",
        JSON.stringify({ fileDescriptorSet: out.fileDescriptorSetBase64, rootMessageTypeName: "Order", rootFileDescriptorName: "order.proto" }), {});
      out.kvRT = await roundTrip("v13-kv", "KEY_VALUE", JSON.stringify({ key: JSON.parse(KV_KEY), value: JSON.parse(KV_VALUE) }),
        { "kv.encoding.type": "SEPARATED", "key.schema.type": "AVRO", "value.schema.type": "AVRO" });
      await writeEvidence(ctx, "V13-schemas.json", out);
      const avroOk = out.avroV1.status === 200 && out.avroV2.status === 200 && !!out.byVersion0?.data && !!out.byVersion1?.data;
      const types = { AVRO: avroOk, JSON: out.jsonRT.ok, PROTOBUF_NATIVE: out.protoRT.ok, KEY_VALUE: out.kvRT.ok };
      const failed = Object.entries(types).filter(([, v]) => !v).map(([k]) => k);
      const why = (rt) => `${rt.upload.status}/${rt.fetch.status} ${rt.upload.body.replace(/\s+/g, " ").slice(0, 200)}`;
      const detail = [
        `avro v1/v2 ${out.avroV1.status}/${out.avroV2.status} fetch ${!!out.byVersion0?.data}/${!!out.byVersion1?.data}`,
        `json ${why(out.jsonRT)}`, `protobuf_native ${why(out.protoRT)}`, `key_value ${why(out.kvRT)}`,
      ].join("; ");
      return result("V13", failed.length ? "constrained" : "confirmed",
        failed.length ? `failed types: ${failed.join(",")}; ${detail}` : `all four types uploaded and fetched by version; ${detail}`,
        ["V13-schemas.json"]);
    },
  },
  {
    id: "V13b",
    async run(ctx) {
      const name = "v13b";
      const out = { produce: [], entries: [] };
      const put = await admin(ctx, "PUT", topicPath(ctx, name));
      if (put.status !== 204) throw new Error(`create topic: ${put.status} ${put.text}`);
      await admin(ctx, "PUT", `${topicPath(ctx, name)}/subscription/keepalive`);
      const prod = async (schemaArg, msg, n) => {
        const r = await exec(ctx, ["bin/pulsar-client", "produce", topicUri(ctx, name), "-vs", schemaArg, "-s", ";", "-m", msg, "-n", String(n), "--disable-batching"]);
        out.produce.push({ schemaArg, msg, n, code: r.code, stdout: r.stdout.split("\n").filter((l) => /Exception|Error|ERROR|WARN|produced|Caused/.test(l)).join("\n").slice(0, 2500), stderr: r.stderr.slice(-800) });
        return r;
      };
      const r1 = await prod(`avro:${AVRO_V1}`, '{"id":1}', 2);
      await sleep(500);
      out.schemaAfterV1 = (await admin(ctx, "GET", `${schemaPath(ctx, name)}`)).json;
      const r2 = await prod(`avro:${AVRO_V2}`, '{"id":2,"note":null}', 2);
      await sleep(500);
      out.schemaAfterV2 = (await admin(ctx, "GET", `${schemaPath(ctx, name)}`)).json;
      out.allVersions = (await admin(ctx, "GET", `/admin/v2/schemas/${ctx.ns}/${name}/schemas`)).json;
      const internal = (await admin(ctx, "GET", `${topicPath(ctx, name)}/internalStats`)).json;
      out.currentLedgerEntries = internal?.currentLedgerEntries;
      const lastId = internal?.ledgers?.at(-1)?.ledgerId;
      const ledgers = (internal?.ledgers ?? []).map((l) => (l.ledgerId === lastId && l.entries === 0 ? { ...l, entries: internal.currentLedgerEntries } : l)).filter((l) => l.entries > 0);
      for (const L of ledgers) {
        for (let e = 0; e < L.entries; e++) {
          const r = await admin(ctx, "GET", `${topicPath(ctx, name)}/ledger/${L.ledgerId}/entry/${e}`);
          const schemaHdr = Object.fromEntries([...r.headers.entries()].filter(([k]) => /schema/i.test(k)));
          out.entries.push({ via: "ledger/entry", l: L.ledgerId, e, status: r.status, schemaHeaders: schemaHdr, body: r.text.slice(0, 200), allPulsarHeaders: Object.fromEntries([...r.headers.entries()].filter(([k]) => k.startsWith("x-pulsar"))) });
        }
      }
      for (let p = 1; p <= 4; p++) {
        const r = await admin(ctx, "GET", `${topicPath(ctx, name)}/examinemessage?initialPosition=earliest&messagePosition=${p}`);
        out.entries.push({ via: "examinemessage", pos: p, status: r.status, schemaHeaders: Object.fromEntries([...r.headers.entries()].filter(([k]) => /schema/i.test(k))), id: r.headers.get("x-pulsar-message-id"), body: r.text.slice(0, 200) });
      }
      // Resolve each distinct header value against schema versions.
      const versions = out.allVersions?.getSchemaResponses ?? [];
      out.resolved = [];
      const seen = new Set();
      for (const en of out.entries) {
        const h = en.schemaHeaders["x-pulsar-base64-schema-version"] ?? en.schemaHeaders["x-pulsar-schema-version"] ?? Object.values(en.schemaHeaders)[0];
        en.schemaVersionHeader = h ?? null;
        if (h && !seen.has(h)) {
          seen.add(h);
          let decoded = null;
          if (en.schemaHeaders["x-pulsar-base64-schema-version"]) { const b = Buffer.from(h, "base64"); decoded = b.length === 8 ? Number(b.readBigInt64BE()) : null; }
          const g = decoded !== null ? await admin(ctx, "GET", `${schemaPath(ctx, name)}/${decoded}`) : null;
          out.resolved.push({ header: h, decodedVersion: decoded, fetchStatus: g?.status ?? null, schemaFound: !!g?.json?.data });
        }
      }
      await writeEvidence(ctx, "V13b-schema-version-on-messages.json", out);
      const withHdr = out.entries.filter((x) => x.status === 200 && x.schemaVersionHeader);
      const okEntries = out.entries.filter((x) => x.status === 200);
      const distinct = new Set(withHdr.map((x) => x.schemaVersionHeader));
      const resolvedAll = out.resolved.length > 0 && out.resolved.every((x) => x.schemaFound);
      let verdict = "blocked";
      if (withHdr.length && distinct.size >= 2 && resolvedAll && withHdr.length === okEntries.length) verdict = "confirmed";
      else if (withHdr.length || out.schemaAfterV2) verdict = "constrained";
      if (r1.code !== 0 || r2.code !== 0) verdict = withHdr.length ? "constrained" : "blocked";
      return result("V13b", verdict,
        `produce exit ${r1.code}/${r2.code}; entries read ${okEntries.length}; with schema-version header ${withHdr.length}; distinct ${distinct.size}; resolved ${JSON.stringify(out.resolved)}; api versions ${versions.length}`,
        ["V13b-schema-version-on-messages.json"]);
    },
  },
  {
    id: "V14",
    async run(ctx) {
      const r = await admin(ctx, "GET", "/admin/v3/transactions/coordinators");
      const cfg = await admin(ctx, "GET", "/admin/v2/brokers/configuration/runtime");
      const txKeys = Object.fromEntries(Object.entries(cfg.json ?? {}).filter(([k]) => /transaction/i.test(k)));
      const enabled = r.status === 200;
      await writeEvidence(ctx, "V14-transactions.json", { coordinators: { status: r.status, body: r.text.slice(0, 2000) }, runtimeConfigTransactionKeys: txKeys, transactionCoordinatorEnabledKeyPresent: cfg.json ? "transactionCoordinatorEnabled" in cfg.json : null });
      return result("V14", enabled ? "confirmed" : "constrained",
        enabled
          ? `transaction coordinator available (HTTP 200); live marker/aborted visibility check via ledger/entry still required in Phase 2b (not attempted here); runtime transaction keys ${JSON.stringify(txKeys)}`
          : `transactions not enabled (coordinators HTTP ${r.status}: ${r.text.slice(0, 120)}); runtime config transaction keys ${JSON.stringify(txKeys)} (transactionCoordinatorEnabled key present: ${cfg.json ? "transactionCoordinatorEnabled" in cfg.json : "n/a"}); broker not reconfigured; substitute: Phase 2b unit tests with recorded binary fixtures of transaction-marker and aborted entries`,
        ["V14-transactions.json"]);
    },
  },
];
