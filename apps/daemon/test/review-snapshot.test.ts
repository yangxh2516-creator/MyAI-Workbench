import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { matchesDelivery, type ReviewGit } from "../src/orchestrator/review-snapshot.ts";

it("checks a separate checkout without the private snapshot objects or changes to its index",async()=>{
  const temp=await mkdtemp(join(tmpdir(),"review-clone-"));
  const source=join(temp,"source"), reviewer=join(temp,"reviewer");
  const exec=promisify(execFile);
  const git=(cwd:string):ReviewGit=>async(args,index,input)=>{
    const child=exec("git",["--no-optional-locks","--literal-pathspecs",...args],{
      cwd,encoding:"utf8",env:{...process.env,...(index && {GIT_INDEX_FILE:index})}
    });
    child.child.stdin?.end(input);
    return (await child).stdout;
  };
  try {
    await mkdir(join(source,"project"),{recursive:true});
    await writeFile(join(source,"project","removed"),"before\n");
    await git(source)(["init","-q"]);
    await git(source)(["add","."]);
    const commit=["-c","user.name=Test","-c","user.email=test@localhost","commit","-qm"];
    await git(source)([...commit,"base"]);
    await git(temp)(["clone","-q","--no-local",source,reviewer]);
    for(const dir of [source,reviewer]) {
      await rm(join(dir,"project","removed"));
      await writeFile(join(dir,"project","[new] file"),"delivered\n");
    }
    await git(source)(["add","-A"]);
    await git(source)([...commit,"snapshot"]);
    const target_ref=(await git(source)(["rev-parse","HEAD"])).trim();
    await expect(git(reviewer)(["cat-file","-e",target_ref])).rejects.toThrow();
    const realIndex=join(reviewer,".git","index"), original=await readFile(realIndex);
    const match=()=>matchesDelivery({target_ref,changed_files_json:JSON.stringify(["removed","[new] file"])},
      git(join(source,"project")),git(join(reviewer,"project")),async check=>{
        const dir=await mkdtemp(join(temp,"index-"));
        return check(join(dir,"index"));
      });
    expect(await match()).toBe(true);
    await writeFile(join(reviewer,"project","removed"),"restored\n");
    expect(await match()).toBe(false);
    await rm(join(reviewer,"project","removed"));
    await writeFile(join(reviewer,"project","[new] file"),"different\n");
    await expect(match()).resolves.toBe(false);
    expect(await readFile(realIndex)).toEqual(original);
  } finally { await rm(temp,{recursive:true,force:true}); }
});
