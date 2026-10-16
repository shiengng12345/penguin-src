import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";

let root; let executable;
before(() => {
  if (process.platform !== "darwin") return;
  root = mkdtempSync(join(tmpdir(), "penguin-phase-e-public-probe-test-"));
  executable = join(root, "probe");
  execFileSync("rtk", ["proxy", "xcrun", "clang", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
    resolve("scripts/broker-phase-e-public-process-probe.c"), "-o", executable], { encoding: "utf8" });
});
after(() => { if (root) rmSync(root, { recursive: true, force: true }); });
const macOnly = { skip: process.platform !== "darwin" ? "requires ordinary macOS libproc" : false };
function run(args) {
  try { return { exitCode: 0, stdout: execFileSync("rtk", ["proxy", executable, ...args], { encoding: "utf8" }) }; }
  catch (error) { return { exitCode: error.status, stdout: String(error.stdout) }; }
}

test("compiled public probe binds the owned test process identity and rejects malformed requests", macOnly, () => {
  const raw = run(["--identity", String(process.pid)]);
  assert.equal(raw.exitCode, 0);
  const identity = JSON.parse(raw.stdout);
  assert.equal(identity.pid, process.pid); assert.equal(identity.uid, process.getuid());
  assert.equal(identity.api, "proc_pidinfo:PROC_PIDTBSDINFO");
  assert.equal(identity.executablePath, process.execPath);
  assert.ok(identity.startSeconds > 0); assert.ok(identity.startMicroseconds < 1_000_000);
  for (const args of [["--identity", "0"], ["--identity", "1e2"], ["--identity", "+1"],
    ["--resources", String(process.pid), String(process.pid)], ["--resources"], ["--unknown", String(process.pid)]]) {
    assert.equal(run(args).exitCode, 2);
  }
});

test("public task CPU counter units agree with independent owned-process getrusage measurements", macOnly, t => {
  const deadline = performance.now() + 150;
  let checksum = 0;
  while (performance.now() < deadline) checksum += Math.sqrt(checksum % 1000 + 1);
  assert.ok(checksum > 0);
  const before = process.resourceUsage();
  const raw = run(["--resources", String(process.pid)]);
  const after = process.resourceUsage();
  assert.equal(raw.exitCode, 0);
  const body = JSON.parse(raw.stdout); const row = body.processes[0];
  assert.deepEqual(row.identityBefore, row.identityAfter);
  assert.equal(row.identityBefore.pid, process.pid);
  assert.ok(Number(row.task.rssBytes) > 0);
  const ticks = BigInt(row.task.userTicks) + BigInt(row.task.systemTicks);
  const observedMs = Number(ticks) * body.timebase.numerator / body.timebase.denominator / 1_000_000;
  const beforeMs = (before.userCPUTime + before.systemCPUTime) / 1000;
  const afterMs = (after.userCPUTime + after.systemCPUTime) / 1000;
  assert.ok(observedMs >= beforeMs - 2 && observedMs <= afterMs + 2,
    `public CPU ${observedMs}ms must match independent getrusage interval ${beforeMs}..${afterMs}ms`);
  t.diagnostic(JSON.stringify({ observedMs, beforeMs, afterMs, timebase: body.timebase }));
});

test("actual exit of an owned child produces exact ESRCH rather than a permission or timeout surrogate", macOnly, async () => {
  const child = spawn("rtk", ["proxy", process.execPath, "-e", "setTimeout(()=>{},1000)"], { stdio: "ignore" });
  const pid = child.pid;
  assert.equal(run(["--identity", String(pid)]).exitCode, 0);
  await new Promise((resolveExit, reject) => { child.once("exit", resolveExit); child.once("error", reject); });
  const raw = run(["--identity", String(pid)]);
  assert.equal(raw.exitCode, 3);
  assert.deepEqual(JSON.parse(raw.stdout), { status: "unavailable", pid, errno: 3, bytes: 0 });
  const emptyScope = run(["--owned-resources",String(pid)]);
  assert.equal(emptyScope.exitCode,4,"an unavailable owned root must not become an empty passing descendant inventory");
  assert.equal(JSON.parse(emptyScope.stdout).status,"owned-inventory-unavailable");
});

