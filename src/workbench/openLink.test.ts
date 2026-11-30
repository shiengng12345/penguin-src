import { afterEach, describe, expect, it, vi } from 'vitest'

import { noticesNow, dismissNotice } from './components/page/noticeStore'
import { openLink, openLinkFor, openTarget, parseOpenLink, resetOpenTargets, takeOpenTarget, type OpenTarget } from './openLink'

describe('parseOpenLink', () => {
  const valid: Array<[string, OpenTarget]> = [
    ['penguin://open/sls?logstore=app&query=level%3A+ERROR&from=1700000000&to=1700003600&case=%E9%80%80%E6%AC%BE', { module: 'sls', logstore: 'app', query: 'level: ERROR', from: 1700000000, to: 1700003600, case: '退款' }],
    ['penguin://open/sls?project=p&logstore=app&preset=1h&find=4bf92f3577b34da6a3ce929d0e0e4736', { module: 'sls', project: 'p', logstore: 'app', preset: '1h', find: '4bf92f3577b34da6a3ce929d0e0e4736' }],
    ['penguin://open/grafana?uid=abc-1&var=env%3Dqat&var=env%3Duat&var=svc%3Dpay&from=now-6h&to=now&panel=12', { module: 'grafana', uid: 'abc-1', vars: { env: ['qat', 'uat'], svc: ['pay'] }, from: 'now-6h', to: 'now', panel: 12 }],
    ['penguin://open/jenkins?job=team%2Fdeploy&build=42', { module: 'jenkins', job: 'team/deploy', build: 42 }],
    ['penguin://open/vault?site=CP&env=QAT&mount=secret&path=app%2Fconfig', { module: 'vault', site: 'CP', env: 'QAT', mount: 'secret', path: 'app/config' }],
    ['penguin://open/argocd?site=CP&env=QAT&app=pay&kind=Deployment&name=pay', { module: 'argocd', site: 'CP', env: 'QAT', app: 'pay', kind: 'Deployment', name: 'pay' }],
    // CP UAT 2026-11-29 (#41): a pod's log of one container (open_link.rs every_argo_answer_and_an_investigation_link_to_their_page).
    ['penguin://open/argocd?site=CP&env=UAT&app=fpms-nt&pod=api-7c9-x&container=sidecar', { module: 'argocd', site: 'CP', env: 'UAT', app: 'fpms-nt', pod: 'api-7c9-x', container: 'sidecar' }],
    ['penguin://open/broker?connection=c1&topic=persistent%3A%2F%2Fpublic%2Fdefault%2Forders&message=12%3A3', { module: 'broker', connection: 'c1', topic: 'persistent://public/default/orders', message: '12:3' }],
    ['penguin://open/broker?connection=c1&topic=persistent%3A%2F%2Fpublic%2Fdefault%2Forders&position=5&from=latest', { module: 'broker', connection: 'c1', topic: 'persistent://public/default/orders', position: 5, from: 'latest' }],
    ['penguin://open/broker?connection=c1&topic=persistent%3A%2F%2Ft%2Fn%2Fo&view=queue', { module: 'broker', connection: 'c1', topic: 'persistent://t/n/o', view: 'queue' }],
    ['penguin://open/bots?bot=b1&entry=7', { module: 'bots', bot: 'b1', entry: 7, params: {} }],
    ['penguin://open/bots?bot=b1&compose=1&template=t1&p.name=Ann&p.when=today', { module: 'bots', bot: 'b1', compose: true, template: 't1', params: { name: 'Ann', when: 'today' } }],
    ['penguin://open/client?call=0b9f6c1e-7d2a-4c47-9d5e-3f1a2b3c4d5e', { module: 'client', call: '0b9f6c1e-7d2a-4c47-9d5e-3f1a2b3c4d5e' }],
    ['penguin://open/rest?call=c-1', { module: 'rest', call: 'c-1' }],
    // One exact log, its fields marked: the very text the Rust side builds (open_link.rs builds_a_log_link_with_marks).
    ['penguin://open/sls?logstore=app&log=1795868758%7C5F2C1A9B3D7E4C10-1%7C0%7CMTc5NTg2ODc1OA%3D%3D%7C1%7C0&mark=operation&mark=httpStatus', { module: 'sls', logstore: 'app', log: '1795868758|5F2C1A9B3D7E4C10-1|0|MTc5NTg2ODc1OA==|1|0', mark: ['operation', 'httpStatus'] }],
    // CP UAT 2026-11-29: the order and page a search was read in come with it (open_link.rs order_page).
    ['penguin://open/sls?logstore=app&query=level%3A+ERROR&from=1&to=2&order=oldest&page=2&size=20', { module: 'sls', logstore: 'app', query: 'level: ERROR', from: 1, to: 2, order: 'oldest', page: 2, size: 20 }],
  ]
  it.each(valid)('opens %s', (url, target) => {
    expect(parseOpenLink(url)).toEqual({ ok: true, target })
    // The Rust side builds the same text; the inverse gives a link that parses to the same target.
    expect(parseOpenLink(openLinkFor(target))).toEqual({ ok: true, target })
  })

  const invalid: Array<[string, string]> = [
    ['https://example.com/sls?logstore=a', 'another scheme'],
    ['penguin://other/sls?logstore=a', 'another host'],
    ['penguin://open/settings', 'a page links do not open'],
    ['penguin://open/__proto__?x=1', 'a prototype key'],
    ['penguin://open/sls?query=a', 'logstore missing'],
    ['penguin://open/sls?logstore=a&token=x', 'an unknown parameter'],
    ['penguin://open/sls?logstore=a&order=sideways', 'an order that is neither newest nor oldest'],
    ['penguin://open/sls?logstore=a&page=0', 'page 0'],
    ['penguin://open/sls?logstore=a&size=500', 'a page past 100 logs'],
    ['penguin://open/sls?logstore=a&logstore=b', 'a repeated parameter'],
    ['penguin://open/sls?logstore=a#x', 'a fragment'],
    ['penguin://open/sls?logstore=a&from=-1', 'a negative time'],
    ['penguin://open/sls?logstore=a&preset=1y', 'an unknown preset'],
    ['penguin://open/sls?logstore=a&query=javascript%3Aalert(1)', 'a script address'],
    ['penguin://open/sls?logstore=a&query=%0Aa', 'a control character'],
    ['penguin://open/sls?logstore=a&log=x%7CP%7C0%7Cm%7C1%7C0', 'a log whose time is not a number'],
    ['penguin://open/sls?logstore=a&log=1%7CP', 'a log without its packMeta'],
    ['penguin://open/sls?logstore=a&log=1%7CP%7C0%7Cm&mark=http+status', 'a mark with a space'],
    [`penguin://open/sls?logstore=a&log=1%7CP%7C0%7Cm&mark=${'m'.repeat(65)}`, 'a mark too long'],
    ['penguin://open/sls?logstore=a&log=1%7CP%7C0%7Cm&mark=a&mark=b&mark=c&mark=d&mark=e&mark=f', 'a sixth mark'],
    ['penguin://open/sls?logstore=a&mark=httpStatus', 'a mark without a log'],
    ['penguin://open/sls?logstore=a&log=1%7CP%7C0%7Cm&find=trace-1', 'a log with find'],
    ['penguin://open/sls?logstore=a&log=1%7CP%7C0%7Cm&log=1%7CP%7C0%7Cm', 'a log twice'],
    ['penguin://open/sls?logstore=a&query=authorization%3A+Bearer+abcdefghijklmnop', 'a bearer token'],
    ['penguin://open/sls?logstore=a&query=password%3Dhunter2hunter2', 'a password'],
    ['penguin://open/sls?logstore=a&query=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc', 'a JWT'],
    ['penguin://open/sls?logstore=a&query=hvs.abcdefghijklmnopqrstuv', 'a Vault token'],
    ['penguin://open/sls?logstore=a&query=https%3A%2F%2Fu%3Ap%40host', 'user:password@ in an address'],
    ['penguin://open/grafana?uid=..', 'a dot uid'],
    ['penguin://open/grafana?uid=a&from=yesterday', 'a time Grafana does not take'],
    ['penguin://open/grafana?uid=a&var=noequals', 'a variable without a value'],
    ['penguin://open/jenkins?job=a&build=1x', 'a build that is no number'],
    ['penguin://open/vault?site=CP&env=QAT&path=a%2F..%2Fb', 'a path that climbs'],
    ['penguin://open/vault?site=CP', 'env missing'],
    ['penguin://open/broker?connection=c&topic=orders', 'a short topic name'],
    ['penguin://open/broker?connection=c&message=abc', 'a message id that is none'],
    ['penguin://open/broker?connection=c&view=split', 'a view other than the queue'],
    ['penguin://open/bots?bot=b&template=t', 'a template without compose'],
    ['penguin://open/bots?bot=b&compose=yes', 'compose other than 1'],
    ['penguin://open/client?call=a%20b', 'a call id with a space'],
    ['penguin://open/rest', 'call missing'],
  ]
  it.each(invalid)('refuses %s (%s)', (url) => {
    expect(parseOpenLink(url).ok).toBe(false)
  })

  it('refuses oversize links and values', () => {
    expect(parseOpenLink(`penguin://open/sls?logstore=a&query=${'q'.repeat(4097)}`).ok).toBe(false)
    expect(parseOpenLink(`penguin://open/sls?logstore=${'a'.repeat(2049)}`).ok).toBe(false)
    expect(parseOpenLink(`penguin://open/grafana?uid=a${'&var=x%3D1'.repeat(1000)}`).ok).toBe(false)
    expect(parseOpenLink(`penguin://open/sls?logstore=a&query=${'q'.repeat(4096)}`).ok).toBe(true)
  })
})

