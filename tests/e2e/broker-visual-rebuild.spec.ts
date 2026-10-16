import {expect,test} from "@playwright/test";
import {mkdirSync,writeFileSync,readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {join} from "node:path";
import {start,explorer,queryReady,orders,openOrder,nav,playground} from "./broker-workspace-helpers";

test("Task 2 dirty navigation covers palette, active target, Home and module exit", async ({page}) => {
 await start(page); await nav(page,"Connections").click();
 await page.getByRole("button",{name:"Add connection",exact:true}).click();
 await page.getByLabel("Name",{exact:true}).fill("Secondary isolated fixture");
 await page.getByLabel("Admin URL",{exact:true}).fill("http://127.0.0.1:18080");
 await page.getByLabel("Broker URL",{exact:true}).fill("pulsar://127.0.0.1:16650");
 await page.getByRole("button",{name:"Save",exact:true}).click();
 const active=page.getByRole("combobox",{name:"Active Broker connection"});
 await expect(active).toHaveValue("e2e-connection");
 await page.locator(".broker-connection-sidebar").getByRole("option",{name:/Secondary isolated fixture/}).click();
 await expect(page.getByRole("heading",{name:"Secondary isolated fixture",exact:true})).toBeVisible();
 await expect(active).toHaveValue("e2e-connection"); // Selection is not activation or a probe.
 const probes=await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>c.command==="broker_test_connection").length);
 await page.getByRole("button",{name:"Edit",exact:true}).click();
 await page.getByLabel("Name",{exact:true}).fill("Synthetic pending edit");
 const keep=async()=>{await expect(page.getByRole("dialog",{name:"Discard connection changes?"})).toBeVisible();await page.getByRole("button",{name:"Keep editing",exact:true}).click();await expect(page.getByLabel("Name",{exact:true})).toHaveValue("Synthetic pending edit");await expect(page.getByLabel("Name",{exact:true})).toBeFocused();};
 await page.getByRole("button",{name:"Broker command palette",exact:true}).click();
 await page.getByRole("combobox",{name:"Filter Broker commands"}).fill("go to explorer");await page.keyboard.press("Enter");
 await expect(page.getByRole("dialog",{name:"Discard connection changes?"})).toBeVisible();
 if(process.env.BROKER_SOURCE_CHECKPOINT){const folder=join(process.env.BROKER_VISUAL_REBUILD_ARTIFACT!,"dirty-owner");mkdirSync(folder,{recursive:true});const image=join(folder,"committed-draft-navigation.png");await page.screenshot({path:image});const checkpoint=process.env.BROKER_SOURCE_CHECKPOINT,bytes=readFileSync(checkpoint);writeFileSync(join(folder,"scene.json"),JSON.stringify({fixtureOnly:true,nativeCertification:false,sourceCheckpoint:{path:checkpoint,bytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")},image:{path:image,bytes:readFileSync(image).length,sha256:createHash("sha256").update(readFileSync(image)).digest("hex")},calls:await page.evaluate(()=>window.__BROKER_E2E__.calls)},null,2));}
 await keep();
 const secondaryId=await active.locator("option").filter({hasText:"Secondary isolated fixture"}).getAttribute("value");expect(secondaryId).toBeTruthy();
 await active.selectOption(secondaryId!);await keep();await expect(active).toHaveValue("e2e-connection");
 expect(await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>c.command==="broker_test_connection").length)).toBe(probes);
 await page.getByRole("button",{name:"Home",exact:true}).click();await keep();expect(await page.locator("body").getAttribute("data-closed")).toBeNull();
 await page.evaluate(()=>window.__BROKER_E2E__.requestModuleExit?.());await keep();expect(await page.evaluate(()=>window.__BROKER_E2E__.moduleExitCount??0)).toBe(0);
 await page.evaluate(()=>window.__BROKER_E2E__.requestModuleExit?.());
 await page.getByRole("button",{name:"Discard changes",exact:true}).click();await expect(page.getByRole("status")).toContainText("Isolated fixture module exited.");
 expect(await page.evaluate(()=>window.__BROKER_E2E__.moduleExitCount)).toBe(1);
 expect(await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>c.command==="broker_upsert_connection").length)).toBe(1);
});

