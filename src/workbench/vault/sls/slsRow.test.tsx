// One log's row as the owner approved it on 2026-11-28 (docs/upgrade/final/mockups/sls-density-2026-11-28): number │
// time │ names │ values; its tags as a small named table (C 小表格, 2026-12-01; long ids behind "+N"), ⌘F opening "+N",
// the unnamed field, V1 names.
import { fireEvent, render, screen, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string) => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined)) }))

import { setLanguage } from '@/workbench/lib/i18n'
import type { SlsLog } from '../opsApi'
import type { SlsDisplay } from '../opsLocal'
import { chipsOf, LogRow, nameColumns, ValueMenu, type ValueActions, type ValuePick } from './SlsLogs'
import { FindTerms } from './SlsObject'
import { SlsColour } from './slsColour'
import { DEFAULT_DISPLAY } from './SlsView'

const NOW_S = Math.floor(new Date(2026, 10, 27, 17, 38, 7).getTime() / 1000)
const NODE = 'ap-southeast-1.172.31.9.9'
const IMAGE = 'platform-registry-vpc.ap-southeast-1.cr.aliyuncs.com/payment-private/demo-sw:1.0.0__20261128-09-52'
const k8s = (patch: Partial<SlsLog> = {}): SlsLog => ({
  time: NOW_S, source: '172.31.9.9', topic: '', packId: 'PACK-1', packMeta: '0|meta|1|0',
  tags: { __hostname__: NODE, __receive_time__: String(NOW_S + 2), _node_ip_: '172.31.9.9', _node_name_: NODE, _image_name_: IMAGE, cluster: 'demo-cluster' },
  fields: { '': 'payment-private-rollout', _container_name_: 'payment-private-rollout', content: 'INFO ok' },
  ...patch,
})

function Row(props: { log: SlsLog; terms?: string[] | null; display?: SlsDisplay; onPick?: (pick: unknown) => void }): ReactElement {
  return (
    <FindTerms.Provider value={props.terms ?? null}>
      <LogRow log={props.log} n={1} name="1" display={props.display ?? DEFAULT_DISPLAY} open unfold={false} fields={null}
        onToggle={() => undefined} onPick={props.onPick ?? (() => undefined)} onContext={() => undefined} onCopy={() => undefined} />
    </FindTerms.Provider>
  )
}
const table = (): HTMLElement => screen.getByTestId('sls-log-tags')
const names = (): string[] => within(table()).getAllByTestId('sls-tag-name').map((one) => one.textContent ?? '')
const values = (): string[] => within(table()).getAllByTestId('sls-tag').map((one) => one.textContent ?? '')
/** Each name's place in the wide table: [its name, row, column] (the value sits in the next column). */
const places = (): Array<[string, string, string]> => within(table()).getAllByTestId('sls-tag-name').map((one) => [one.textContent ?? '', one.style.getPropertyValue('--tag-row'), one.style.getPropertyValue('--tag-col')])

beforeEach(() => setLanguage('en'))

// Made up, shaped like a Kubernetes log on the owner's screen (C 小表格 mock): every tag the table names, the long ids,
// a tag repeating the node's IP, and one tag no table line names.
const POD = 'demo-sw-consumer-5b5cd8fddd-cwz92'
const pod = (patch: Partial<SlsLog> = {}): SlsLog => k8s({
  source: '172.20.0.67', topic: 'k8s-group-0000demo',
  tags: {
    __hostname__: 'ap-southeast-1.172.20.0.67', __path__: '/var/log/application.log', __receive_time__: String(NOW_S + 2), _namespace_: 'demo', _pod_name_: POD,
    _container_name_: 'demo-sw-consumer', _image_name_: IMAGE, _container_ip_: '172.20.0.99', _pod_uid_: '6f1846f2-14dd-4edb-a0cf-b3e2d5a6f993',
    _cluster_id_: 'c0000demo', __user_defined_id__: 'k8s-group-c0000demo', _node_ip_: '172.20.0.67', team: 'payments',
  },
  ...patch,
})

