// Where a message goes: one connection and one topic, as one string, so a draft, a send and a
// page can all say which target they belong to and be told apart from any other.

export const targetAddress = (connectionId: string, topic: string): string => `${connectionId}\n${topic}`

export function addressParts(address: string): { connectionId: string; topic: string } {
  const at = address.indexOf('\n')
  return { connectionId: address.slice(0, at), topic: address.slice(at + 1) }
}