test("Task 2 split collapse and navigation retain exact draft and original frozen confirmation", async ({page}) => {
 await page.setViewportSize({width:1440,height:900});await start(page);await playground(page);
 const payload='{"orderId":9007199254740993123,"note":"exact Unicode 訂單"}';
 const editor=page.getByRole("textbox",{name:"Payload",exact:true});await editor.fill(payload);
 const host=await page.locator(".cm-editor").elementHandle();
 const splitter=page.getByRole("separator",{name:"Resize message editor and results"});
 await splitter.press("ArrowRight");await page.getByRole("button",{name:"Collapse results",exact:true}).click();
 await expect(editor).toHaveText(payload);expect(await host!.evaluate(el=>el===document.querySelector(".cm-editor"))).toBe(true);
 await page.getByRole("button",{name:"Show results",exact:true}).click();
 await page.getByRole("button",{name:"Validate",exact:true}).click();expect(await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>c.command==="broker_send_prepare"||c.command==="broker_send_execute").length)).toBe(0);
 await editor.focus();await page.keyboard.press("Meta+Enter");
 await expect(page.getByRole("button",{name:"Confirm and send once",exact:true})).toBeEnabled();
 const prepared=await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>c.command==="broker_send_prepare"));expect(prepared).toHaveLength(1);expect((prepared[0].args.request as {payload:string}).payload).toBe(payload);
 await nav(page,"Dashboard").click();await nav(page,"Playground").click();await expect(page.getByRole("region",{name:"Immutable send preview"})).toContainText(orders);
 await page.getByRole("combobox",{name:"Active Broker connection"}).selectOption("");
 await expect(nav(page,"Connections")).toHaveAttribute("aria-current","page");await nav(page,"Playground").click();
 await expect(page.getByRole("button",{name:"Confirm and send once",exact:true})).toBeDisabled();
 await page.getByRole("combobox",{name:"Active Broker connection"}).selectOption("e2e-connection");
 await expect(page.getByRole("button",{name:"Confirm and send once",exact:true})).toBeEnabled();
 await page.getByRole("button",{name:"Confirm and send once",exact:true}).click();await expect(page.getByText("Result: accepted",{exact:true})).toBeVisible();
 expect(await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>c.command==="broker_send_execute").length)).toBe(1);
 await nav(page,"Dashboard").click();await nav(page,"Playground").click();await expect(page.getByText("Result: accepted",{exact:true})).toBeVisible();
 expect(await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>c.command==="broker_send_execute").length)).toBe(1);
});

test("Task 2 Topic chooser is controlled and does not read while hidden", async ({page}) => {
 await start(page); await openOrder(page);
 const before = await page.evaluate(() => window.__BROKER_E2E__.calls.filter(c => c.command === "broker_list_topics").length);
 await page.getByRole("button", {name:"Open in Playground",exact:true}).click();
 await expect(page.getByRole("heading", {name:"Message Playground",exact:true})).toBeVisible();
 await expect(page.getByRole("button", {name:"Choose topic",exact:true})).toBeVisible();
 await expect(page.locator(".broker-target-context")).toContainText(orders);
 expect(await page.evaluate(() => window.__BROKER_E2E__.calls.filter(c => c.command === "broker_list_topics").length)).toBe(before);
 await page.getByRole("button", {name:"Choose topic",exact:true}).click();
 await expect(page.getByRole("dialog", {name:"Choose an observed topic"})).toBeVisible();
 await expect(page.getByRole("combobox", {name:"Observed topic"})).toContainText(orders);
 await page.getByRole("button", {name:"Close topic chooser",exact:true}).click();
 await expect(page.getByRole("dialog", {name:"Choose an observed topic"})).toHaveCount(0);
 await expect(page.locator(".broker-target-context")).toContainText(orders);
});

test("Task 2 dirty destination navigation requires keep or explicit discard", async ({page}) => {
 await start(page); await nav(page,"Connections").click();
 await page.getByRole("button", {name:"Edit",exact:true}).click();
 await page.getByRole("textbox", {name:"Name",exact:true}).fill("Synthetic unsaved fixture");
 await nav(page,"Explorer").click();
 await expect(page.getByRole("dialog", {name:"Discard connection changes?"})).toBeVisible();
 await page.getByRole("button", {name:"Keep editing",exact:true}).click();
 await expect(page.getByRole("textbox", {name:"Name",exact:true})).toHaveValue("Synthetic unsaved fixture");
 await expect(page.getByRole("textbox", {name:"Name",exact:true})).toBeFocused();
 await nav(page,"Explorer").click(); await page.getByRole("button", {name:"Discard changes",exact:true}).click();
 await expect(nav(page,"Explorer")).toHaveAttribute("aria-current","page");
 expect(await page.evaluate(() => window.__BROKER_E2E__.calls.filter(c => c.command === "broker_upsert_connection"))).toHaveLength(0);
});

test("one integrated sidebar owns resources and namespace selection opens the main context",async({page})=>{
 await start(page);await explorer(page);await queryReady(page,1000,"");
 await expect(page.locator(".broker-sidebar-context").getByRole("tree",{name:"Broker resources"})).toHaveCount(1);
 await expect(page.locator(".broker-workspace-content").getByRole("tree",{name:"Broker resources"})).toHaveCount(0);
 await page.getByRole("treeitem",{name:"default",exact:true}).click();
 await expect(page.getByRole("heading",{name:"public/default",exact:true})).toBeVisible();
 const calls=await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>c.command==="broker_list_topics"&&c.args.namespace==="default"));
 expect(calls).toHaveLength(1); // Dashboard uses broker_get_overview; Explorer owns this one list.
});