test("a real owned process tree beyond the batch bound fails rather than silently truncating resources", macOnly, async t => {
  const source = join(root,"bounded-tree.c"); const binary = join(root,"bounded-tree");
  writeFileSync(source,`#include <unistd.h>\n#include <signal.h>\n#include <stdio.h>\n#include <sys/wait.h>\nstatic volatile sig_atomic_t stopping=0;\nstatic void stop(int signal_number){(void)signal_number;stopping=1;}\nint main(void){pid_t children[65];int count=0;for(int i=0;i<65;i++){pid_t p=fork();if(p<0)break;if(!p){for(;;)pause();}children[count++]=p;}signal(SIGTERM,stop);printf("%d\\n",getpid());fflush(stdout);while(!stopping)pause();for(int i=0;i<count;i++)kill(children[i],SIGTERM);for(int i=0;i<count;i++)waitpid(children[i],0,0);return count==65?0:1;}\n`,{flag:"wx",mode:0o600});
  execFileSync("rtk",["proxy","xcrun","clang","-Wall","-Wextra","-Werror",source,"-o",binary]);
  const child=spawn("rtk",["proxy",binary],{stdio:["ignore","pipe","pipe"],detached:true});
  let actualPid;
  t.after(async()=>{
    if(child.exitCode!==null||child.signalCode!==null)return;
    const closed=new Promise(resolveExit=>child.once("close",resolveExit));
    if(actualPid)process.kill(actualPid,"SIGTERM");else process.kill(-child.pid,"SIGTERM");
    await closed;
    if(actualPid){const exit=run(["--identity",String(actualPid)]);assert.equal(exit.exitCode,3);assert.equal(JSON.parse(exit.stdout).errno,3);}
  });
  actualPid=await new Promise((resolveReady,reject)=>{child.stdout.once("data",chunk=>resolveReady(Number(String(chunk).trim())));child.once("error",reject);});
  const observed=run(["--owned-resources",String(actualPid)]);
  assert.equal(observed.exitCode,4);
  assert.equal(JSON.parse(observed.stdout).status,"owned-inventory-unavailable");
});

test("owned descendant resource batches include both supplied roots and their children, excluding sibling controls", macOnly, async t => {
  // Runtime fixture only: these Node executable paths do not establish Tauri
  // ownership. All processes are individually created and closed by this test.
  const children = []; const knownPids = new Set();
  const launch = async () => {
    const child = spawn("rtk", ["proxy", process.execPath, "-e", `
      const {spawn}=require('node:child_process');
      const leaf=spawn('rtk',['proxy',process.execPath,'-e','console.log(process.pid);setInterval(()=>{},1000)'],{stdio:['ignore','pipe','ignore']});
      let actualLeaf;
      leaf.stdout.once('data',chunk=>{actualLeaf=Number(String(chunk).trim());console.log(JSON.stringify({pid:process.pid,child:leaf.pid,grandchild:actualLeaf}))});
      process.on('SIGTERM',()=>{try{process.kill(actualLeaf,'SIGTERM')}catch{};leaf.once('exit',()=>process.exit(0))});
      setInterval(()=>{},1000);
    `], { stdio: ["ignore", "pipe", "pipe"], detached: true });
    children.push(child);
    return await new Promise((resolveReady, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error("owned tree fixture readiness timeout")), 5000);
      child.stdout.on("data", chunk => {
        output += chunk;
        if (output.includes("\n")) {
          clearTimeout(timer); const ready = JSON.parse(output.trim());
          for (const pid of [ready.pid, ready.child, ready.grandchild]) knownPids.add(pid);
          resolveReady(ready);
        }
      });
      child.once("error", reject);
    });
  };
  t.after(async () => { await Promise.all(children.map(child => new Promise(resolveExit => {
    if (child.exitCode !== null || child.signalCode !== null) return resolveExit();
    child.once("exit", resolveExit); process.kill(-child.pid, "SIGTERM");
  }))); 
    for (const pid of knownPids) {
      let observed;
      for (let tries=0; tries<100; tries++) {
        observed = run(["--identity", String(pid)]);
        if (observed.exitCode === 3 && JSON.parse(observed.stdout).errno === 3) break;
        await new Promise(resolveWait => setTimeout(resolveWait, 20));
      }
      assert.equal(observed.exitCode, 3, `owned fixture process ${pid} must exit`);
      assert.equal(JSON.parse(observed.stdout).errno, 3);
    }
  });
  const first = await launch(); const second = await launch(); const control = await launch();
  const observed = run(["--owned-resources", String(first.pid), String(second.pid)]);
  assert.equal(observed.exitCode, 0);
  const body = JSON.parse(observed.stdout);
  assert.equal(body.inventory.api, "proc_listpids:PROC_PPID_ONLY+PROC_PIDTBSDINFO");
  assert.deepEqual(body.inventory.seeds, [first.pid, second.pid]);
  const wanted = [first.pid, first.child, first.grandchild, second.pid, second.child, second.grandchild].sort((a,b) => a-b);
  for (const name of ["before", "after"]) {
    assert.deepEqual(body.inventory[name].map(row => row.pid), wanted);
    assert.equal(body.inventory[name].find(row => row.pid === first.child).parentPid, first.pid);
    assert.ok(!body.inventory[name].some(row => row.pid === control.pid || row.pid === control.child));
  }
  assert.deepEqual(body.processes.map(row => row.identityBefore.pid), wanted);
  assert.ok(body.processes.every(row => row.identityBefore.uid === process.getuid()));
});
