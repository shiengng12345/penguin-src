import {expect,test,type Locator,type Page} from "@playwright/test";
import {mkdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {start,nav,openOrder,orders,playground} from "./broker-workspace-helpers";
const artifacts=process.env.BROKER_EVIDENCE_ARTIFACT??".superpowers/sdd/2026-10-14-penguin-broker-visual-rebuild/browser-task3";
async function overview(page:Page,scenario:string){
 await page.evaluate(scenario=>{
  const base={tenant:"public",namespace:"default",topicsTotal:0,topicsSampled:0,topicsUnavailable:0,truncated:false,anomalies:[],indeterminate:[]};
  const fresh=new Date(Date.now()-1000).toISOString();
  const result:NonNullable<Window["__BROKER_E2E__"]["overviewResult"]>={data:base,source:"pulsar-admin-rest",observedAt:fresh,freshnessMs:0,warnings:[]};
  if(scenario==="stale-empty")result.observedAt="2020-01-01T00:00:00Z";
  if(scenario==="unknown-cache"){result.source="cache";}
  if(scenario==="empty-finding")result.data={...base,anomalies:[{kind:"capabilityProbeFailed",topic:"public/default",subscription:null,detail:"Fixture namespace capability check denied",observedValue:"Forbidden"}]};
  if(scenario==="partial")result.data={...base,topicsTotal:1000,topicsSampled:100,topicsUnavailable:2,truncated:true,anomalies:[{kind:"backlogWithNoConsumer",topic:"orders",subscription:"payments",detail:"Observed backlog without a connected consumer",observedValue:"9007199254740993"}],indeterminate:[{kind:"consumerBlockedOnUnacked",topic:"orders",subscription:"payments",reason:"Fixture consumer blocked field was omitted"}]};
  if(scenario==="denied"||scenario==="error"){delete result.data;result.error={code:scenario==="denied"?"FORBIDDEN":"SOURCE_UNAVAILABLE",message:scenario==="denied"?"Fixture read permission denied":"Fixture namespace request timed out",retryable:scenario!=="denied"};}
  window.__BROKER_E2E__.overviewResult=result;
 },scenario);
 await page.getByRole("button",{name:"Refresh",exact:true}).click();
 await expect(page.getByRole("button",{name:"Refresh",exact:true})).toBeEnabled();
}
for(const theme of ["light","dark"])for(const [width,height] of [[1440,900],[1280,800],[1100,740],[900,600]])test(`evidence pages ${theme} ${width}x${height}`,async({page})=>{
 test.setTimeout(90000);await page.setViewportSize({width,height});await start(page);await page.evaluate(theme=>document.documentElement.setAttribute("data-theme",theme),theme);await page.emulateMedia({reducedMotion:"reduce"});
 const folder=join(artifacts,`${theme}-${width}`);mkdirSync(folder,{recursive:true});const scenes:unknown[]=[];
 const shot=async(name:string)=>{const geometry=await page.evaluate(()=>({pageWidth:document.documentElement.scrollWidth,width:innerWidth,height:innerHeight,main:document.querySelector(".broker-workspace-content")!.getBoundingClientRect().toJSON(),bodySize:getComputedStyle(document.querySelector(".broker-evidence-page")!).fontSize,titleSize:getComputedStyle(document.querySelector(".broker-evidence-page h1")!).fontSize}));expect(geometry.pageWidth).toBeLessThanOrEqual(width);expect(geometry.bodySize).toBe("13px");expect(geometry.titleSize).toBe("20px");await page.screenshot({path:join(folder,`${name}.png`)});scenes.push({name,geometry});};
 await overview(page,"fresh-empty");await expect(page.getByRole("heading",{name:"No topics observed",exact:true})).toBeVisible();await expect(page.getByText(/Every check ran/)).toHaveCount(0);await shot("dashboard-fresh-empty");
 await overview(page,"stale-empty");await expect(page.getByRole("heading",{name:"No topics in the saved observation"})).toBeVisible();await shot("dashboard-stale-empty");
 await overview(page,"unknown-cache");await expect(page.locator(".broker-coverage")).toContainText("Cache freshness unknown");await shot("dashboard-unknown-cache");
 await overview(page,"empty-finding");await expect(page.getByRole("alert")).toContainText("Fixture namespace capability check denied");await page.getByRole("alert").scrollIntoViewIfNeeded();await shot("dashboard-empty-namespace-finding");
 await overview(page,"partial");await page.locator(".broker-workspace-content").evaluate(el=>el.scrollTop=0);await expect(page.getByRole("region",{name:"Namespace coverage"})).toContainText("2 unavailable");await shot("dashboard-partial");
 await page.getByRole("button",{name:"Open topic",exact:true}).first().click();await expect(page.getByRole("tabpanel",{name:orders,exact:true})).toBeVisible();await nav(page,"Dashboard").click();
 await overview(page,"denied");await expect(page.getByRole("heading",{name:"Namespace access denied"})).toBeVisible();await shot("dashboard-denied");
 await overview(page,"error");await expect(page.getByRole("heading",{name:"Namespace observation failed"})).toBeVisible();await shot("dashboard-error");
 await page.getByText("Scope & observation details",{exact:true}).click();await page.getByText("Namespace raw evidence",{exact:true}).click();await page.locator(".broker-raw-evidence").scrollIntoViewIfNeeded();await expect(page.locator("pre")).toContainText("SOURCE_UNAVAILABLE");await shot("dashboard-raw-details");
 await nav(page,"Diagnostics").click();const checks=()=>page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>c.command==="broker_test_connection").length);const before=await checks();await expect(page.getByRole("region",{name:"Diagnostic summary"})).toContainText("Not measured");await shot("diagnostics-unprobed-permission");expect(await checks()).toBe(before);
 await page.getByRole("button",{name:"Run checks",exact:true}).click();await expect(page.getByRole("table",{name:"Capability matrix"})).toBeVisible();await shot("diagnostics-stale");
 await page.evaluate(()=>{const prior=window.__BROKER_E2E__.connections.find(c=>c.id==="e2e-connection")!.capabilities!;const at=Date.now();window.__BROKER_E2E__.probeResult={...prior,probedAt:at,endpoints:{...prior.endpoints,broker_version:{...prior.endpoints.broker_version,ok:false,status:403,reason:"Fixture admin permission denied"},binary_protocol:{...prior.endpoints.binary_protocol,ok:true,status:null},metrics:{method:"GET",path:"/metrics",status:null,ok:false,latencyMs:null,reason:"Timeout"}}};});
 await page.getByRole("button",{name:"Run checks",exact:true}).click();await expect(page.getByRole("row",{name:/Admin broker version/})).toContainText("Permission denied");await expect(page.getByRole("row",{name:/Binary protocol handshake/})).toContainText("Reachable");await shot("diagnostics-partial-denied");
 await page.getByRole("button",{name:"Details for Binary protocol handshake",exact:true}).click();await expect(page.getByText("Not applicable (non-HTTP)")).toBeVisible();await shot("diagnostics-binary-details");
 await page.getByText("Authentication & TLS configuration",{exact:true}).click();await page.locator(".broker-configuration-evidence").scrollIntoViewIfNeeded();await shot("diagnostics-configuration");
 await page.getByText("Connection raw evidence",{exact:true}).click();await page.locator(".broker-diagnostics>.broker-raw-evidence").scrollIntoViewIfNeeded();await expect(page.locator(".broker-diagnostics>.broker-raw-evidence pre")).toContainText("Fixture admin permission denied");await shot("diagnostics-raw-details");
 expect(await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>/broker_send_prepare|broker_send_execute/.test(c.command)).length)).toBe(0);
 writeFileSync(join(folder,"scenes.json"),JSON.stringify({fixtureOnly:true,nativeCertification:false,theme,width,height,scenes,calls:await page.evaluate(()=>window.__BROKER_E2E__.calls)},null,2));
});