test("denied resource has compact details and usable sibling without raw warning tree rows",async({page})=>{
 await start(page);await explorer(page);
 await page.getByRole("button",{name:"Collapse default",exact:true}).click();
 await page.getByRole("button",{name:"Expand denied",exact:true}).click();
 const details=page.getByRole("button",{name:"Details for denied",exact:true});
 await expect(details).toBeVisible();await details.focus();await page.keyboard.press("Enter");
 await expect(page.getByRole("dialog",{name:"denied resource details"})).toContainText("Fixture-only namespace denied");
 await expect(page.getByRole("treeitem").filter({hasText:"Fixture-only namespace denied"})).toHaveCount(0);
 await page.keyboard.press("Escape");await expect(details).toBeFocused();
 await page.getByRole("button",{name:"Expand default",exact:true}).click();await queryReady(page,1000,"");
 await expect(page.getByRole("treeitem",{name:"orders",exact:true})).toBeVisible();
});


test("old empty snapshots and native clock skew remain explicit",async({page})=>{
 await start(page);await page.evaluate(()=>{window.__BROKER_E2E__.emptyTopics=true;window.__BROKER_E2E__.topicObservationAt="2020-01-01T00:00:00Z";});
 await page.getByRole("navigation",{name:"Broker destinations"}).getByRole("button",{name:"Explorer",exact:true}).click();
 await page.getByRole("button",{name:"Expand public",exact:true}).click();await page.getByRole("button",{name:"Expand default",exact:true}).click();
 await expect(page.getByRole("heading",{name:"No topics in the saved observation",exact:true})).toBeVisible();
 await expect(page.locator(".broker-namespace-observation")).toContainText("Needs refresh");
 await page.evaluate(()=>{window.__BROKER_E2E__.topicObservationAt=new Date().toISOString();window.__BROKER_E2E__.topicCacheSkew=true;});
 await page.getByRole("button",{name:"Refresh topics",exact:true}).click();
 await expect(page.locator(".broker-namespace-observation")).toContainText("Clock skew");
});