describe('openTarget', () => {
  afterEach(() => { resetOpenTargets(); dismissNotice(); window.location.hash = '' })

  it('switches to the module that shows the target and hands it over once', () => {
    window.location.hash = '#penguin'
    openTarget({ module: 'jenkins', job: 'a' }, 'ai')
    expect(window.location.hash).toBe('#vault')
    expect(takeOpenTarget(['sls', 'jenkins'])).toEqual({ module: 'jenkins', job: 'a' })
    expect(takeOpenTarget(['jenkins'])).toBeNull()
    expect(noticesNow().at(-1)?.tone).toBe('info')
  })

  it('keeps a deeper route on the module already shown', () => {
    window.location.hash = '#broker/c1/topic'
    openTarget({ module: 'broker', connection: 'c1' })
    expect(window.location.hash).toBe('#broker/c1/topic')
  })

  it('an invalid link changes nothing but says why', () => {
    window.location.hash = '#penguin'
    const listener = vi.fn()
    window.addEventListener('hashchange', listener)
    expect(openLink('penguin://open/sls?logstore=a&query=password%3Dhunter2hunter2')).toBe(false)
    window.removeEventListener('hashchange', listener)
    expect(window.location.hash).toBe('#penguin')
    expect(takeOpenTarget(['sls'])).toBeNull()
    expect(noticesNow().at(-1)?.tone).toBe('error')
  })
})