for(const theme of ["penguin","duck","cat","black-cat","hamster","rabbit"])test(`evidence inherited theme ${theme}`,async({page})=>{
 await page.setViewportSize({width:1280,height:800});await start(page);await page.evaluate(theme=>document.documentElement.setAttribute("data-theme",theme),theme);await overview(page,"partial");mkdirSync(artifacts,{recursive:true});await page.screenshot({path:join(artifacts,`${theme}-dashboard.png`)});await nav(page,"Diagnostics").click();await page.getByRole("button",{name:"Run checks",exact:true}).click();await expect(page.getByRole("table",{name:"Endpoint checks"})).toBeVisible();await page.screenshot({path:join(artifacts,`${theme}-diagnostics.png`)});expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);
});

test("captured diagnostic retains native preview and save path through the redesigned page",async({page})=>{
 await start(page);await openOrder(page);await page.getByText("Topic actions",{exact:true}).click();await page.getByRole("button",{name:"Open in Diagnostics",exact:true}).click();
 const capture=page.getByRole("region",{name:"Captured topic diagnostic"});await expect(capture).toContainText(orders);await capture.getByRole("button",{name:"Preview diagnostic",exact:true}).click();const dialog=page.getByRole("dialog",{name:"Preview redacted diagnostic"});await expect(dialog.getByRole("tabpanel")).not.toContainText("Preparing the native");await dialog.getByRole("button",{name:"Save Markdown",exact:true}).click();await expect(dialog.getByRole("status")).toHaveText("Diagnostic export cancelled.");mkdirSync(artifacts,{recursive:true});await page.screenshot({path:join(artifacts,"captured-preview-cancelled.png")});await page.evaluate(()=>{window.__BROKER_E2E__.diagnosticExportCancelled=false;});await dialog.getByRole("button",{name:"Save Markdown",exact:true}).click();await expect(dialog).toHaveCount(0);expect(await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>c.command==="broker_export_diagnostics").length)).toBe(2);await page.screenshot({path:join(artifacts,"captured-export-complete.png")});
});


