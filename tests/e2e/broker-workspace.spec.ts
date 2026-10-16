import {expect,test} from '@playwright/test';
import {mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {start,nav,explorer,openOrder,playground,queryReady,orders} from './broker-workspace-helpers';

// Every screenshot uses real React components and a named IPC fixture.
const artifact=process.env.BROKER_ARTIFACT_ROOT??'.superpowers/sdd/2026-10-14-penguin-broker-workspace/task-7';
const visualRun=process.env.BROKER_VISUAL_RUN??`visuals-${Date.now()}`;
test('palette, focus return, legacy commands, editable/IME/dialog/global-rail isolation',async({page})=>{
 await start(page);const trigger=page.getByRole('button',{name:'Broker command palette'});await trigger.focus();await page.keyboard.press('Control+k');
 const dialog=page.getByRole('dialog',{name:'Broker command palette'}),input=dialog.getByRole('combobox');await expect(input).toBeFocused();
 await input.press('End');await expect(dialog.getByRole('option').last()).toHaveAttribute('aria-selected','true');await input.press('Home');await expect(dialog.getByRole('option').first()).toHaveAttribute('aria-selected','true');await input.press('ArrowDown');await input.press('ArrowUp');
 await input.fill('go to');
 // Exercise the real input → React → document Dialog boundary. Composition
 // must keep both query and selection; consumed events keep their owner.
 const selection=await input.getAttribute('aria-activedescendant');
 for(const key of ['Escape','Enter','ArrowDown','ArrowUp','Home','End'])for(const consumed of [false,true]){
  const prevented=await input.evaluate((el,{key,consumed})=>{const event=new KeyboardEvent('keydown',{key,isComposing:!consumed,bubbles:true,cancelable:true});if(consumed)event.preventDefault();el.dispatchEvent(event);return event.defaultPrevented;},{key,consumed});
  expect(prevented).toBe(consumed);await expect(dialog).toHaveCount(1);await expect(input).toHaveValue('go to');await expect(input).toBeFocused();await expect(input).toHaveAttribute('aria-activedescendant',selection!);await expect(nav(page,'Dashboard')).toHaveAttribute('aria-current','page');
 }
 await input.press('Escape');await expect(dialog).toHaveCount(0);await expect(trigger).toBeFocused();await trigger.press('Control+k');await expect(input).toBeFocused();
 await input.fill('explorer');await input.press('Enter');await expect(nav(page,'Explorer')).toHaveAttribute('aria-current','page');await expect(trigger).toBeFocused();
 await trigger.press('Meta+k');await input.fill('unobserved-fiction');await expect(dialog.getByRole('status')).toContainText('No matching');await input.press('Escape');await expect(trigger).toBeFocused();
 await trigger.press('Control+f');await expect(page.getByLabel('Full topic name',{exact:true})).toBeFocused();await page.keyboard.press('Control+k');await expect(dialog).toHaveCount(0);await page.getByLabel('Full topic name',{exact:true}).press('Escape');await expect(page.getByRole('dialog',{name:'Open topic by full name'})).toHaveCount(0);await trigger.focus();
 const prevented=await page.evaluate(()=>{const input=document.querySelector('input')!;const ime=new KeyboardEvent('keydown',{key:'k',ctrlKey:true,isComposing:true,bubbles:true,cancelable:true});document.body.dispatchEvent(ime);const g=new KeyboardEvent('keydown',{key:'g',metaKey:true,bubbles:true,cancelable:true});document.body.dispatchEvent(g);const outside=document.createElement('button');outside.textContent='External client control';document.body.append(outside);const client=new KeyboardEvent('keydown',{key:'k',metaKey:true,bubbles:true,cancelable:true});outside.dispatchEvent(client);outside.remove();input.blur();return [ime.defaultPrevented,g.defaultPrevented,client.defaultPrevented];});expect(prevented).toEqual([false,false,false]);
 await page.keyboard.press('?');await expect(page.getByRole('dialog',{name:'Broker keyboard shortcuts'})).toBeVisible();await page.keyboard.press('2');await expect(nav(page,'Explorer')).toHaveAttribute('aria-current','page');await page.keyboard.press('Escape');
 for(const [key,name] of [['1','Connections'],['2','Dashboard'],['3','Explorer'],['4','Playground'],['5','Diagnostics'],['g','Diagnostics'],['t','Playground'],['o','Dashboard']]){await page.evaluate(()=>{(document.activeElement as HTMLElement)?.blur();});await page.keyboard.press(key);await expect(nav(page,name)).toHaveAttribute('aria-current','page');}
});

test('observed palette scope, tree/menu/tab patterns, splitter cancellation and scroll restoration',async({page})=>{
 await start(page);await openOrder(page);await page.getByRole('treeitem',{name:'synthetic-0001',exact:true}).click();
 const tabs=page.getByRole('tablist',{name:'Open topics'});await tabs.getByRole('tab').last().press('Home');await expect(tabs.getByRole('tab').first()).toHaveAttribute('aria-selected','true');await tabs.getByRole('tab').first().press('End');await expect(tabs.getByRole('tab').last()).toBeFocused();
 const menuTrigger=page.getByRole('button',{name:`Actions for ${orders}`,exact:true});await menuTrigger.click();const menu=page.getByRole('menu');await menu.getByRole('menuitem').first().press('End');await expect(menu.getByRole('menuitem').last()).toBeFocused();await page.keyboard.press('Home');await expect(menu.getByRole('menuitem').first()).toBeFocused();await page.keyboard.press('Escape');await expect(menuTrigger).toBeFocused();
 await page.getByRole('button',{name:'Broker command palette'}).click();const filter=page.getByRole('combobox',{name:'Filter Broker commands'});await filter.fill('synthetic-0999');await expect(page.getByRole('status').filter({hasText:'No matching'})).toBeVisible();await filter.fill(orders);await expect(page.getByRole('option').filter({hasText:'Observed topic'})).toHaveCount(1);await filter.press('Enter');
 const inspector=page.getByRole('tabpanel',{name:orders,exact:true});await inspector.evaluate(el=>{el.scrollTop=240;});await expect.poll(()=>inspector.evaluate(el=>el.scrollTop)).toBeGreaterThan(0);const top=await inspector.evaluate(el=>el.scrollTop);
 await nav(page,'Dashboard').click();await nav(page,'Explorer').click();await expect.poll(()=>inspector.evaluate(el=>el.scrollTop)).toBe(top);
 const handle=page.getByRole('separator',{name:'Resize resource tree'});await handle.press('Home');expect(await handle.getAttribute('aria-valuenow')).toBe(await handle.getAttribute('aria-valuemin'));await handle.press('End');expect(await handle.getAttribute('aria-valuenow')).toBe(await handle.getAttribute('aria-valuemax'));
 await handle.dispatchEvent('pointerdown',{button:0,pointerId:42,clientX:250});await page.evaluate(()=>window.dispatchEvent(new PointerEvent('pointercancel',{pointerId:42})));expect(await page.evaluate(()=>document.body.style.cursor)).toBe('');
 await handle.dispatchEvent('pointerdown',{button:0,pointerId:43,clientX:250});await nav(page,'Dashboard').click();expect(await page.evaluate(()=>document.body.style.userSelect)).toBe('');await nav(page,'Explorer').click();
 await page.getByRole('button',{name:'Broker command palette'}).focus();await page.keyboard.press('Control+w');await expect(tabs.getByRole('tab',{name:orders,exact:true})).toHaveCount(0);
});

test('1000 persistent fixture rows, independent failure, actual pending query and cache provenance',async({page})=>{
 await start(page);expect(await page.evaluate(()=>window.__BROKER_E2E__.fixtureCounts)).toEqual({persistent:1000,nonPersistent:1});await explorer(page);await queryReady(page,1000,'');expect(await page.locator('[data-broker-topic-name]').count()).toBeLessThan(50);
 await page.getByRole('button',{name:'Collapse default',exact:true}).click();await page.getByRole('button',{name:'Expand denied',exact:true}).click();await page.locator('.broker-branch-evidence summary').click();await expect(page.locator('.broker-branch-evidence')).toContainText('Fixture-only namespace denied');await page.getByRole('button',{name:'Expand default',exact:true}).click();await queryReady(page,1000,'');
 await page.evaluate(()=>{window.__BROKER_E2E__.topicReadDelayMs=300;});await page.getByRole('searchbox',{name:'Search topics'}).fill(orders);
 const pending=await page.locator('[data-broker-query-result]').evaluate(el=>JSON.parse(el.getAttribute('data-broker-query-result')!));expect(pending.completed).toBeNull();await queryReady(page,1,orders);
 await page.evaluate(()=>{window.__BROKER_E2E__.topicReadDelayMs=0;window.__BROKER_E2E__.cachedTopics=true;});await page.getByRole('button',{name:'Refresh topics',exact:true}).click();await expect(page.locator('.broker-branch-evidence')).toContainText('stale');await page.locator('.broker-branch-evidence summary').click();await expect(page.locator('.broker-branch-evidence')).toContainText('cache');await expect(page.locator('.broker-branch-evidence')).toContainText('2026-09-18T00:00:00.000Z');
 const calls=await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>c.command==='broker_list_topics'));expect(calls.some(c=>c.args.namespace==='denied')).toBe(true);expect(calls.some(c=>JSON.stringify(c.args.query)===JSON.stringify({offset:0,limit:25,search:orders}))).toBe(true);
 await page.getByRole('combobox',{name:'Topic domain'}).selectOption('non-persistent');await page.getByRole('searchbox',{name:'Search topics'}).fill('');await expect(page.getByRole('treeitem',{name:'heartbeats',exact:true})).toBeVisible();
});