const artifacts=process.env.BROKER_VISUAL_REBUILD_ARTIFACT??".superpowers/sdd/2026-10-14-penguin-broker-visual-rebuild/browser-task1";
const task2Checkpoint=()=>{const file=process.env.BROKER_SOURCE_CHECKPOINT;if(!file)throw new Error("Task 2 visuals require an explicit current source checkpoint");const bytes=readFileSync(file);return {path:file,bytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex"),source:JSON.parse(bytes.toString())};};
for(const theme of ["light","dark"])for(const [width,height] of [[1440,900],[1280,800],[1100,740],[900,600]])test(`Task 2 visual states ${theme} ${width}x${height}`,async({page})=>{
 test.setTimeout(90000);const sourceCheckpoint=task2Checkpoint();await page.setViewportSize({width,height});await start(page);await page.emulateMedia({reducedMotion:"reduce"});
 const errors:string[]=[];page.on("pageerror",e=>errors.push(e.message));await page.evaluate(theme=>document.documentElement.setAttribute("data-theme",theme),theme);
 const folder=join(artifacts,`task2-${theme}-${width}`);mkdirSync(folder,{recursive:true});const scenes:unknown[]=[];
 const shot=async(name:string,selector:string,primaryName?:string)=>{
  const geometry=await page.evaluate(selector=>{
   const main=document.querySelector(".broker-workspace-content")!,pane=document.querySelector(selector)!;
   return {width:innerWidth,height:innerHeight,pageWidth:document.documentElement.scrollWidth,pageHeight:document.documentElement.scrollHeight,main:main.getBoundingClientRect().toJSON(),mainClientHeight:main.clientHeight,mainScrollHeight:main.scrollHeight,pane:pane.getBoundingClientRect().toJSON(),paneClientWidth:pane.clientWidth,paneScrollWidth:pane.scrollWidth,editor:document.querySelector(".cm-editor")?.getBoundingClientRect().toJSON(),name:document.querySelector("#conn-name")?.getBoundingClientRect().toJSON(),admin:document.querySelector("#conn-admin-url")?.getBoundingClientRect().toJSON()};
  },selector);
  expect(geometry.pageWidth).toBeLessThanOrEqual(width);expect(geometry.pageHeight).toBeLessThanOrEqual(height);expect(geometry.mainScrollHeight).toBeLessThanOrEqual(geometry.mainClientHeight+1);expect(geometry.paneScrollWidth).toBeLessThanOrEqual(geometry.paneClientWidth+1);
  if(primaryName){const button=page.getByRole("button",{name:primaryName,exact:true});await expect(button).toBeInViewport();const box=await button.boundingBox();expect(box!.x+box!.width).toBeLessThanOrEqual(width);expect(box!.y+box!.height).toBeLessThanOrEqual(height);}
  const file=join(folder,`${name}.png`);await page.screenshot({path:file});scenes.push({name,file,bytes:readFileSync(file).length,sha256:createHash("sha256").update(readFileSync(file)).digest("hex"),geometry});
 };
 await playground(page);const payload='{"orderId":9007199254740993123,"note":"exact Unicode 訂單"}';await page.getByRole("textbox",{name:"Payload",exact:true}).fill(payload);await shot("playground-editor",".broker-playground-draft","Prepare preview");
 await page.getByRole("button",{name:"Choose topic",exact:true}).click();await expect(page.getByRole("dialog",{name:"Choose an observed topic"})).toBeVisible();await shot("playground-chooser",".broker-topic-chooser","Close topic chooser");await page.keyboard.press("Escape");
 await page.locator(".broker-message-options summary").click();await shot("playground-options",".broker-playground-draft","Prepare preview");await page.locator(".broker-message-options summary").click();
 await page.getByRole("button",{name:"Prepare preview",exact:true}).click();await expect(page.getByRole("button",{name:"Confirm and send once",exact:true})).toBeEnabled();await shot("playground-prepared",".broker-playground-results","Confirm and send once");
 await page.evaluate(()=>{window.__BROKER_E2E__.sendExecuteStatus="unknownOutcome";});await page.getByRole("button",{name:"Confirm and send once",exact:true}).click();await expect(page.getByText("Result: unknownOutcome",{exact:true})).toBeVisible();await shot("playground-unknown-outcome",".broker-playground-results");
 const executeCount=await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>c.command==="broker_send_execute").length);expect(executeCount).toBe(1);
 await page.evaluate(async()=>{const request=window.__BROKER_E2E__.calls.find(c=>c.command==="broker_send_prepare")!.args.request as {payload:string,payloadEncoding:"utf8",connectionId:string,topic:{tenant:string,namespace:string,topic:string,persistent:boolean}};const hash=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(request.payload));const connection=window.__BROKER_E2E__.connections[0];window.__BROKER_E2E__.sendHistory=[{requestId:"isolated-previous-audit",status:"accepted",connectionId:connection.id,configVersion:connection.configVersion,environmentFingerprint:connection.environmentFingerprint,topic:request.topic,payloadEncoding:request.payloadEncoding,payloadLength:new TextEncoder().encode(request.payload).length,payloadSha256:Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,"0")).join(""),keyPresent:false,keyLength:0,propertyCount:0,eventTimeMs:null,producerName:"isolated-audit-producer",allowRule:"namespace:public/default",createdAt:Date.now()-60000,startedAt:Date.now()-60000,endedAt:Date.now()-59900,messageId:"isolated-audit-message-id",partition:0,closeConfirmed:true,error:null}];});
 await page.getByRole("button",{name:"Refresh history",exact:true}).click();await page.getByRole("tab",{name:"Local history",exact:true}).click();await page.getByRole("button",{name:"View history entry",exact:true}).click();await expect(page.getByRole("region",{name:"Read-only send history view"})).toBeVisible();await shot("playground-history",".broker-playground-results");expect(await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>c.command==="broker_send_execute").length)).toBe(executeCount);
 await nav(page,"Connections").click();await shot("connections-selected",".broker-connection-detail","Edit");await page.getByRole("button",{name:"Edit",exact:true}).click();
 await page.getByLabel("Name",{exact:true}).fill("Synthetic unsaved visual fixture");await shot("connections-editor",".broker-connection-detail","Save");expect((await page.getByLabel("Name",{exact:true}).boundingBox())!.width).toBeLessThanOrEqual(320);
 await page.getByLabel("Admin URL",{exact:true}).fill("https://synthetic-fixture.example.invalid/"+"long-opaque-scope-".repeat(16));await page.evaluate(()=>{window.__BROKER_E2E__.connectionSaveError="Isolated fixture save denied; the synthetic draft remains editable.";});
 await page.getByRole("button",{name:"Save",exact:true}).click();await expect(page.getByRole("alert").filter({hasText:"Isolated fixture save denied"})).toBeVisible();await shot("connections-save-error",".broker-connection-detail","Save");
 await nav(page,"Playground").click();await expect(page.getByRole("dialog",{name:"Discard connection changes?"})).toBeVisible();await shot("connections-dirty-dialog",".broker-dirty-dialog","Keep editing");await page.getByRole("button",{name:"Keep editing",exact:true}).click();await expect(page.getByRole("button",{name:"Save",exact:true})).toBeFocused();
 await page.evaluate(()=>{window.__BROKER_E2E__.connectionSaveError=undefined;});await page.getByRole("switch",{name:"Read-only",exact:true}).click();await page.getByRole("button",{name:"Save",exact:true}).click();await nav(page,"Playground").click();
 if(width<=1050)await page.getByRole("button",{name:"Editor",exact:true}).click();await expect(page.getByRole("button",{name:"Prepare preview",exact:true})).toBeDisabled();await expect(page.locator(".broker-send-lock")).toContainText("read-only");await shot("playground-read-only",".broker-playground-draft","Prepare preview");await page.getByRole("button",{name:"Send requirements",exact:true}).click();await shot("playground-send-requirements",".broker-topic-chooser","Connection settings");await page.getByRole("button",{name:"Connection settings",exact:true}).click();await expect(nav(page,"Connections")).toHaveAttribute("aria-current","page");
 expect(errors).toEqual([]);writeFileSync(join(folder,"scenes.json"),JSON.stringify({fixtureOnly:true,nativeCertification:false,sourceCheckpoint,theme,width,height,errors,scenes,calls:await page.evaluate(()=>window.__BROKER_E2E__.calls)},null,2));
});
for(const theme of ["light","dark"])for(const [width,height] of [[1440,900],[1280,800],[1100,740],[900,600]])test(`Explorer reference ${theme} ${width}x${height}`,async({page})=>{
 test.setTimeout(90000);await page.setViewportSize({width,height});await start(page);await page.emulateMedia({reducedMotion:"reduce"});
 await page.evaluate(theme=>{document.documentElement.setAttribute("data-theme",theme);window.__BROKER_E2E__.topicObservationAt=new Date().toISOString();},theme);
 await explorer(page);await queryReady(page,1000,"");
 const folder=join(artifacts,`${theme}-${width}`);mkdirSync(folder,{recursive:true});const scenes:unknown[]=[];
 const shot=async(name:string)=>{
  const geometry=await page.evaluate(()=>{
   const rect=(selector:string)=>document.querySelector(selector)!.getBoundingClientRect().toJSON();
   return {width:innerWidth,height:innerHeight,pageWidth:document.documentElement.scrollWidth,sidebar:rect(".broker-sidebar"),main:rect(".broker-workspace-content"),tree:rect(".broker-resource-tree"),control:rect("#broker-open-topic-trigger"),titleSize:document.querySelector("h1")?getComputedStyle(document.querySelector("h1")!).fontSize:null,bodySize:getComputedStyle(document.querySelector(".broker-workspace")!).fontSize,controlSize:getComputedStyle(document.querySelector("#broker-open-topic-trigger")!).fontSize,surface:getComputedStyle(document.querySelector(".broker-workspace")!).backgroundColor};
  });
  expect(geometry.pageWidth).toBeLessThanOrEqual(width);expect(geometry.main.width).toBeGreaterThan(500);expect(geometry.tree.height).toBeGreaterThanOrEqual(128);expect(geometry.control.height).toBe(32);expect(geometry.control.right).toBeLessThanOrEqual(width);expect(geometry.bodySize).toBe("13px");expect(geometry.controlSize).toBe("13px");if(geometry.titleSize)expect(geometry.titleSize).toBe("20px");
  await page.screenshot({path:join(folder,`${name}.png`)});scenes.push({name,geometry});
 };
 await shot("namespace-populated");
 const host=await page.locator(".broker-sidebar-context").elementHandle();const reads=await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>c.command==="broker_list_topics").length);
 const resize=page.getByRole("separator",{name:"Resize resource tree"});await resize.press("ArrowRight");await resize.press("ArrowLeft");
 expect(await host!.evaluate(el=>el===document.querySelector(".broker-sidebar-context"))).toBe(true);expect(await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>c.command==="broker_list_topics").length)).toBe(reads);
 await page.getByRole("treeitem",{name:"orders",exact:true}).click();await expect(page.getByRole("tabpanel",{name:orders,exact:true})).toBeVisible();await shot("topic-overview");
 await page.getByRole("button",{name:`Actions for ${orders}`,exact:true}).click();const menu=await page.getByRole("menu").boundingBox();expect(menu!.x).toBeGreaterThanOrEqual(0);expect(menu!.x+menu!.width).toBeLessThanOrEqual(width);expect(menu!.y+menu!.height).toBeLessThanOrEqual(height);await shot("topic-menu");await page.keyboard.press("Escape");
 await page.getByRole("treeitem",{name:"default",exact:true}).click();
 await page.evaluate(()=>{window.__BROKER_E2E__.emptyTopics=true;});await page.getByRole("button",{name:"Refresh topics",exact:true}).click();await expect(page.getByRole("heading",{name:"No topics observed",exact:true})).toBeVisible();await shot("namespace-empty-measured");
 await page.evaluate(()=>{window.__BROKER_E2E__.cachedTopics=true;window.__BROKER_E2E__.topicObservationAt="2020-01-01T00:00:00Z";});await page.getByRole("button",{name:"Refresh topics",exact:true}).click();await expect(page.getByRole("heading",{name:"No topics in the saved observation",exact:true})).toBeVisible();await shot("namespace-empty-cached");
 await page.getByRole("button",{name:"Collapse default",exact:true}).click();await page.getByRole("button",{name:"Expand denied",exact:true}).click();await page.getByRole("treeitem",{name:"denied",exact:true}).click();await expect(page.getByRole("heading",{name:"Access to this namespace is denied",exact:true})).toBeVisible();await shot("namespace-denied");
 await page.getByRole("button",{name:"Details for denied",exact:true}).click();await expect(page.getByRole("dialog",{name:"denied resource details"})).toBeVisible();await shot("resource-details");
 writeFileSync(join(folder,"scenes.json"),JSON.stringify({fixtureOnly:true,nativeCertification:false,theme,width,height,scenes,calls:await page.evaluate(()=>window.__BROKER_E2E__.calls)},null,2));
});