for(const scenario of ["no-connection","unprobed","loading"])test(`evidence absent state ${scenario}`,async({page})=>{
 await page.setViewportSize({width:900,height:600});await page.goto(`/e2e/broker-panel-harness.html?evidenceScenario=${scenario}`);await page.evaluate(()=>document.documentElement.setAttribute("data-theme","light"));mkdirSync(artifacts,{recursive:true});
 if(scenario==="no-connection"){await nav(page,"Connections").waitFor();await nav(page,"Dashboard").click();await expect(page.locator(".broker-dashboard").getByText(/No active connection/)).toBeVisible();await page.screenshot({path:join(artifacts,"dashboard-no-connection.png")});await nav(page,"Diagnostics").click();await expect(page.getByText(/Select an active connection/)).toBeVisible();await page.screenshot({path:join(artifacts,"diagnostics-no-connection.png")});}
 if(scenario==="unprobed"){await expect(page.locator(".broker-coverage")).toContainText("1000");await nav(page,"Diagnostics").click();await expect(page.getByRole("table",{name:"Endpoint checks"})).toContainText("Not measured");await expect(page.getByRole("table",{name:"Capability matrix"})).toHaveCount(0);await page.screenshot({path:join(artifacts,"diagnostics-no-probe.png")});}
 if(scenario==="loading"){await expect(page.getByRole("heading",{name:"Observing namespace…"})).toBeVisible();await expect(page.locator(".broker-coverage")).toContainText("Unavailable");await page.screenshot({path:join(artifacts,"dashboard-loading.png")});}
});


// Task3 R2: measure real small actions, resolving and compositing their actual
// ancestor backgrounds. Preserve images and numeric receipts even on RED.
async function actionContrast(action:Locator) {
 return action.evaluate(el=>{
  const canvas=document.createElement("canvas");canvas.width=canvas.height=1;const ctx=canvas.getContext("2d")!;
  const chain:Element[]=[];for(let parent:Element|null=el;parent;parent=parent.parentElement)chain.unshift(parent);
  ctx.fillStyle="white";ctx.fillRect(0,0,1,1);
  const layers=chain.map(parent=>getComputedStyle(parent).backgroundColor);
  for(const color of layers){ctx.fillStyle=color;ctx.fillRect(0,0,1,1);}
  const background=[...ctx.getImageData(0,0,1,1).data].slice(0,3),style=getComputedStyle(el);
  ctx.fillStyle=style.color;ctx.fillRect(0,0,1,1);const foreground=[...ctx.getImageData(0,0,1,1).data].slice(0,3);
  const luminance=(rgb:number[])=>rgb.map(c=>{const v=c/255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4;}).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
  const a=luminance(foreground),b=luminance(background);
  return {label:el.getAttribute("aria-label")??el.textContent,text:el.textContent,fontSize:style.fontSize,color:style.color,foreground,background,layers,ratio:(Math.max(a,b)+.05)/(Math.min(a,b)+.05),decoration:style.textDecorationLine};
 });
}
for(const theme of ["light","dark","penguin","duck","cat","black-cat","hamster","rabbit"])test(`Task3 small text action contrast ${theme}`,async({page})=>{
 await page.setViewportSize({width:900,height:600});await start(page);await page.evaluate(theme=>document.documentElement.setAttribute("data-theme",theme),theme);await overview(page,"partial");
 const folder=join(artifacts,`actions-${theme}`);mkdirSync(folder,{recursive:true});const colors=[];
 const open=page.getByRole("button",{name:"Open topic",exact:true});expect(await open.count()).toBe(2);
 for(const button of await open.all())colors.push(await actionContrast(button));
 await page.locator(".broker-dashboard-findings").scrollIntoViewIfNeeded();await page.screenshot({path:join(folder,"dashboard-partial.png")});
 await nav(page,"Diagnostics").click();await page.getByRole("button",{name:"Run checks",exact:true}).click();
 const endpoint=page.getByRole("table",{name:"Endpoint checks"}).getByRole("button").first(),capability=page.getByRole("table",{name:"Capability matrix"}).getByRole("button").first();
 for(const button of [endpoint,capability]){
  await button.scrollIntoViewIfNeeded();colors.push(await actionContrast(button));await button.focus();await expect(button).toBeFocused();await page.keyboard.press("Enter");await expect(button).toHaveAttribute("aria-expanded","true");await expect(button).toHaveText("Hide");colors.push(await actionContrast(button));await page.keyboard.press("Enter");await expect(button).toHaveAttribute("aria-expanded","false");
 }
 await endpoint.scrollIntoViewIfNeeded();await page.screenshot({path:join(folder,"diagnostics-details.png")});
 const calls=await page.evaluate(()=>window.__BROKER_E2E__.calls),width=await page.evaluate(()=>document.documentElement.scrollWidth);
 writeFileSync(join(folder,"contrast.json"),JSON.stringify({fixtureOnly:true,nativeCertification:false,theme,width,colors,calls},null,2));
 expect(width).toBeLessThanOrEqual(900);expect(calls.filter(c=>/broker_send_prepare|broker_send_execute/.test(c.command))).toHaveLength(0);
 for(const c of colors){expect.soft(c.ratio,`${theme} ${c.label} ${c.text} ${c.color} vs ${c.background}`).toBeGreaterThanOrEqual(4.5);expect(c.decoration).toContain("underline");expect(parseFloat(c.fontSize)).toBeLessThanOrEqual(13);}
});