test('editor owns ModEnter Prepare only and view refresh never sends',async({page})=>{
 await start(page);await playground(page);const editor=page.getByRole('textbox',{name:'Payload',exact:true});await editor.fill('{"n":9007199254740993123}');await editor.press('Control+k');await expect(page.getByRole('dialog')).toHaveCount(0);await editor.press('Control+Enter');await expect(page.getByRole('heading',{name:'Immutable confirmation preview'})).toBeVisible();
 await page.getByRole('button',{name:'Broker command palette'}).focus();await page.keyboard.press('Control+r');const calls=await page.evaluate(()=>window.__BROKER_E2E__.calls);expect(calls.filter(c=>c.command==='broker_send_execute')).toHaveLength(0);expect(calls.filter(c=>c.command==='broker_send_prepare')).toHaveLength(1);expect((calls.find(c=>c.command==='broker_send_prepare')?.args.request as {payload:string}).payload).toBe('{"n":9007199254740993123}');
});

for(const theme of ['dark','light','penguin','duck','cat','black-cat','hamster','rabbit'])for(const [width,height] of [[900,600],[1100,740],[1280,800],[1440,900]])test(`visual ${theme} ${width}x${height}`,async({page})=>{
 test.setTimeout(90000);await page.setViewportSize({width,height});await page.emulateMedia({reducedMotion:'reduce'});const errors:string[]=[];page.on('pageerror',error=>errors.push(String(error)));
 await start(page);await page.evaluate(theme=>document.documentElement.setAttribute('data-theme',theme),theme);
 const sourcePaths=['src/components/broker/BrokerPage.tsx','src/components/broker/workspace/BrokerPlayground.tsx','src/components/broker/broker-workspace.css','src/components/broker/workspace/BrokerCommandPalette.tsx','src/components/broker/workspace/BrokerExplorer.tsx','src/hooks/useBrokerExplorer.ts','e2e/broker-panel-harness.tsx'];const sourceCheckpoint=sourcePaths.map(path=>({path,sha256:createHash('sha256').update(readFileSync(path)).digest('hex')}));
 const folder=join(artifact,visualRun,`${theme}-${width}`);mkdirSync(folder,{recursive:true});const scenes:unknown[]=[];
 const shot=async(name:string)=>{
  const geometry=await page.evaluate(()=>({width:innerWidth,height:innerHeight,pageWidth:document.documentElement.scrollWidth,theme:document.documentElement.getAttribute('data-theme'),surface:getComputedStyle(document.querySelector('.broker-workspace')!).backgroundColor,foreground:getComputedStyle(document.querySelector('.broker-workspace')!).color,destination:document.querySelector('[data-broker-destination]')?.getAttribute('data-broker-destination'),buttons:[...document.querySelectorAll<HTMLButtonElement>('.broker-local-navigation button,.broker-toolbar-actions button,.broker-playground-draft .broker-playground-actions button')].map(el=>({name:el.getAttribute('aria-label')??el.textContent,rect:el.getBoundingClientRect().toJSON()}))}));
  expect(geometry.pageWidth).toBeLessThanOrEqual(width);expect(geometry.theme).toBe(theme);for(const button of geometry.buttons){expect(button.name).toBeTruthy();expect(button.rect.right).toBeLessThanOrEqual(width);expect(button.rect.bottom).toBeLessThanOrEqual(height);}
  const file=join(folder,name+'.png');await page.screenshot({path:file});scenes.push({name,file,sha256:createHash('sha256').update(readFileSync(file)).digest('hex'),geometry});
 };
 await shot('dashboard');await openOrder(page);
 for(const section of ['Overview','Messages','Subscriptions','Consumers','Metrics','Configuration']){await page.getByRole('tab',{name:section,exact:true}).click();await shot('explorer-'+section.toLowerCase());}
 await page.getByRole('button',{name:`Actions for ${orders}`,exact:true}).click();await shot('topic-menu');await page.keyboard.press('Escape');
 await nav(page,'Playground').click();await page.getByRole('button',{name:'Choose topic',exact:true}).click();await page.getByRole('combobox',{name:'Observed topic'}).selectOption(orders);await page.getByRole('textbox',{name:'Payload',exact:true}).fill('{"orderId":9007199254740993123,"note":"exact Unicode 訂單"}');await expect(page.getByRole('button',{name:'Prepare preview',exact:true})).toBeInViewport();await shot('playground-editor');await page.getByRole('button',{name:'Prepare preview',exact:true}).click();const confirm=page.getByRole('button',{name:'Confirm and send once'});await expect(confirm).toBeInViewport();await shot('playground-preview');await page.getByRole('button',{name:'Cancel before send'}).click();
 await nav(page,'Diagnostics').click();await expect(page.getByRole('heading',{name:'Diagnostics',exact:true})).toBeVisible();await shot('diagnostics');
 await nav(page,'Connections').click();await page.getByRole('button',{name:'Add connection'}).click();await page.getByLabel('Name',{exact:true}).fill('Long connection reference · '+'very-long-name-'.repeat(7));await expect(page.getByRole('button',{name:'Save',exact:true})).toBeInViewport();await shot('connections');await page.getByRole('button',{name:'Cancel',exact:true}).click();await page.getByRole('button',{name:'Discard changes',exact:true}).click();await expect(page.locator('.broker-connection-form')).toHaveCount(0);
 await page.getByRole('button',{name:'Broker command palette'}).click();await expect(page.getByRole('combobox',{name:'Filter Broker commands'})).toBeFocused();await shot('palette');
 expect(errors).toEqual([]);writeFileSync(join(folder,'scenes.json'),JSON.stringify({fixtureOnly:true,sourceCheckpoint,theme,width,height,errors,scenes,calls:await page.evaluate(()=>window.__BROKER_E2E__.calls)},null,2));
});