for(const theme of ["penguin","duck","cat","black-cat","hamster","rabbit"])test(`inherited palette ${theme}`,async({page})=>{
 await page.setViewportSize({width:1280,height:800});await start(page);await page.evaluate(theme=>document.documentElement.setAttribute("data-theme",theme),theme);await explorer(page);
 const file=join(artifacts,`palette-${theme}.png`);mkdirSync(artifacts,{recursive:true});await page.screenshot({path:file});
 expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);await expect(page.getByRole("heading",{name:"public/default",exact:true})).toBeVisible();
});


test("Inspector typography uses the same readable body scale and shrinking tree retains a full ancestor row",async({page})=>{
 await page.setViewportSize({width:900,height:600});await start(page);await page.evaluate(()=>{window.__BROKER_E2E__.topicObservationAt=new Date().toISOString();});await explorer(page);
 await page.getByRole("treeitem",{name:"orders",exact:true}).click();
 const inspector=page.getByRole("tabpanel",{name:orders,exact:true});await expect(inspector.getByRole("heading",{name:"Stats",exact:true})).toBeVisible();
 const type=await inspector.evaluate(el=>({value:getComputedStyle(el.querySelector("dd")!).fontSize,label:getComputedStyle(el.querySelector("dt")!).fontSize,notice:getComputedStyle(el.querySelector('[role="note"]')!).fontSize}));
 expect(type.value).toBe("13px");expect(type.label).toBe("12px");expect(type.notice).toBe("13px");
 await page.getByRole("treeitem",{name:"default",exact:true}).click();await page.getByRole("tree",{name:"Broker resources"}).evaluate(el=>{el.scrollTop=96;});
 await page.evaluate(()=>{window.__BROKER_E2E__.emptyTopics=true;});
 await page.getByRole("button",{name:"Refresh topics",exact:true}).click();await expect(page.getByRole("heading",{name:"No topics observed",exact:true})).toBeVisible();
 const tree=await page.getByRole("tree",{name:"Broker resources"}).boundingBox(),row=await page.getByRole("treeitem",{name:"public",exact:true}).boundingBox();
 expect(row!.y).toBeGreaterThanOrEqual(tree!.y);expect(row!.y+row!.height).toBeLessThanOrEqual(tree!.y+tree!.height);
});


