// What a Client request is made of: the request on a method, and what a call sends. One place, so every caller
// sends the same thing the same way.
import type { ClientMethod, ClientPinnedPackage, ClientRequestDefinition, ClientService } from './clientApi'
import { apiDefinition, bodyForEditor, followSelectedVersion, generateDefaultJson } from './clientAssist'
import { pairFields } from './environmentPair'
import { servicePathFor, transportOf } from './clientTabs'
import type { PackageSigning } from './requestSigningForm'

/** A request on that method, from a base definition (its URL, headers and variables stay) and the package's signing. */
export function requestForMethod(base: ClientRequestDefinition, pkg: ClientPinnedPackage, service: ClientService, method: ClientMethod, signing: PackageSigning): ClientRequestDefinition {
  const protocol = pkg.protocol
  // The base's own on gRPC-Web; coming from another protocol, gRPC-Web's default.
  const transport = protocol === 'grpc-web' && base.protocol === 'grpc-web' ? base.transport : undefined
  return {
    ...base,
    protocol,
    package: pkg.package,
    transport,
    signing_service: undefined,
    signing_key: undefined,
    ...signing,
    method_full_name: method.fullName,
    body: bodyForEditor(method.defaultBody ?? (method.requestFields.length > 0 ? JSON.stringify(generateDefaultJson(method.requestFields), null, 2) : '{}')),
    ...(protocol === 'sdk'
      ? { service_name: service.name, method_name: method.name, service_path: undefined }
      : { service_path: servicePathFor(method.fullName, transportOf({ protocol, transport })), service_name: undefined, method_name: undefined }),
  }
}

/** What a call, a preview or a network check sends: the request at the installed version, and its site and environment. */
export function callInput(definition: ClientRequestDefinition, choice: string | null, packages: ClientPinnedPackage[], exact = false) {
  return {
    definition: apiDefinition(followSelectedVersion(definition, packages, exact)),
    ...pairFields(choice),
  }
}
