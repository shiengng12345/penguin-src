export type {
  ProtoService,
  ProtoMethod,
  FieldInfo,
  MetadataEntry,
  ResponseState,
  WireHeader,
  WireRecord,
  ConnectMessageType,
  ConnectMethodDef,
  ConnectServiceDef,
} from "./types.js";

export { logger, setLoggerSink, type LoggerSink } from "./logger.js";
export { parseProtoContent, generateDefaultJson, generateMethodPath, methodSchemaCompleteness } from "./proto-parser.js";
export {
  computeServicePath,
  computeConnectServicePath,
  parseWebRpcServicePath,
  type ParsedWebRpcPath,
} from "./service-path.js";
export {
  parseGrpcWebFrames,
  parseGrpcTrailers,
  decodeUnknownMessage,
  bytesToHex,
  bytesToBase64,
  GrpcWebParseError,
  CONNECT_END_STREAM_FLAG,
  parseConnectEndStream,
  classifyProtoResponse,
  type ConnectEndStream,
  type ProtoResponseKind,
  type GrpcWebFrame,
  type GrpcTrailer,
  type WireField,
  type WireView,
  type WireDecodeCaps,
} from "./grpc-web-frames.js";
export { parseSdkDts } from "./sdk-parser.js";
export { discoverServices } from "./discover-services.js";
export { normalizeGrpcJsonBody, type GrpcJsonRequestType } from "./grpc-json.js";
export {
  isAllowedSnsoftPackageSpec,
  normalizePackageSpec,
  protocolFromSnsoftPackageName,
  protocolFromSnsoftPackageSpec,
  snsoftPackageNameFromSpec,
  type SnsoftPackageProtocol,
} from "./package-spec.js";
export { callGrpcWeb, callConnect, type LoadPackageModule, type WebRpcProtocol } from "./grpc-web-client.js";
export type { SidecarRunner, SidecarOutput, SidecarScript, SidecarKind } from "./sidecar-runner.js";
export {
  composeSidecarStdin,
  SIDECAR_ENV_ALLOWLIST,
  SIDECAR_DEFAULT_TIMEOUT_MS,
  SIDECAR_OUTPUT_LIMIT_BYTES,
} from "./sidecar-runner.js";
export {
  callGrpcNative,
  buildGrpcNativeScript,
  isWire,
  GRPC_NATIVE_SIDECAR_SCRIPT,
  type GrpcNativeCallParams,
} from "./grpc-native-client.js";
export {
  callSdk,
  buildSdkScript,
  SDK_SIDECAR_SCRIPT,
  type SdkCallParams,
} from "./sdk-client.js";
export { signBytes, type SignBytesInput, type SignedBytes, type SigningCrypto } from "./request-signing.js";
export { PENGUIN_REQUEST_ID_HEADER, generatePenguinRequestId } from "./request-id.js";
