import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { Store } from "../src/db/store.ts";
import { startDaemon } from "../src/index.ts";

it("recovers after binding, rejects both forms of duplicate startup, and releases ownership on close", async () => {
  const root = await mkdtemp(join(tmpdir(), "myai-instance-"));
  const config = await loadConfig(new URL("../../../config.example.json", import.meta.url));
  delete config.agents.claude;
  delete config.agents.gemini;
  config.agents.codex!.command = process.execPath; // Passive --version probe only.
  config.dataDir = root;
  config.server.port = 0;
  const db = new Store(join(root, "myai.sqlite"));
  db.createWork({ id: "test", title: "实例隔离" });
  const fields = { work_id: "test", room: "codex", agent_id: "codex", envelope_snapshot: "" } as const;
  const orphan = db.createRun(fields);
  let service: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const other = await mkdtemp(join(tmpdir(), "myai-other-instance-"));
  const otherDb = new Store(join(other, "myai.sqlite"));
  otherDb.createWork({ id: "test", title: "端口冲突" });
  const otherRun = otherDb.createRun(fields);
  try {
    service = await startDaemon(config);
    expect(db.getRun(orphan.id)).toMatchObject({ status: "failed", error_text: "daemon_restart" });
    const queued = db.createRun(fields);
    const running = db.createRun(fields);
    db.updateRunStatus(running.id, "running");
    await expect(startDaemon(config)).rejects.toThrow(/locked|busy/i);
    await expect(startDaemon({ ...config, dataDir: other,
      server: { ...config.server, port: service.address.port } }, false)).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(otherDb.getRun(otherRun.id)).toMatchObject({ status: "queued", ended_at: null });
    expect(db.getRun(queued.id)).toMatchObject({ status: "queued", ended_at: null });
    expect(db.getRun(running.id)).toMatchObject({ status: "running", ended_at: null });
    // Electron IPC mode (ephemeralPortFallback = true) cleanly falls back to an available loopback port on EADDRINUSE.
    const fallback = await startDaemon({ ...config, dataDir: other,
      server: { ...config.server, port: service.address.port } }, true);
    try {
      expect(fallback.address.port).toBeGreaterThan(0);
      expect(fallback.address.port).not.toBe(service.address.port);
      const res = await fetch(`http://127.0.0.1:${fallback.address.port}/api/health`, {
        headers: { "X-MyAI-Token": fallback.token },
      });
      expect(res.status).toBe(200);
      await res.text();
    } finally {
      await fallback.close();
    }
    await service.close();
    service = await startDaemon(config);
    expect(db.getRun(running.id)).toMatchObject({ status: "failed", error_text: "daemon_restart" });
  } finally {
    await service?.close();
    db.close();
    otherDb.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(other, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}, 15_000);

it.each(["ollama", "gemini-api"])("routes to custom %s and preserves its registration across restarts",async id => {
  const root = await mkdtemp(join(tmpdir(),"myai-hot-"));
  const config = await loadConfig(new URL("../../../config.example.json",import.meta.url));
  delete config.agents.claude;
  config.dataDir=root;
  config.server.port=0;
  const calls: {path?:string;auth?:string}[]=[];
  const upstream=createServer((req,res) => {
    calls.push({path:req.url,auth:req.headers.authorization});
    if (req.url === "/models") res.end(JSON.stringify({data:[{id:"local"}]}));
    else res.end('data: {"choices":[{"delta":{"content":"local reply"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  upstream.listen(0,"127.0.0.1");
  await once(upstream,"listening");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  async function api(path:string, method="GET",body?:unknown) {
    const res=await fetch("http://127.0.0.1:"+daemon!.address.port+"/api/"+path,{
      method,headers:{"X-MyAI-Token":daemon!.token,"Content-Type":"application/json"},body:JSON.stringify(body)});
    expect(res.status).toBe(200);
    return res.json();
  }
  try {
    daemon=await startDaemon(config);
    const endpoint="config/agents";
    await api(endpoint+"/codex","DELETE");
    await daemon.close();
    daemon=await startDaemon(config);
    expect(await api(endpoint)).not.toContainEqual(expect.objectContaining({agent_id:"codex"}));
    expect((await api("health")).agents).not.toContainEqual(expect.objectContaining({agent_id:"codex"}));
    await api(endpoint,"POST",{agent_id:"codex",label:"Restored Codex",driver:"codex",command:"C:/tools/codex.exe"});
    const engine=await api(endpoint,"POST",{agent_id:id,label:id,driver:"openai-api",
      baseUrl:"http://127.0.0.1:"+(upstream.address() as AddressInfo).port,defaultModel:"local"});
    expect(engine.auth.configured).toBe(true);
    expect(engine.allow_workspace_files).toBe(true);
    expect(engine.capabilities.canAccessLocalFiles).toBe(true);
    const work=await api("works","POST",{title:"Hot"});
    expect(work.members).toContain(id);
    const scoped = () => api(endpoint+"?work_id="+work.id).then((rows:{agent_id:string;capabilities:{canAccessLocalFiles:boolean}}[]) =>
      rows.find(row => row.agent_id === id)!.capabilities.canAccessLocalFiles);
    expect(await scoped()).toBe(false);
    await api("works/"+work.id,"PATCH",{changes:{root_path:root+"-project"}});
    expect(await scoped()).toBe(true);
    const disabled = await api(endpoint+"/"+id,"PUT",{allowWorkspaceFiles:false});
    expect(disabled.capabilities.canAccessLocalFiles).toBe(false);
    await api("works/"+work.id+"/messages","POST",{mode:"main",content_md:"@" + id + " hello"});
    await vi.waitFor(async () => expect(await api("works/"+work.id+"/messages?room=main")).toContainEqual(expect.objectContaining({content_md:"local reply"})));
    await daemon.close();
    daemon=await startDaemon(config);
    expect(await api(endpoint)).toContainEqual(expect.objectContaining({agent_id:"codex",label:"Restored Codex"}));
    expect(await api(endpoint)).toContainEqual(expect.objectContaining({agent_id:id,is_custom:true,allow_workspace_files:false,capabilities:expect.objectContaining({canAccessLocalFiles:false})}));
    expect(await api(endpoint+"/"+id+"/models/sync","POST",{})).toEqual([{id:"local",label:"local"}]);
    expect(calls).toEqual([{path:"/chat/completions",auth:undefined},{path:"/models",auth:undefined}]);
    await api(endpoint+"/"+id,"DELETE");
    await daemon.close();
    daemon=await startDaemon(config);
    expect(await api(endpoint)).not.toContainEqual(expect.objectContaining({agent_id:id}));
  } finally {
    await daemon?.close();
    upstream.close();
    await rm(root,{recursive:true,force:true});
  }
});
