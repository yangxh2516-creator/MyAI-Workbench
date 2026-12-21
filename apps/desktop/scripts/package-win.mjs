import { execFile } from "node:child_process";
import { access, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { dirname, join, resolve, basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { launchDaemon } from "../dist/daemon.js";

if (process.platform !== "win32") throw new Error("Build the Windows distribution on Windows.");
const desktop = resolve(import.meta.dirname, "..");
const workspace = resolve(desktop, "../..");
const require = createRequire(import.meta.url);
const runtime = dirname(require("electron"));
const release = join(workspace,"release");
await mkdir(release,{recursive:true});
const stage = await mkdtemp(join(release,".desktop-"));
const bundle = join(stage,"MyAI");
const app = join(bundle,"resources","app");
const exe = join(bundle,"MyAI.exe");
const archive = "MyAI-win32-" + process.arch + ".zip";

async function smoke() {
  const profile = join(stage,"test-profile");
  await mkdir(profile);
  const probe = createServer();
  await new Promise((ok, fail) => probe.once("error",fail).listen(0,"127.0.0.1",ok));
  const {port} = probe.address();
  await new Promise((ok,fail) => probe.close(err => err ? fail(err) : ok()));
  const config = join(profile,"config.json");
  await writeFile(config, JSON.stringify({dataDir:profile,server:{host:"127.0.0.1",port},
    agents:{local:{label:"Smoke",driver:"openai-api",transport:{kind:"api",baseUrl:"http://127.0.0.1:11434/v1"}}}}));
  const child = launchDaemon(exe,app,config);
  try {
    const {origin,token} = await child.ready;
    const page = await fetch(origin);
    assert.equal(page.status,200);
    assert.match(await page.text(),/id="root"/);
    assert.equal((await fetch(origin+"/api/config/settings")).status,401);
    const settings = await fetch(origin + "/api/config/settings",{headers:{"X-MyAI-Token":token}});
    assert.equal((await settings.json()).uiLanguage,"zh-CN");
    const headers={"X-MyAI-Token":token,"Content-Type":"application/json"};
    const work=await fetch(origin+"/api/works",{method:"POST",headers,body:JSON.stringify({title:"Review smoke",members:["local"]})});
    assert.equal(work.status,200);
    const reviewUrl=origin+"/api/works/"+(await work.json()).id+"/reviews";
    assert.equal((await fetch(reviewUrl)).status,401);
    const reviews=await fetch(reviewUrl,{headers});
    assert.equal(reviews.status,200);
    assert.deepEqual(await reviews.json(),{current_head:null,reviews:[],pending_decisions:[]});
    // Exercise the packaged Electron runtime, using only the isolated profile.
    const key=randomUUID();
    const secret=origin+"/api/config/agents/local/secret";
    const saved=await fetch(secret,{method:"PUT",headers,body:JSON.stringify({apiKey:key})});
    assert.equal(saved.status,200);
    const auth=await saved.json();
    assert.ok(auth.configured && auth.storage==="dpapi" && !JSON.stringify(auth).includes(key));
    const record=JSON.parse(await readFile(join(profile,"secrets.json"),"utf8")).agents.local;
    assert.ok(record.dpapiV1 && !("apiKey" in record) && !JSON.stringify(record).includes(key));
    assert.equal((await fetch(secret,{method:"DELETE",headers})).status,200);
    assert.ok(!JSON.parse(await readFile(join(profile,"secrets.json"),"utf8")).agents.local);
  } finally { await child.stop(); }
  const lock = new DatabaseSync(join(profile,"daemon-lock.sqlite"));
  try { lock.exec("BEGIN EXCLUSIVE; ROLLBACK"); } finally { lock.close(); }
}

try {
  // Build a portable Electron application from a fresh allowlist. Never copy the workspace profile.
  await cp(runtime,bundle,{recursive:true,filter:path => basename(path) !== "default_app.asar"});
  await rename(join(bundle,"electron.exe"),exe);
  await mkdir(app,{recursive:true});
  for (const name of ["LICENSE","README.md","SECURITY.md"]) await cp(join(workspace,name),join(bundle,name === "LICENSE" ? "LICENSE-MyAI.txt" : name));
  const {name,productName,version,type,main} = JSON.parse(await readFile(join(desktop,"package.json"),"utf8"));
  await writeFile(join(app,"package.json"),JSON.stringify({name,productName,version,type,main}));
  await cp(join(desktop,"dist"),join(app,"dist"),{recursive:true});
  await access(join(app,"dist","MyAI-Fullscreen.exe"));
  const daemon = join(workspace,"apps","daemon");
  const packagedDaemon = join(app,"apps","daemon");
  await mkdir(packagedDaemon,{recursive:true});
  await cp(join(daemon,"dist"),join(packagedDaemon,"dist"),{recursive:true});
  await cp(join(daemon,"package.json"),join(packagedDaemon,"package.json"));
  await cp(join(workspace,"apps","web","dist"),join(app,"apps","web","dist"),{recursive:true});
  const shared = join(workspace,"packages","shared");
  const packagedShared = join(app,"node_modules","@myai","shared");
  await mkdir(packagedShared,{recursive:true});
  await cp(join(shared,"dist"),join(packagedShared,"dist"),{recursive:true});
  await cp(join(shared,"package.json"),join(packagedShared,"package.json"));
  for (const dependency of ["ws","zod","yaml","unpdf"]) {
    const src = await realpath(join(daemon,"node_modules",dependency));
    await cp(src,join(app,"node_modules",dependency),{recursive:true,filter:path => basename(path) !== "node_modules"});
  }
  await smoke();
  await promisify(execFile)("tar.exe",["-a","-cf",join(stage,archive),"-C",stage,"MyAI"],{windowsHide:true});
  await rename(join(stage,archive),join(release,archive));
  console.log("Verified packaged daemon, Web UI, settings, Windows key protection and lock release:", join(release,archive));
} finally {
  await rm(stage,{recursive:true,force:true,maxRetries:4,retryDelay:250});
}
