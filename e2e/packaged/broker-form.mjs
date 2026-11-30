// The Broker connection form, filled the way a person fills it (shared by broker.e2e.mjs and smoke.e2e.mjs).
import { note, pick, route, sleep, textOf } from './support.mjs'

/** A listbox choice, as the harness's `choose`: open the trigger, pick the option by its exact name. */
async function choose(triggerCss, option) {
  await (await $(triggerCss)).waitForExist({ timeout: 20_000 })
  await (await $(triggerCss)).click()
  await sleep(300)
  const mark = (words) => { const el = [...document.querySelectorAll('[role="listbox"] [role="option"]')].find((o) => o.innerText.trim() === words); return el ? (el.setAttribute('data-e2e-pick', '1'), true) : false }
  // A list that re-renders between the mark and the click drops the mark; mark it again then.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await (await pick(mark, option)).click()
      break
    } catch (error) {
      const options = await browser.execute(() => [...document.querySelectorAll('[role="listbox"] [role="option"]')].map((o) => o.innerText.trim()))
      note('broker-choose-retry', { trigger: triggerCss, option, attempt, options, error: String(error).slice(0, 200) })
      if (attempt === 3) throw error
      await sleep(500)
    }
  }
  await sleep(300)
}

/**
 * A token pasted, as a person enters a JWT: one input event with the whole value. The WebDriver plugin types a key
 * per round trip, and a signed JWT typed that way took about 4 of mocha's 5 minutes per field.
 */
async function paste(css, value) {
  await (await $(css)).waitForExist({ timeout: 20_000 })
  const ok = await browser.execute((selector, text) => {
    const input = document.querySelector(selector)
    if (!input) return false
    input.focus()
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, text)
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: text }))
    return input.value === text
  }, css, value)
  if (!ok) throw new Error(`could not paste into ${css}`)
}

export const hash = () => browser.execute(() => location.hash)

/** The connection form, filled the way a person fills it; returns where the page went and what it said. */
export async function addConnection({ name, service, admin, token, readToken }) {
  const step = async (what) => note('broker-add-step', { name, what, hidden: await browser.execute(() => document.hidden) })
  await step('start')
  await route('#broker')
  await sleep(1000)
  await route('#broker/connections/new')
  await step('form route held')
  await (await $('[data-testid="broker-connection-name"]')).waitForExist({ timeout: 20_000 }).catch(async (error) => {
    // What the page showed instead, so a failure here names its cause.
    note('broker-connection-form-missing', await browser.execute(() => ({ hash: location.hash, hidden: document.hidden, text: document.body.innerText.slice(0, 600) })))
    throw error
  })
  await (await $('[data-testid="broker-connection-name"]')).setValue(name)
  await step('name set')
  await choose('[data-testid="broker-connection-place-site"] button', 'This machine')
  await choose('[data-testid="broker-connection-place-environment"] button', 'QAT')
  await step('site and environment chosen')
  await (await $('[data-testid="broker-connection-service"]')).setValue(service)
  const adminField = await $('[data-testid="broker-connection-admin"]')
  const suggested = await adminField.getValue()
  if (suggested !== admin) {
    await adminField.click()
    await browser.keys(['Meta', 'a'])
    await browser.keys('Backspace')
    await adminField.setValue(admin)
  }
  if (token) await paste('[data-testid="broker-connection-token"]', token)
  if (readToken) await paste('[data-testid="broker-connection-read-token"]', readToken)
  await step('fields filled')
  await (await $('[data-testid="broker-add-save"]')).click()
  await step('save clicked')
  let problem = null
  for (let i = 0; i < 40; i += 1) {
    await sleep(1000)
    problem = await textOf('[data-testid="broker-add-problem"]')
    if (problem || !(await hash()).endsWith('/connections/new')) break
  }
  return { suggestedAdmin: suggested, after: await hash(), problem: problem?.trim() ?? null }
}
