import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync, linkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexDriver } from "../src/drivers/codex.ts";

const driver = new CodexDriver("codex");
const thread = randomUUID();
function decoder(frozen = false) {
  const d = driver.decoder({ runId:"run", sessionRef:thread, cwd:tmpdir(), accessMode:"read",
    frozenMaterialsOnly:frozen, collectGeneratedImages:true, systemPrompt:"", prompt:"", model:null, effort:null });
  d.parse({type:"thread.started",thread_id:thread});
  d.parse({type:"turn.started"});
  return d;
}
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it("consumes completed image events once, skips raw payloads and ignores image views or isolated turns", () => {
  const frame = {type:"item.completed", item:{type:"Extension",kind:"image_gen.generation",id:"one",status:"completed",result:"one"}};
  for (const frozen of [false, true]) {
    const d = decoder(frozen);
    expect(d.omitRaw?.(frame)).toBe(true);
    d.parse(frame);
    d.parse(frame);
    d.parse({...frame,item:{type:"image_view",id:"view",path:"private.png"}});
    d.parse({...frame,item:{type:"image_generation",id:"two",status:"completed",result:"two"}});
    expect(d.parse({type:"turn.completed"}).filter(e=>e.kind==="generated_image")).toEqual(frozen ? [] :
      [{kind:"generated_image",data:"one"},{kind:"generated_image",data:"two"}]);
  }
});

it("recovers only newly created exec PNGs within a confirmed thread for text-only CLI output", () => {
  const home = mkdtempSync(join(tmpdir(),"myai-image-"));
  vi.stubEnv("MYAI_CODEX_HOME",home);
  try {
    const dir = join(home,"generated_images",thread);
    const other = join(home,"generated_images",randomUUID());
    for(const d of [dir,other]) mkdirSync(d,{recursive:true});
    const name = () => "exec-"+randomUUID()+".png";
    const old = join(dir,name());
    writeFileSync(old,"old");
    utimesSync(old,1,1);
    vi.spyOn(Date,"now").mockReturnValue(Date.now()-1000);
    const d = decoder();
    const outside = join(other,name());
    writeFileSync(outside,"other");
    linkSync(outside,join(dir,name()));
    writeFileSync(join(dir,"user.png"),"user");
    writeFileSync(join(dir,name()),"new");
    expect(d.parse({type:"turn.completed"}).filter(e=>e.kind==="generated_image"))
      .toEqual([{kind:"generated_image",data:Buffer.from("new").toString("base64")}]);
  } finally { rmSync(home,{recursive:true,force:true}); }
});
