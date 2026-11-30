import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { AgentCliSheet } from './AgentCliSheet'
import { setAgentTasksShownForTests } from './shown'
import { TriageButton } from './Triage'

describe('Agent 任务 hidden (owner 11-29)', () => {
  it('shows no AI 排查 button and no settings card', () => {
    setAgentTasksShownForTests(false)
    const { container } = render(<><TriageButton kind="pod" running={false} onClick={() => {}} /><AgentCliSheet /></>)
    expect(container).toBeEmptyDOMElement()
  })
})