describe('the tags table (C 小表格)', () => {
  it('names each tag, the pod’s left and the node’s right in a fixed order, any other after them; long ids and repeats wait behind +N', () => {
    render(<Row log={pod()} />)
    expect(names()).toEqual(['Namespace', 'Pod', 'Container', 'Image', 'team', 'Node IP', 'Pod IP', 'Host', 'File'])
    expect(places()).toEqual([
      ['Namespace', '1', '1'], ['Pod', '2', '1'], ['Container', '3', '1'], ['Image', '4', '1'], ['team', '5', '1'],
      ['Node IP', '1', '3'], ['Pod IP', '2', '3'], ['Host', '3', '3'], ['File', '4', '3'],
    ])
    expect(values()).toEqual(['demo', POD, 'demo-sw-consumer', chipsOf(pod()).find((one) => one.id === '_image_name_')!.shown, 'payments', '172.20.0.67', '172.20.0.99', 'ap-southeast-1.172.20.0.67', '/var/log/application.log'])
    // Each value its own line's value, cut with "…" when too long, the whole in its tip; the names are not the log's text.
    const image = within(table()).getAllByTestId('sls-tag')[3]!
    expect(image.className).toContain('truncate')
    expect(image.getAttribute('data-tip')).toBe(`__tag__:_image_name_: ${IMAGE}`)
    expect(within(table()).getAllByTestId('sls-tag-name').every((one) => one.hasAttribute('data-find-skip'))).toBe(true)
    const node = within(table()).getAllByTestId('sls-tag')[5]!
    expect(node.getAttribute('data-tip')).toMatch(/^__source__: 172\.20\.0\.67 \(__tag__:_node_ip_ has this value too\)$/)
    const more = screen.getByTestId('sls-tags-more')
    expect(more.textContent).toBe('+7')
    expect(more.getAttribute('aria-expanded')).toBe('false')
    expect(more.parentElement!.getAttribute('data-tip')).toBe('7 more tags (long ids, when SLS received the log, or the same value as one shown): __tag__:__receive_time__, __tag__:_pod_uid_, __tag__:_cluster_id_, __tag__:__user_defined_id__, __tag__:_node_ip_, __tag__:__pack_id__, __topic__')
  })

  it('+N opens its tags as more lines of the table, two a line, the ids by short names (the key in the tip); 收起 folds them away', () => {
    render(<Row log={pod()} />)
    const more = screen.getByTestId('sls-tags-more')
    fireEvent.click(more)
    expect(more.getAttribute('aria-expanded')).toBe('true')
    expect(places().slice(9)).toEqual([
      ['Received', '6', '1'], ['Pod UID', '6', '3'], ['Cluster ID', '7', '1'], ['Log group', '7', '3'],
      ['_node_ip_', '8', '1'], ['Pack ID', '8', '3'], ['Topic', '9', '1'],
    ])
    expect(within(table()).getAllByTestId('sls-tag')[12]!.getAttribute('data-tip')).toBe('__tag__:__user_defined_id__: k8s-group-c0000demo')
    expect(values().slice(9)).toEqual([chipsOf(pod()).find((one) => one.id === '__receive_time__')!.shown, '6f1846f2-14dd-4edb-a0cf-b3e2d5a6f993', 'c0000demo', 'k8s-group-c0000demo', '172.20.0.67', 'PACK-1', 'k8s-group-0000demo'])
    fireEvent.click(more)
    expect(names()).toHaveLength(9)
  })

  it('a value opens the value menu, by click or by key, as a chip did', () => {
    const onPick = vi.fn()
    render(<Row log={pod()} onPick={onPick} />)
    const [namespace, , , , , node] = within(table()).getAllByTestId('sls-tag')
    expect(namespace!.getAttribute('role')).toBe('button')
    expect(namespace!.tabIndex).toBe(0)
    fireEvent.click(namespace!)
    expect(onPick).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'tag', key: '_namespace_', value: 'demo', anchor: namespace }))
    fireEvent.keyDown(node!, { key: 'Enter' })
    expect(onPick).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'source', key: '__source__', value: '172.20.0.67', anchor: node }))
  })

  it('in Chinese, each name is its Chinese name', () => {
    setLanguage('zh')
    try {
      render(<Row log={pod()} />)
      expect(names()).toEqual(['命名空间', 'Pod', '容器', '镜像', 'team', '节点 IP', 'Pod IP', '主机', '文件'])
    } finally {
      setLanguage('en')
    }
  })

  it('a logstore not on Kubernetes keeps two columns, its own tags named by their key; a log with no tag has no table', () => {
    const { unmount } = render(<Row log={k8s({ source: '10.0.0.8', packId: null, tags: { __hostname__: 'web-1', __path__: '/var/log/nginx/access.log', app: 'gateway' } })} />)
    expect(places()).toEqual([['Node IP', '1', '1'], ['Host', '2', '1'], ['File', '1', '3'], ['app', '2', '3']])
    expect(screen.getByTestId('sls-log-fields').className).toContain('row-start-3')
    unmount()
    render(<Row log={k8s({ source: null, topic: null, packId: null, tags: {} })} />)
    expect(screen.queryByTestId('sls-log-tags')).toBeNull()
    expect(screen.queryByTestId('sls-tags-more')).toBeNull()
    expect(screen.getByTestId('sls-log-fields').className).toContain('row-start-2')
  })

  it('a tag the display settings hide is in neither the table nor +N', () => {
    render(<Row log={pod()} display={{ ...DEFAULT_DISPLAY, hiddenTags: ['_namespace_', 'source', '_pod_uid_'] }} />)
    expect(names()).not.toContain('Namespace')
    expect(names()).not.toContain('Node IP')
    // The node's IP now shows once, as _node_ip_ (no longer a repeat).
    expect(names()).toContain('_node_ip_')
    expect(screen.getByTestId('sls-tags-more').parentElement!.getAttribute('data-tip')).not.toContain('_pod_uid_')
  })

  it('a value keeps its kind’s colour; 黑白 draws it plain', () => {
    const { unmount } = render(<Row log={pod()} />)
    const ink = (): string[] => within(table()).getAllByTestId('sls-tag').map((one) => one.className)
    expect(ink()[0]).toContain('--pg-ly-log-ns')
    expect(ink()[5]).toContain('--pg-ly-log-ip')
    unmount()
    render(<SlsColour.Provider value={false}><Row log={pod()} /></SlsColour.Provider>)
    expect(ink().every((one) => !one.includes('--pg-ly-log-'))).toBe(true)
  })

  it('a value shows whole up to 48 characters; past that the middle gives way and the image keeps its name and version', () => {
    const tags = chipsOf(k8s())
    expect(tags.find((one) => one.id === '__hostname__')!.shown).toBe(NODE)
    const image = tags.find((one) => one.id === '_image_name_')!.shown
    expect(image.length).toBe(48)
    expect(image.endsWith('/demo-sw:1.0.0__20261128-09-52')).toBe(true)
    expect(image).toContain('…')
    const long = chipsOf(k8s({ tags: { uid: 'x'.repeat(60) + 'ABCDEFGHIJKL' } })).find((one) => one.id === 'uid')!.shown
    expect(long.endsWith('…ABCDEFGHIJKL')).toBe(true)
  })

  it('⌘F opens +N when what it looks for is behind it, and leaves it alone otherwise', () => {
    const log = pod()
    const received = chipsOf(log).find((one) => one.id === '__receive_time__')!.shown
    const { rerender } = render(<Row log={log} terms={['nothing-like-this']} />)
    expect(screen.getByTestId('sls-tags-more').getAttribute('aria-expanded')).toBe('false')
    rerender(<Row log={log} terms={[received.split(' ').at(-1)!]} />)
    expect(screen.getByTestId('sls-tags-more').getAttribute('aria-expanded')).toBe('true')
    expect(values()).toContain(received)
  })
})

