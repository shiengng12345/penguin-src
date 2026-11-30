// Request signing v1 (the ntshared request-signing SPEC §1-§3): HMAC-SHA256 over a
// length-prefixed canonical string. The native gRPC sidecar script embeds this
// function's source text, so it must stay self-contained: it takes `crypto`
// (node:crypto) as a parameter and calls nothing else of this package.

/** The node:crypto surface signBytes uses. */
export interface SigningCrypto {
  createHash(algorithm: "sha256"): { update(data: Uint8Array): { digest(encoding: "hex"): string } };
  createHmac(algorithm: "sha256", key: string): { update(data: string, encoding: "utf8"): { digest(encoding: "hex"): string } };
}

export interface SignBytesInput {
  /** The key as its UTF-8 text (64 lowercase hex characters), never hex-decoded. */
  secret: string;
  requesterId: string;
  /** Unix milliseconds, as decimal text. */
  timestamp: string;
  /** The gRPC path's last segment. */
  method: string;
  /** The serialized protobuf message, without the 5-byte gRPC frame header. */
  body: Uint8Array;
}

export interface SignedBytes {
  bodyHash: string;
  canonical: string;
  /** `v1:` + 64 lowercase hex characters. */
  signature: string;
}

export function signBytes(crypto: SigningCrypto, { secret, requesterId, timestamp, method, body }: SignBytesInput): SignedBytes {
  const bodyHash = crypto.createHash("sha256").update(body).digest("hex");
  const field = (value: string) => new TextEncoder().encode(value).length + ":" + value;
  const canonical = [requesterId, timestamp, method, bodyHash].map(field).join("\n");
  const signature = "v1:" + crypto.createHmac("sha256", secret).update(canonical, "utf8").digest("hex");
  return { bodyHash, canonical, signature };
}
