import { expect, test } from "@playwright/test";
import {start,nav,openOrder,playground,orders} from './broker-workspace-helpers';
test.describe("Broker panel browser flow",()=>{
 test.beforeEach(async({page})=>start(page));
 test("keeps secure defaults and sends token only in the secret IPC field",async({page})=>{
  await nav(page,'Connections').click();await page.getByRole('button',{name:'Add connection'}).click();
  const form=page.locator('.broker-connection-form');await expect(form.getByRole('switch',{name:'Read-only',exact:true})).toBeChecked();
  await form.getByLabel('Name',{exact:true}).fill('Secure browser fixture');await form.getByLabel('Admin URL',{exact:true}).fill('http://127.0.0.1:8081');await form.getByLabel('Broker URL',{exact:true}).fill('pulsar+ssl://localhost:6651');
  await form.getByLabel('Auth type',{exact:true}).selectOption('jwt');await form.getByLabel('Token',{exact:true}).fill('browser-secret');await form.getByRole('button',{name:'Save',exact:true}).click();
  await expect(form).toHaveCount(0);await expect(page.getByRole('option',{name:/Secure browser fixture/}).first()).toBeAttached();
  const ipc=await page.evaluate(()=>window.__BROKER_E2E__.lastUpsert);expect(ipc?.secret).toBe('browser-secret');expect(JSON.stringify(ipc?.draft)).not.toContain('browser-secret');
 });
 test("Diagnostics renders actual measured capability evidence",async({page})=>{
  await nav(page,'Diagnostics').click();await page.getByRole('button',{name:'Run checks'}).click();
  await page.getByText('Advanced environment identity',{exact:true}).click();await expect(page.getByRole('region',{name:'Environment identity'})).toContainText('QAT fixture');const matrix=page.getByRole('table',{name:'Capability matrix'});await expect(matrix).toContainText('Measured · stale');await page.getByRole('button',{name:'Details for Binary protocol reachable',exact:true}).click();await expect(matrix).toContainText('binaryProtocolReachable');
 });
 test("Explorer keyboard journey preserves section-specific observation requests",async({page})=>{
  await openOrder(page);await expect(page.getByText('No anomalies detected in the checks that ran.')).toBeVisible();
  const before=await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>c.command==='broker_get_topic_detail_observe'));
  expect((before.at(-1)?.args.request as {partitionMetadata:boolean}).partitionMetadata).toBe(false);
  await page.getByText('Partition detail',{exact:true}).click();await expect(page.getByRole('heading',{name:'Partitions',exact:true})).toBeVisible();await expect(page.getByText('0 / 2 covered')).toBeVisible();
  await page.getByRole('tab',{name:'Configuration',exact:true}).click();await expect(page.getByRole('heading',{name:'Schema',exact:true})).toBeVisible();await expect(page.getByRole('heading',{name:'Namespace Policies',exact:true})).toBeVisible();
  const calls=await page.evaluate(()=>window.__BROKER_E2E__.calls);expect(calls.some(c=>c.command==='broker_get_topic_detail')).toBe(false);expect(calls.some(c=>/consumer|reader|ack|produce|write|delete|update|create/i.test(c.command))).toBe(false);
  expect(calls.some(c=>c.command==='broker_get_topic_detail_observe'&&(c.args.request as {partitionMetadata:boolean}).partitionMetadata)).toBe(true);
  await page.getByRole('button',{name:`Close ${orders}`,exact:true}).click();await expect(page.getByRole('tabpanel',{name:orders,exact:true})).toHaveCount(0);
 });
 test("one explicit confirmation follows Prepare and uses structured exact IPC",async({page})=>{
  await playground(page);const editor=page.getByRole('textbox',{name:'Payload',exact:true});await editor.fill('browser payload');await page.getByRole('button',{name:'Prepare preview',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Immutable confirmation preview'})).toBeVisible();await expect(editor).toHaveAttribute('contenteditable','false');await page.getByRole('button',{name:'Confirm and send once'}).click();await expect(page.getByText('Result: accepted')).toBeVisible();
  const calls=await page.evaluate(()=>window.__BROKER_E2E__.calls);expect(calls.filter(c=>c.command==='broker_send_prepare')).toHaveLength(1);expect(calls.filter(c=>c.command==='broker_send_execute')).toHaveLength(1);expect(calls.some(c=>/produce_one|broker_produce/.test(c.command))).toBe(false);
 });
 test("unknown outcome stays terminal without implicit resend",async({page})=>{
  await playground(page);await page.evaluate(()=>{window.__BROKER_E2E__.sendExecuteStatus='unknownOutcome';});await page.getByRole('textbox',{name:'Payload',exact:true}).fill('unknown browser payload');await page.getByRole('button',{name:'Prepare preview',exact:true}).click();await page.getByRole('button',{name:'Confirm and send once'}).click();
  await expect(page.getByText('Result: unknownOutcome')).toBeVisible();await expect(page.getByText(/No automatic retry/)).toBeVisible();await expect(page.getByRole('button',{name:'Confirm and send once'})).toHaveCount(0);expect(await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>c.command==='broker_send_execute').length)).toBe(1);
 });
});
