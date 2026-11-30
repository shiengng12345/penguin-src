import { describe, expect, it } from 'vitest'

import type { BrokerConnection } from './brokerApi'
import { NEW_CONNECTION, adminUrlCannotBeGuessed, fieldsOfConnection, inputOfFields, isComplete } from './connectionForm'

const saved = (over: Partial<BrokerConnection> = {}): BrokerConnection => ({
  id: 'c1', name: 'QAT', environment: 'qat', service_url: 'pulsar://localhost:6650', admin_url: 'http://localhost:8080',
  status: 'ACTIVE', read_only: true, last_status: 'unknown', version: 3, stopped_at_ms: null, mask_rules: [], send_token_version: 0, read_token_version: 0, default_namespace: 'public/default', send_any_topic: true, ...over,
})

describe('the connection form', () => {
  it('a new Pulsar is asked for no site and no environment of Penguin\'s own', () => {
    // Where it is (a site × environment of the owner's) is bound beside the row, never a field of it.
    expect(NEW_CONNECTION).toEqual({ name: '', serviceUrl: '', adminUrl: '', masks: [] })
    expect(inputOfFields(NEW_CONNECTION).environment).toBe('unknown')
  })

  it('an empty admin box is none, never an empty address', () => {
    const filled = { ...NEW_CONNECTION, name: 'n', serviceUrl: ' pulsar://a:6650 ', adminUrl: ' ' }
    expect(inputOfFields(filled)).toEqual({ name: 'n', environment: 'unknown', service_url: 'pulsar://a:6650', admin_url: null, mask_rules: [] })
    expect(inputOfFields({ ...filled, adminUrl: ' https://a:8443 ' }).admin_url).toBe('https://a:8443')
    expect(fieldsOfConnection(saved({ admin_url: null })).adminUrl).toBe('')
  })

  it('a saved connection comes back as the same input, with the kind it is stored with: nothing looks changed', () => {
    const connection = saved({ mask_rules: [{ contains: 'password' }, { exact: 'ssn' }] })
    expect(inputOfFields(fieldsOfConnection(connection), connection.environment)).toEqual({
      name: 'QAT', environment: 'qat', service_url: connection.service_url, admin_url: connection.admin_url, mask_rules: connection.mask_rules,
    })
  })

  it('asks for a name and an address; the admin address is optional', () => {
    const filled = { ...NEW_CONNECTION, name: 'n', serviceUrl: 's' }
    expect(isComplete(inputOfFields(filled))).toBe(true)
    expect(isComplete(inputOfFields({ ...filled, name: ' ' }))).toBe(false)
    expect(isComplete(inputOfFields({ ...filled, serviceUrl: '' }))).toBe(false)
  })

  it('says a port other than Pulsar\'s standard one tells nothing of the admin address, and nothing of what it cannot read', () => {
    expect(adminUrlCannotBeGuessed('pulsar+ssl://localhost:16651')).toBe(true)
    expect(adminUrlCannotBeGuessed('PULSAR://broker.qat:7000')).toBe(true)
    expect(adminUrlCannotBeGuessed('pulsar://broker.qat:6650')).toBe(false)
    expect(adminUrlCannotBeGuessed(' pulsar+ssl://broker.uat:6651/ ')).toBe(false)
    expect(adminUrlCannotBeGuessed('pulsar+ssl://broker.uat')).toBe(false)
    expect(adminUrlCannotBeGuessed('pulsar://a.example:6650,b.example:6650')).toBe(false)
    expect(adminUrlCannotBeGuessed('https://not-pulsar')).toBe(false)
    expect(adminUrlCannotBeGuessed('nonsense')).toBe(false)
    expect(adminUrlCannotBeGuessed('')).toBe(false)
  })
})
