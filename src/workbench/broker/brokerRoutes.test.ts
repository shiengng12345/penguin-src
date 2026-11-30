import { describe, expect, it } from 'vitest'

import {
  addPulsarHref, brokerHref, brokerRoute, connectionHref, parseBrokerHash, pulsarMoreHref, pulsarsHref, topicHref,
} from './brokerRoutes'

const TOPIC = 'persistent://public/orders/created'
const C = '11111111-1111-4111-8111-111111111111'

describe('Broker addresses', () => {
  it('only its own hash is a Broker route', () => {
    expect(parseBrokerHash('#broker')).toEqual([])
    expect(parseBrokerHash('#broker/sends')).toEqual(['sends'])
    expect(parseBrokerHash('#brokerage')).toBeNull()
    expect(parseBrokerHash('#admin')).toBeNull()
  })

  it('the table and the add form have one address each: every Pulsar is on this machine', () => {
    expect(pulsarsHref()).toBe('#broker')
    expect(addPulsarHref()).toBe('#broker/connections/new')
    expect(brokerRoute(parseBrokerHash(addPulsarHref())!)).toEqual({ page: 'add' })
    expect(brokerRoute(parseBrokerHash('#broker?site=BP')!)).toEqual({ page: 'pulsars' })
    expect(parseBrokerHash('#brokerage?site=BP')).toBeNull()
  })

  it('a search has its own address', () => {
    expect(brokerRoute(parseBrokerHash(brokerHref('search'))!)).toEqual({ page: 'search' })
  })

  it('a topic name with slashes survives the address', () => {
    const href = topicHref(C, TOPIC, 'messages')
    expect(href).not.toContain('persistent://')
    expect(brokerRoute(parseBrokerHash(href)!))
      .toEqual({ page: 'pulsar', connectionId: C, topic: TOPIC, panel: 'messages' })
    expect(brokerRoute(parseBrokerHash(topicHref(C, TOPIC))!))
      .toEqual({ page: 'pulsar', connectionId: C, topic: TOPIC, panel: undefined })
  })

  it('every old tab link lands inside the Pulsar; the ones with a part to open still open it', () => {
    for (const tab of ['send', 'consume']) {
      expect(brokerRoute(['topic', C, TOPIC, tab]))
        .toEqual({ page: 'pulsar', connectionId: C, topic: TOPIC, panel: undefined })
    }
    expect(brokerRoute(['topic', C, TOPIC, 'state'])).toMatchObject({ page: 'pulsar', topic: TOPIC, panel: 'state' })
    expect(brokerRoute(parseBrokerHash(connectionHref(C))!)).toEqual({ page: 'pulsar', connectionId: C })
    expect(brokerRoute(['topic', C])).toMatchObject({ page: 'pulsar', connectionId: C, topic: undefined })
  })

  it('the main page is the table of Pulsars, and the old list address lands on it', () => {
    expect(brokerRoute([])).toEqual({ page: 'pulsars' })
    expect(brokerRoute(['connections'])).toEqual({ page: 'pulsars' })
    expect(brokerRoute(['nothing'])).toEqual({ page: 'pulsars' })
    expect(brokerRoute(['topics'])).toEqual({ page: 'pulsars' })
  })

  it('an old connection address is that Pulsar\'s settings, and its new one is Add Pulsar', () => {
    expect(brokerRoute(['connections', 'new'])).toEqual({ page: 'add' })
    expect(brokerRoute(['connections', C])).toEqual({ page: 'more', connectionId: C, section: 'settings' })
    expect(brokerRoute(parseBrokerHash(pulsarMoreHref(C, 'sends'))!))
      .toEqual({ page: 'more', connectionId: C, section: 'sends' })
    // What is not on this machine has no address: Permissions, the catalog and saved runs land on the table.
    for (const section of ['permissions', 'catalog', 'capsules']) {
      expect(brokerRoute(['pulsar', C, section])).toEqual({ page: 'pulsars' })
    }
    expect(brokerRoute(['pulsar', C, 'nonsense'])).toEqual({ page: 'pulsars' })
  })

  it('the other pages keep their addresses; the ones not on this machine land on the table', () => {
    expect(brokerRoute(['sends', 'x'])).toEqual({ page: 'sends', id: 'x' })
    for (const page of [['grants'], ['catalog'], ['catalog', C], ['capsules', C]]) expect(brokerRoute(page)).toEqual({ page: 'pulsars' })
  })

  it('a malformed escape in an address is kept as written, never a crash', () => {
    expect(parseBrokerHash('#broker/topic/%E0%A4%A')).toEqual(['topic', '%E0%A4%A'])
  })
})