test("same-topic subscription and palette entries restore the retained Inspector",async({page})=>{
 await start(page);await page.evaluate(()=>{window.__BROKER_E2E__.topicSubscriptions=[{name:"test-sub",msgBacklog:0,unackedMessages:0,msgRateOut:0,subType:{state:"unknown"},consumers:[]}];});await explorer(page);await page.getByRole("treeitem",{name:"orders",exact:true}).click();
 const inspector=page.getByRole("tabpanel",{name:orders,exact:true});await expect(inspector).toBeVisible();
 await page.getByRole("treeitem",{name:"default",exact:true}).click();
 await expect(inspector).toHaveCount(0);
 await page.getByRole("button",{name:"Expand orders",exact:true}).click();
 await page.getByRole("treeitem",{name:"test-sub",exact:true}).click();
 await expect(inspector).toBeVisible();await expect(inspector.getByRole("tab",{name:"Subscriptions",exact:true})).toHaveAttribute("aria-selected","true");
 await page.getByRole("treeitem",{name:"default",exact:true}).click();
 await page.keyboard.press("Meta+k");await page.getByRole("combobox",{name:"Filter Broker commands"}).fill(orders);
 await page.getByRole("option").filter({hasText:orders}).click();
 await expect(inspector).toBeVisible();await expect(inspector.getByRole("tab",{name:"Subscriptions",exact:true})).toHaveAttribute("aria-selected","true");
});

test("compact populated tree shows both ancestors and the selected topic in full",async({page})=>{
 await page.setViewportSize({width:900,height:600});await start(page);await explorer(page);
 const check=async()=>{const tree=await page.getByRole("tree",{name:"Broker resources"}).boundingBox();expect(tree!.height).toBeGreaterThanOrEqual(128);
  for(const name of ["public","default","orders"]){const row=await page.getByRole("treeitem",{name,exact:true}).boundingBox();expect(row!.y).toBeGreaterThanOrEqual(tree!.y);expect(row!.y+row!.height).toBeLessThanOrEqual(tree!.y+tree!.height);}
 };
 await check();await page.getByRole("treeitem",{name:"orders",exact:true}).click();await check();
 await expect(page.getByRole("treeitem",{name:"orders",exact:true})).toHaveAttribute("aria-selected","true");
 mkdirSync(artifacts,{recursive:true});await page.screenshot({path:join(artifacts,"compact-populated-selected.png")});
});