describe('a JSON msg inside the content', () => {
  it('opens as an object, not a folded text; 原文 is the content as SLS gave it', () => {
    // Made up: an ERROR line whose JSON has a msg that is pretty-printed JSON.
    const msg = JSON.stringify({ code: 'E_DEMO', order: { id: 'order-42', amount: '50' }, retries: [1, 2, 3] }, null, 2)
    const content = `ERROR ${JSON.stringify({ level: 'error', time: 1796108458987, msg })}`
    render(<Row log={k8s({ fields: { content } })} />)
    const object = screen.getByTestId('sls-object')
    expect(within(object).queryByTestId('sls-object-lines')).toBeNull()
    expect(within(object).getAllByTestId('sls-object-unpacked')).toHaveLength(1)
    expect(object.textContent).toContain('code: "E_DEMO"')
    expect(object.textContent).not.toContain('\\')
    fireEvent.click(within(screen.getByTestId('sls-object-mode')).getByRole('radio', { name: 'Original text' }))
    expect(within(screen.getByTestId('sls-log-fields')).getAllByTestId('sls-value').map((one) => one.textContent)).toContain(content)
  })
})

describe('a msg Node\'s util.inspect wrote', () => {
  // Made up, shaped like the owner's screenshot: a pino line whose msg is Node's printing of an object.
  const msg = "{\n  service: Service { port: 8080 },\n  next: [Object],\n  at: 2026-12-01T14:08:37.056Z,\n  m: Map(1) { 'a' => 1 }\n}"
  const content = JSON.stringify({ level: 50, time: 1796108462132, msg })

  it('opens as an object marked as Node\'s print format, its class prefixes drawn before their boxes', () => {
    render(<Row log={k8s({ fields: { content } })} />)
    const object = screen.getByTestId('sls-object')
    expect(within(object).getAllByTestId('sls-object-unpacked').map((one) => one.textContent)).toEqual(['Node print format, unpacked'])
    fireEvent.click(screen.getByTestId('sls-object-expand-all'))
    expect(within(object).getAllByTestId('sls-object-prefix').map((one) => one.textContent)).toEqual(['Service', 'Map(1)'])
    expect(object.textContent).toContain('port: 8080')
  })

  it('in Chinese the mark says so in Chinese', () => {
    setLanguage('zh')
    render(<Row log={k8s({ fields: { content } })} />)
    expect(screen.getByTestId('sls-object-unpacked').textContent).toBe('Node 打印格式，已解开')
  })

  it('a placeholder is muted, names its kind, and its menu only copies; a plain value keeps the query', () => {
    const picks: ValuePick[] = []
    render(<Row log={k8s({ fields: { content } })} onPick={(one) => picks.push(one as ValuePick)} />)
    const values = screen.getAllByTestId('sls-object-value')
    const shown = values.find((one) => one.textContent === '[Object]')!
    expect(shown.className).toContain('italic')
    expect(shown.title).toBe('A value Node did not print (object), copy only')
    fireEvent.click(shown)
    fireEvent.click(values.find((one) => one.textContent === '2026-12-01T14:08:37.056Z')!)
    fireEvent.click(values.find((one) => one.textContent === '50')!)
    expect(picks.map((one) => [one.value, one.copyOnly ?? false])).toEqual([['[Object]', true], ['2026-12-01T14:08:37.056Z', true], ['50', false]])
    const actions: ValueActions = { onAdd: vi.fn(), onNewTab: vi.fn(), onCopy: vi.fn(), grafana: null }
    const { unmount } = render(<ValueMenu pick={picks[0]!} actions={actions} onClose={() => undefined} />)
    const menu = screen.getByTestId('sls-value-menu')
    expect(within(menu).getByTestId('sls-menu-copy')).toBeTruthy()
    for (const id of ['sls-menu-add', 'sls-menu-exclude', 'sls-menu-new-tab']) expect(within(menu).queryByTestId(id)).toBeNull()
    unmount()
    render(<ValueMenu pick={picks[2]!} actions={actions} onClose={() => undefined} />)
    expect(within(screen.getByTestId('sls-value-menu')).getByTestId('sls-menu-add')).toBeTruthy()
  })
})