test("Task3 readable observed and unevaluated findings preserve raw evidence",async({page})=>{
 await page.setViewportSize({width:900,height:600});await start(page);await overview(page,"partial");
 const alert=page.getByRole("alert"),check=page.locator(".broker-anomaly-compact [role=status]");
 await expect(alert.getByText("Backlog without a connected consumer",{exact:true})).toBeVisible();await expect(check.getByText("Consumer blocking check — not evaluated",{exact:true})).toBeVisible();
 await expect(alert.locator("pre")).toBeHidden();await alert.getByText("Finding evidence",{exact:true}).click();await expect(alert.locator("pre")).toContainText('"observedValue": "9007199254740993"');await expect(alert.locator("pre")).toContainText('"kind": "backlogWithNoConsumer"');
 await check.getByText("Check evidence",{exact:true}).click();await expect(check.locator("pre")).toContainText("Fixture consumer blocked field was omitted");await expect(check.locator("pre")).toContainText('"kind": "consumerBlockedOnUnacked"');
 mkdirSync(artifacts,{recursive:true});await check.scrollIntoViewIfNeeded();await page.screenshot({path:join(artifacts,"finding-evidence-expanded.png")});
 await alert.getByRole("button",{name:"Open topic",exact:true}).click();await expect(page.getByRole("tabpanel",{name:orders,exact:true})).toBeVisible();await nav(page,"Dashboard").click();await overview(page,"empty-finding");
 await expect(page.getByText("No topics observed",{exact:true})).toBeVisible();await expect(page.getByText(/No topic checks ran/)).toBeVisible();await expect(page.getByText("Namespace capability check failed",{exact:true})).toBeVisible();await expect(page.getByRole("button",{name:"Open topic",exact:true})).toHaveCount(0);
 await page.getByText("Finding evidence",{exact:true}).click();await expect(page.getByRole("alert").locator("pre")).toContainText('"observedValue": "Forbidden"');await expect(page.getByRole("alert").locator("pre")).toContainText('"topic": "public/default"');await page.getByRole("alert").scrollIntoViewIfNeeded();await page.screenshot({path:join(artifacts,"namespace-failure-evidence.png")});
});


