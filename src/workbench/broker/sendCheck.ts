// Penguin's check before a send (src-tauri/src/broker/send_check.rs), as the result box lists it: blocking findings
// first, then the warnings. A contract finding speaks with its schema keyword's words (`contract.pattern` → `pattern`).
import type { BrokerViolation, SendCheckFinding, SendCheckWire } from './brokerTypes'

const violation = (level: 'block' | 'warn') => ({ at, expected, found, rule }: SendCheckFinding): BrokerViolation => ({
  path: at.in === 'body' ? at.pointer : at.in === 'property' ? at.name : '',
  keyword: rule.replace(/^contract\./, ''),
  level,
  where: at.in,
  ...(found === undefined ? {} : { found }),
  ...(expected === undefined ? {} : { expected }),
})

export const checkViolations = (check: SendCheckWire): BrokerViolation[] =>
  [...(check.blocking ?? []).map(violation('block')), ...(check.warnings ?? []).map(violation('warn'))]