describe('the names column', () => {
  it('a field SLS gives no name keeps its row, named in words; its value menu is every field’s', () => {
    const onPick = vi.fn()
    render(<Row log={k8s()} onPick={onPick} />)
    const fields = screen.getByTestId('sls-log-fields')
    expect(fields.textContent).toContain('(no name)')
    const value = within(fields).getAllByTestId('sls-value').find((one) => one.textContent === 'payment-private-rollout')!
    fireEvent.click(value)
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ kind: 'field', key: '', value: 'payment-private-rollout' }))
  })

  it('V1: a name sits right, a faint colon after it outside the part that is cut, the whole name on hover', () => {
    const name = 'kubernetes.labels.app_kubernetes_io_name'
    render(<Row log={k8s({ fields: { [name]: 'demo', content: 'x' } })} />)
    const inner = screen.getByText(name)
    expect(inner.className).toContain('truncate')
    expect(inner.className).toContain('max-w-[24ch]')
    const outer = inner.parentElement!
    expect(outer.className).toContain("after:content-[':']")
    expect(outer.className).toContain('justify-self-end')
    expect(outer.getAttribute('title')).toBe(name)
    expect(screen.getByText('content').parentElement!.getAttribute('title')).toBeNull()
  })
})

describe('the time column', () => {
  it('is as wide as its format needs, the same on every log: the date over the clock, one text', () => {
    const widths = (['short', 'full', 'iso'] as const).map((timeFormat) => {
      const { unmount } = render(<Row log={k8s()} display={{ ...DEFAULT_DISPLAY, timeFormat }} />)
      const row = screen.getByTestId('sls-log')
      const width = row.style.getPropertyValue('--sls-time')
      expect(screen.getByTestId('sls-log-time').className).toContain('break-keep')
      unmount()
      return width
    })
    expect(widths).toEqual(['4.75em', '6em', '14em'])
  })
})

describe('names column width', () => {
  it('counts a wide character as two and a field with no name as its label', () => {
    expect(nameColumns('_time_')).toBe(6)
    expect(nameColumns('级别')).toBe(4)
    setLanguage('zh')
    expect(nameColumns('')).toBe(10)
    setLanguage('en')
    expect(nameColumns('')).toBe('(no name)'.length)
  })
})