for(const theme of ["light","dark","penguin","duck","cat","black-cat","hamster","rabbit"])test(`Task4 selected navigation text contrast ${theme}`,async({page})=>{
 await page.setViewportSize({width:900,height:600});await start(page);await page.evaluate(theme=>document.documentElement.setAttribute("data-theme",theme),theme);
 const folder=join(artifacts,`selected-${theme}`);mkdirSync(folder,{recursive:true});const colors=[];
 colors.push(await actionContrast(nav(page,"Dashboard")));
 await openOrder(page);
 for(const el of [nav(page,"Explorer"),page.getByRole("treeitem",{name:"orders",exact:true}),page.locator('.broker-topic-tab[data-active="true"]'),page.getByRole("tab",{name:"Overview",exact:true})])colors.push(await actionContrast(el));
 await page.screenshot({path:join(folder,"explorer-selected.png")});
 await playground(page);colors.push(await actionContrast(nav(page,"Playground")));colors.push(await actionContrast(page.getByRole("button",{name:"Editor",exact:true})));
 await page.getByRole("button",{name:"Results",exact:true}).click();colors.push(await actionContrast(page.getByRole("button",{name:"Results",exact:true})));colors.push(await actionContrast(page.getByRole("tab",{name:"Results (0)",exact:true})));
 await page.getByRole("tab",{name:"Local history",exact:true}).click();colors.push(await actionContrast(page.getByRole("tab",{name:"Local history",exact:true})));await page.screenshot({path:join(folder,"playground-selected.png")});
 await nav(page,"Connections").click();colors.push(await actionContrast(nav(page,"Connections")));colors.push(await actionContrast(page.locator('.broker-connection-list [role="option"] small').first()));await page.screenshot({path:join(folder,"connections-active.png")});
 await nav(page,"Diagnostics").click();colors.push(await actionContrast(nav(page,"Diagnostics")));
 writeFileSync(join(folder,"contrast.json"),JSON.stringify({fixtureOnly:true,nativeCertification:false,theme,colors},null,2));
 for(const c of colors)expect.soft(c.ratio,`${theme} ${c.label} ${c.color} vs ${c.background}`).toBeGreaterThanOrEqual(4.5);
});

test("Task4 isolated template consent save and apply preserve the original payload without sending",async({page})=>{
 const unexpectedRequests:string[]=[];
 await page.route("**/*",route=>{const url=new URL(route.request().url());if(url.origin!=="http://127.0.0.1:1430"){unexpectedRequests.push(url.origin);return route.abort();}return route.continue();});
 await page.setViewportSize({width:1280,height:800});await start(page);await playground(page);
 const payload='{"orderId":9007199254740993123,\n "note":"exact Unicode 訂單"}',name="Isolated fixture template";
 const editor=page.getByRole("textbox",{name:"Payload",exact:true}),saved=page.getByRole("combobox",{name:"Saved template",exact:true});
 await editor.fill(payload);await page.getByText("Templates",{exact:true}).click();await page.getByRole("textbox",{name:"Template name",exact:true}).fill(name);
 const consents:{message:string;accepted:boolean}[]=[];
 const save=page.getByRole("button",{name:"Save as template",exact:true});
 page.once("dialog",async dialog=>{consents.push({message:dialog.message(),accepted:false});await dialog.dismiss();});
 await save.click();await expect(save).toBeEnabled();expect(consents).toHaveLength(1);
 await expect(saved.locator("option")).toHaveCount(1);
 expect(await page.evaluate(()=>window.__BROKER_E2E__.calls.filter(c=>c.command==="db_set_app_value"&&String(c.args.key).startsWith("broker:templates:")))).toHaveLength(0);
 page.once("dialog",async dialog=>{consents.push({message:dialog.message(),accepted:true});await dialog.accept();});
 await save.click();await expect(page.getByText(`Saved template “${name}”.`,{exact:true})).toBeVisible();
 await saved.selectOption({label:name});await editor.fill("temporary draft replacement");await page.getByRole("button",{name:"Apply template",exact:true}).click();
 await expect(page.getByText(`Applied template “${name}” to the draft only. Nothing was sent.`,{exact:true})).toBeVisible();
 expect(await editor.locator(".cm-line").allTextContents()).toEqual(payload.split("\n"));
 const calls=await page.evaluate(()=>window.__BROKER_E2E__.calls),writes=calls.filter(c=>c.command==="db_set_app_value"&&String(c.args.key).startsWith("broker:templates:"));
 expect(writes).toHaveLength(1);const templates=JSON.parse(String(writes[0].args.value));expect(templates).toHaveLength(1);expect(templates[0]).toMatchObject({name,payload,topic:{tenant:"public",namespace:"default",topic:"orders",persistent:true}});
 expect(consents.map(c=>c.accepted)).toEqual([false,true]);for(const consent of consents)expect(consent.message).toContain("It may contain sensitive data");
 expect(calls.filter(c=>/broker_send_prepare|broker_send_execute/.test(c.command))).toHaveLength(0);expect(unexpectedRequests).toEqual([]);
 const folder=join(artifacts,"template-isolated");mkdirSync(folder,{recursive:true});await page.screenshot({path:join(folder,"template-applied.png")});
 writeFileSync(join(folder,"scene.json"),JSON.stringify({fixtureOnly:true,nativeCertification:false,payload,consents,unexpectedRequests,calls},null,2));
});