for(const theme of ["light","dark","penguin","duck","cat","black-cat","hamster","rabbit"])test(`primary action contrast ${theme}`,async({page})=>{
 await page.setViewportSize({width:900,height:600});await start(page);await page.evaluate(theme=>document.documentElement.setAttribute("data-theme",theme),theme);await explorer(page);await page.getByRole("treeitem",{name:"orders",exact:true}).click();
 const primary=page.getByRole("button",{name:"Open in Playground",exact:true});await expect(primary).toBeVisible();
 const colors=await primary.evaluate(el=>{
  const style=getComputedStyle(el),canvas=document.createElement("canvas"),ctx=canvas.getContext("2d")!;
  const rgb=(color:string)=>{ctx.fillStyle=color;ctx.fillRect(0,0,1,1);return [...ctx.getImageData(0,0,1,1).data].slice(0,3);};
  const foreground=rgb(style.color),background=rgb(style.backgroundColor);
  const luminance=(channels:number[])=>channels.map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4;}).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
  const a=luminance(foreground),b=luminance(background);return {foreground,background,ratio:(Math.max(a,b)+.05)/(Math.min(a,b)+.05)};
 });
 expect(colors.ratio).toBeGreaterThanOrEqual(4.5);mkdirSync(artifacts,{recursive:true});writeFileSync(join(artifacts,`primary-${theme}.json`),JSON.stringify(colors,null,2));await page.screenshot({path:join(artifacts,`primary-${theme}.png`)});
});

// Rendered syntax foregrounds must remain readable at the actual 13px size.
// Canvas resolves inherited OKLCH/color-mix values to sRGB; ancestor paints
// are composited in DOM order so a transparent editor uses its real panel.
for (const theme of ["light", "dark", "penguin", "duck", "cat", "black-cat", "hamster", "rabbit"]) test(`Task 2 JSON syntax text contrast ${theme}`, async ({page}) => {
 await page.setViewportSize({width:theme === "dark" ? 900 : 1280,height:theme === "dark" ? 600 : 800});
 await start(page); await page.evaluate(theme => document.documentElement.setAttribute("data-theme",theme),theme); await playground(page);
 await page.getByRole("combobox",{name:"Payload encoding"}).selectOption("json");
 const original='{ "orderId":9007199254740993123, "note":"Unicode 訂單", "ok":true, "items":[1,null] }';
 const editor=page.getByRole("textbox",{name:"Payload",exact:true}); await editor.fill(original);
 await page.getByRole("button",{name:"Format JSON",exact:true}).click(); await expect(editor).toContainText("9007199254740993123");
 const contrast=await page.locator(".cm-content").evaluate(el => {
  const canvas=document.createElement("canvas"); canvas.width=canvas.height=1; const context=canvas.getContext("2d")!;
  const ancestors:Element[]=[]; for(let parent:Element|null=el;parent;parent=parent.parentElement) ancestors.unshift(parent);
  context.fillStyle="white"; context.fillRect(0,0,1,1);
  const backgroundLayers=ancestors.map(parent => getComputedStyle(parent).backgroundColor);
  for(const color of backgroundLayers){context.fillStyle=color;context.fillRect(0,0,1,1);}
  const background=[...context.getImageData(0,0,1,1).data].slice(0,3);
  const luminance=(channels:number[])=>channels.map(channel=>{const value=channel/255;return value<=.04045?value/12.92:((value+.055)/1.055)**2.4;}).reduce((sum,value,index)=>sum+value*[.2126,.7152,.0722][index],0);
  const tokens=[...el.querySelectorAll(".cm-line span")].map(token=>{
   const style=getComputedStyle(token);context.fillStyle=`rgb(${background.join(" ")})`;context.fillRect(0,0,1,1);context.fillStyle=style.color;context.fillRect(0,0,1,1);
   const foreground=[...context.getImageData(0,0,1,1).data].slice(0,3),a=luminance(foreground),b=luminance(background);
   return {text:token.textContent,color:style.color,fontSize:style.fontSize,foreground,ratio:(Math.max(a,b)+.05)/(Math.min(a,b)+.05)};
  });
  return {background,backgroundLayers,tokens,lines:el.querySelectorAll(".cm-line").length};
 });
 const formatted=await page.locator(".cm-line").allTextContents().then(lines=>lines.join("\n"));
 expect(contrast.tokens.some(token=>token.text?.includes("orderId"))).toBe(true);
 expect(contrast.tokens.some(token=>token.text==="9007199254740993123")).toBe(true);
 expect(contrast.tokens.some(token=>token.text==="true")).toBe(true);
 expect(contrast.tokens.some(token=>token.text==="null")).toBe(true);
 expect(contrast.tokens.some(token=>token.text?.includes("Unicode 訂單"))).toBe(true);
 expect(new Set(contrast.tokens.map(token=>token.color)).size).toBeGreaterThanOrEqual(3);
 await page.getByRole("button",{name:"Undo",exact:true}).click();await expect(editor).toHaveText(original);
 await page.getByRole("button",{name:"Redo",exact:true}).click();await expect(editor).toContainText("9007199254740993123");
 const before=await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(call=>call.command==="broker_send_prepare"||call.command==="broker_send_execute"));expect(before).toHaveLength(0);
 await page.getByRole("button",{name:"Prepare preview",exact:true}).click();await expect(page.getByRole("heading",{name:"Immutable confirmation preview"})).toBeVisible();
 const calls=await page.evaluate(()=>window.__BROKER_E2E__.calls),prepared=calls.filter(call=>call.command==="broker_send_prepare");expect(prepared).toHaveLength(1);expect((prepared[0].args.request as {payload:string}).payload).toBe(formatted);expect(calls.filter(call=>call.command==="broker_send_execute")).toHaveLength(0);
 // Preserve the actual rendered result even when its contrast assertion fails.
 const folder=join(artifacts,`syntax-${theme}`);mkdirSync(folder,{recursive:true});const image=join(folder,"json-preview.png");await page.screenshot({path:image});
 const checkpoint=process.env.BROKER_SOURCE_CHECKPOINT;const checkpointBytes=checkpoint?readFileSync(checkpoint):null;
 writeFileSync(join(folder,"contrast.json"),JSON.stringify({fixtureOnly:true,nativeCertification:false,theme,original,formatted,contrast,calls,sourceCheckpoint:checkpointBytes?{path:checkpoint,bytes:checkpointBytes.length,sha256:createHash("sha256").update(checkpointBytes).digest("hex")}:null,image:{path:image,bytes:readFileSync(image).length,sha256:createHash("sha256").update(readFileSync(image)).digest("hex")}},null,2));
 for(const token of contrast.tokens){expect(token.fontSize).toBe("13px");expect(token.ratio,`${theme} ${token.text} ${token.color} vs ${contrast.background}`).toBeGreaterThanOrEqual(4.5);}
});