for(const [width,height] of [[900,600],[1100,740],[1280,800],[1440,900]])test(`long values ${width}x${height}`,async({page})=>{
 await page.setViewportSize({width,height});await start(page);await nav(page,'Explorer').click();await page.getByRole('button',{name:'Open topic…',exact:true}).click();
 const full='persistent://public/default/synthetic-0999-'+'long-identity-'.repeat(18)+'訂單';await page.getByLabel('Full topic name',{exact:true}).fill(full);await page.getByRole('button',{name:'Open',exact:true}).click();await expect(page.getByRole('tabpanel',{name:full,exact:true})).toBeVisible();
 await page.getByRole('tab',{name:'Configuration',exact:true}).click();const geometry=await page.evaluate(()=>({width:innerWidth,pageWidth:document.documentElement.scrollWidth,inspectorWidth:document.querySelector('.broker-topic-inspector')!.clientWidth,inspectorScrollWidth:document.querySelector('.broker-topic-inspector')!.scrollWidth}));expect(geometry.pageWidth).toBeLessThanOrEqual(width);expect(geometry.inspectorScrollWidth).toBeLessThanOrEqual(geometry.inspectorWidth);
 const calls=await page.evaluate(()=>window.__BROKER_E2E__.calls);expect((calls.find(c=>c.command==='broker_get_topic_detail_observe')?.args.topic)).toBe(full.slice('persistent://public/default/'.length));
 const folder=join(artifact,'long-values');mkdirSync(folder,{recursive:true});await page.screenshot({path:join(folder,`${width}.png`)});writeFileSync(join(folder,`${width}.json`),JSON.stringify({full,geometry,calls},null,2));
 // Closing the final tab restores a connected, useful input.
 await page.getByRole('button',{name:'Broker command palette'}).focus();await page.keyboard.press('Control+w');await expect(page.getByRole('button',{name:'Open topic…',exact:true})).toBeFocused();
});

test('Prepare is visible before optional groups at native minimum equivalent 900x600',async({page})=>{
 await page.setViewportSize({width:900,height:600});await start(page);await playground(page);
 const prepare=page.getByRole('button',{name:'Prepare preview',exact:true});await expect(prepare).toBeInViewport();
 const geometry=await prepare.boundingBox();expect(geometry!.y+geometry!.height).toBeLessThanOrEqual(600);
 const folder=join(artifact,visualRun,'native-min-equivalent');mkdirSync(folder,{recursive:true});await page.screenshot({path:join(folder,'playground-editor.png')});writeFileSync(join(folder,'geometry.json'),JSON.stringify({fixtureOnly:true,nativeCertification:false,geometry,calls:await page.evaluate(()=>window.__BROKER_E2E__.calls)},null,2));
});
