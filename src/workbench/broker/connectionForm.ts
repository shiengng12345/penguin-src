// The connection form's fields and what they mean to Penguin's connection row, without a page.
import type { BrokerEnvironmentKind } from '@penguin/broker-contracts'

import type { BrokerConnection, BrokerConnectionInput } from './brokerApi'
import { maskRows, maskRules, type MaskRow } from './brokerLogic'

/** What a person types for a Pulsar. Where it is (a site × environment of theirs) is not a field of the row: it is
 *  bound beside it (`pulsarPlace`), and nothing here names a site or an environment of Penguin's own. */
export interface ConnectionFields {
  name: string
  serviceUrl: string
  adminUrl: string
  masks: MaskRow[]
}

export const NEW_CONNECTION: ConnectionFields = { name: '', serviceUrl: '', adminUrl: '', masks: [] }

export const fieldsOfConnection = (connection: BrokerConnection): ConnectionFields => ({
  name: connection.name,
  serviceUrl: connection.service_url,
  adminUrl: connection.admin_url ?? '',
  masks: maskRows(connection.mask_rules),
})

/** What the fields save. `environment` is the row's stored kind: a saved Pulsar keeps its own, a new one has none. */
export const inputOfFields = (fields: ConnectionFields, environment: BrokerEnvironmentKind = 'unknown'): BrokerConnectionInput => ({
  name: fields.name.trim(),
  environment,
  service_url: fields.serviceUrl.trim(),
  // Optional: without it the topic lists, state and messages are off, and say so.
  admin_url: fields.adminUrl.trim() === '' ? null : fields.adminUrl.trim(),
  mask_rules: maskRules(fields.masks),
})

/** What a connection cannot go without. Penguin's own rules (brokerApi `connectionProblem`) have the last word. */
export const isComplete = (input: BrokerConnectionInput): boolean => Boolean(input.name && input.service_url)

/**
 * A real Pulsar address on a port other than Pulsar's standard one (6650, 6651 over TLS) says nothing about where its
 * admin API is: the form says the person must ask for this one. (Where it usually is: `guessAdminUrls`.)
 */
export function adminUrlCannotBeGuessed(serviceUrl: string): boolean {
  const match = /^(pulsar|pulsar\+ssl):\/\/[^/:,]+(?::(\d+))?/i.exec(serviceUrl.trim().split(',')[0] ?? '')
  if (match === null) return false
  const standard = match[1]!.toLowerCase() === 'pulsar' ? '6650' : '6651'
  return (match[2] ?? standard) !== standard
}