for (const theme of ["light", "dark"]) test(`Task 2 technical URI typography ${theme}`, async ({page})=>{
 await page.setViewportSize({width:theme==="light"?900:1280,height:theme==="light"?600:800});await start(page);await page.evaluate(theme=>document.documentElement.setAttribute("data-theme",theme),theme);await playground(page);
 const topic=page.locator(".broker-target-context strong");await expect(topic).toHaveText(orders);expect(await topic.evaluate(el=>getComputedStyle(el).fontFamily)).toContain("monospace");
 const folder=join(artifacts,`technical-${theme}`);mkdirSync(folder,{recursive:true});const images:unknown[]=[];
 const shot=async(name:string)=>{const image=join(folder,name+".png");await page.screenshot({path:image});images.push({path:image,bytes:readFileSync(image).length,sha256:createHash("sha256").update(readFileSync(image)).digest("hex")});};
 await shot("topic-context");await nav(page,"Connections").click();
 const values=page.locator(".broker-connection-detail .broker-technical-value");await expect(values).toHaveCount(2);
 for(const value of await values.all()) expect(await value.evaluate(el=>getComputedStyle(el).fontFamily)).toContain("monospace");
 const row=page.locator(".broker-connection-sidebar").getByRole("option").first();expect(await row.locator("[title]").evaluate(el=>getComputedStyle(el).fontFamily)).toContain("monospace");await expect(row.locator(".broker-connection-row-meta")).toContainText("Needs refresh");await expect(row.locator(".broker-connection-row-meta")).toContainText("Admin check:");
 const geometry=await page.evaluate(()=>({pageWidth:document.documentElement.scrollWidth,width:innerWidth,row:document.querySelector('.broker-connection-row-meta')!.getBoundingClientRect().toJSON(),rowClient:document.querySelector('.broker-connection-row-meta')!.clientWidth,rowScroll:document.querySelector('.broker-connection-row-meta')!.scrollWidth}));expect(geometry.pageWidth).toBeLessThanOrEqual(geometry.width);expect(geometry.rowScroll).toBeLessThanOrEqual(geometry.rowClient+1);
 await shot("connections-observed");const checkpoint=process.env.BROKER_SOURCE_CHECKPOINT;const bytes=checkpoint?readFileSync(checkpoint):null;writeFileSync(join(folder,"scenes.json"),JSON.stringify({fixtureOnly:true,nativeCertification:false,theme,geometry,rowText:await row.innerText(),sourceCheckpoint:bytes?{path:checkpoint,bytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")}:null,images,calls:await page.evaluate(()=>window.__BROKER_E2E__.calls)},null,2));
});
