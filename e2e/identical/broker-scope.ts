// Which Broker reference states (docs/upgrade/reference/broker/manifest.json) this pixel check compares. B1 is the
// Broker's browse step (the plan's "B1 Broker 浏览": shell, connections, topics, details, message reading), B2 its
// composer, sending and sends ledger (composer, variables, send, sends, More > What was sent). Every other
// state is listed here with why it is not compared: NOT-YET (a later step: B3 live
// and search), or REMOVED (a concept Penguin deletes: organization, role, grant, organization sites, catalog).
// The spec refuses to run when a manifest state is in none of these lists.

export const NOT_YET_SECTIONS: Record<string, string> = {
}

export const REMOVED_SECTIONS: Record<string, string> = {
  'event-form': 'Catalog is not ported: the event form is built from catalog entries (schemas, samples, lanes)',
}

export const NOT_YET_STATES: Record<string, string> = {
}

export const REMOVED_STATES: Record<string, string> = {
  // B2 (sending and the sends ledger): what Penguin's send path has no such thing for.
  'composer-busy': 'no validation queue: Penguin checks a message in Rust as it prepares it, so VALIDATION_BUSY never happens',
  'send-refused-untrusted-broker': 'trusted broker lists: an organization Admin\'s list of trusted brokers, deleted with the advanced connection fields (B1)',
  'send-plan': 'catalog: an event\'s older versions\' topics come from the catalog check (events/check)',
  'send-plan-topic-missing': 'catalog: the plan is the catalog check\'s answer (events/check topic_exists)',
  'send-plan-unchecked': 'catalog: the plan is the catalog check\'s answer (events/check topic_exists)',
  'send-lanes-waiting': 'catalog: one lane per catalog version of an event',
  'send-lanes-settled': 'catalog: one lane per catalog version of an event',
  'send-two-versions': 'catalog: one row per catalog version of an event',
  'send-invalid-offer': 'catalog + role: an event schema\'s violations, and an Admin\'s right to send it invalid',
  'send-invalid-dialog': 'catalog + role: sending against the catalog schema on purpose',
  'send-invalid-sent': 'catalog + role: sending against the catalog schema on purpose',
  'sends-detail-unknown-member': 'role: a member with broker.send only, who may not resolve',
  'sends-unavailable': 'role: a member with broker.state.view only, who may not see sends',
  'add-pulsar-unavailable': 'role: a member without broker.connection.manage (no roles in Penguin)',
  'pulsars-access-error': 'role: the organization rights endpoint (/broker/access) failing; Penguin has no access check',
  'pulsars-empty-member': 'role: a member\'s empty list',
  'pulsars-member': 'role: a member\'s list (no Add, no addresses)',
  'pulsars-no-access': 'role: a member with no Broker right',
  'pulsars-list-site-br': 'organization sites: a second site tab (BR); Penguin has one site, this machine (accepted deviation)',
  'pulsars-no-sites': 'organization sites: "No sites yet" with a link to Admin > Sites',
  'more-menu-member': 'role: a member\'s More menu',
  'targets-events': 'catalog: Show: Events lists catalog events',
  'targets-catalog-problem': 'catalog: the catalog\'s event list failing',
  'targets-no-grant': 'grant: a topic the member has no grant on',
  'topic-dead-letters': 'catalog: the dead-letter topic is named by the catalog entry',
  'topic-dead-letters-denied': 'catalog + grant: a catalog-named dead-letter topic without a grant',
  'topic-look-only-member': 'role: a member with broker.state.view only',
  'topic-send-only-member': 'role: a member with broker.send only',
  'topic-state-refused-member': 'role: a member\'s view of a refused state read',
  'messages-no-body-right': 'role: a member without broker.body.view',
  'live-ended-rights-changed': 'role/grant: a live session ended because the person\'s right changed',
  'live-ended-signed-out': 'session: a live session ended because the person signed out (no sign-in in Penguin)',
  'live-ended-check-unavailable': 'role/grant: the person\'s rights could not be checked again',
  'live-no-bodies': 'role: a member with broker.receive only (bodies withheld)',
  'live-no-right': 'role: a member without broker.receive',
  'live-row-withheld': 'role: a body withheld for a member without broker.body.view',
  'search-rights-changed': 'role/grant: a search ended because the person\'s right changed',
  'search-unavailable': 'role: a member without broker.body.view',
}

export type Scope = { kind: 'compared' } | { kind: 'not-yet' | 'removed'; why: string }

export function scopeOf(state: { name: string; section: string }): Scope {
  const notYet = NOT_YET_STATES[state.name] ?? NOT_YET_SECTIONS[state.section]
  if (notYet) return { kind: 'not-yet', why: notYet }
  const removed = REMOVED_STATES[state.name] ?? REMOVED_SECTIONS[state.section]
  if (removed) return { kind: 'removed', why: removed }
  return { kind: 'compared' }
}
