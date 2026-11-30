// The generated client a gRPC-Web @snsoft package ships (dist/bundle.esm.js), written by hand for the fixture
// package @snsoft/demo-grpc-web: the same messages and services as its auth.proto and player.proto (the identical
// harness's protos), in connect-es v1 form. fixture-home.mjs bundles it with @bufbuild/protobuf into one ES module,
// which Penguin loads at run time (read_package_bundle, then a blob import) exactly as it loads a real package.
import { MethodKind, proto3 } from '@bufbuild/protobuf'

const Channel = proto3.makeEnum('demo.Channel', [{ no: 0, name: 'SMS' }, { no: 1, name: 'VOICE' }])
const SendSmsCodeRequest = proto3.makeMessageType('demo.SendSmsCodeRequest', () => [
  { no: 1, name: 'phone', kind: 'scalar', T: 9 },
  { no: 2, name: 'countryCode', kind: 'scalar', T: 9 },
  { no: 3, name: 'channel', kind: 'enum', T: proto3.getEnumType(Channel) },
  { no: 4, name: 'retry', kind: 'scalar', T: 5 },
])
const SendSmsCodeResponse = proto3.makeMessageType('demo.SendSmsCodeResponse', () => [{ no: 1, name: 'sent', kind: 'scalar', T: 8 }])
const VerifySmsCodeRequest = proto3.makeMessageType('demo.VerifySmsCodeRequest', () => [
  { no: 1, name: 'phone', kind: 'scalar', T: 9 },
  { no: 2, name: 'code', kind: 'scalar', T: 9 },
])
const VerifySmsCodeResponse = proto3.makeMessageType('demo.VerifySmsCodeResponse', () => [])

const Balance = proto3.makeMessageType('demo.Balance', () => [
  { no: 1, name: 'currency', kind: 'scalar', T: 9 },
  { no: 2, name: 'amount', kind: 'scalar', T: 1 },
])
const GetPlayerProfileRequest = proto3.makeMessageType('demo.getPlayerProfileRequest', () => [
  { no: 1, name: 'playerId', kind: 'scalar', T: 9 },
  { no: 2, name: 'includeBalance', kind: 'scalar', T: 8 },
])
const GetPlayerProfileResponse = proto3.makeMessageType('demo.getPlayerProfileResponse', () => [
  { no: 1, name: 'playerId', kind: 'scalar', T: 9 },
  { no: 2, name: 'nickname', kind: 'scalar', T: 9 },
  { no: 3, name: 'balance', kind: 'message', T: Balance },
])
const ListPlayersRequest = proto3.makeMessageType('demo.listPlayersRequest', () => [{ no: 1, name: 'page', kind: 'scalar', T: 5 }])
const ListPlayersResponse = proto3.makeMessageType('demo.listPlayersResponse', () => [])

const unary = (name, I, O) => ({ name, I, O, kind: MethodKind.Unary })

export const AuthConnect = {
  Auth: {
    typeName: 'demo.Auth',
    methods: {
      sendSmsCode: unary('SendSmsCode', SendSmsCodeRequest, SendSmsCodeResponse),
      verifySmsCode: unary('VerifySmsCode', VerifySmsCodeRequest, VerifySmsCodeResponse),
    },
  },
}

export const PlayerConnect = {
  Player: {
    typeName: 'demo.Player',
    methods: {
      getPlayerProfile: unary('getPlayerProfile', GetPlayerProfileRequest, GetPlayerProfileResponse),
      listPlayers: unary('listPlayers', ListPlayersRequest, ListPlayersResponse),
    },
  },
}
