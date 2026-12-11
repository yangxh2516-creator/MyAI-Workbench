import type { Review } from "@myai/shared/contracts";
import { reviewBaseHead } from "@myai/shared/contracts";

export type ReviewGit = (args:string[], index?:string, input?:string)=>Promise<string>;
export type PrivateIndex = (check:(index:string)=>Promise<boolean>)=>Promise<boolean>;

function batches(paths:string[]) {
  // Stay below the Windows command-line limit, including quoting and the Git flags.
  const groups:string[][]=[];
  let group:string[]=[], length=0;
  for (const path of paths) {
    if (path.split("/").some(part=>!part || part==="." || part===".." || part.toLowerCase()===".git") || /[\\\0]/.test(path))
      throw new Error("无法核验快照路径");
    if (length+path.length>8000 && group.length) { groups.push(group); group=[]; length=0; }
    group.push(path); length+=path.length+3;
  }
  if (group.length) groups.push(group);
  return groups;
}

// A Git index without cached stat data forces Git to compare the worktree's
// contents, file modes and symlinks to the supplied blob IDs. The reviewer
// needs the base commit, but not the daemon's private snapshot objects.
export async function matchesDelivery(r:Pick<Review,"target_ref"|"changed_files_json">, source:ReviewGit, worktree:ReviewGit, withIndex:PrivateIndex) {
  if (!r.target_ref || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(r.target_ref)) throw new Error("无效快照引用");
  const paths=new Set<string>(JSON.parse(r.changed_files_json));
  const groups=paths.size ? batches([...paths]) : [["."]];
  const prefix=(await worktree(["rev-parse","--show-prefix"])).replace(/\r?\n$/,"");
  const entries=new Map<string,string>();
  for (const group of groups) {
    const tree=await source(["ls-tree","-rz",r.target_ref,"--",...group]);
    for (const item of tree.split("\0").filter(Boolean)) {
      const tab=item.indexOf("\t");
      const name=item.slice(tab+1);
      if (paths.size && !paths.has(name)) continue;
      const meta=/^([0-7]{6}) (blob|commit) ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(item.slice(0,tab));
      if (!meta || tab<0) throw new Error("无法读取快照树");
      entries.set(name,meta[1]+" "+meta[3]+"\t"+prefix+name+"\0");
    }
  }
  return withIndex(async index=>{
    await worktree(["update-index","--info-only","-z","--index-info"],index,[...entries.values()].join(""));
    try { await worktree(["update-index","--really-refresh"],index); }
    catch (err) { if ((err as {code?:number}).code===1) return false; throw err; }
    // A deleted path has no entry to refresh. Check for its reappearance,
    // even if the real index or an ignore rule now conceals it.
    for (const group of groups) {
      const extra=await worktree(["ls-files","--others",...(!paths.size ? ["--exclude-standard"]:[]),"-z","--",...group],index);
      if (extra) return false;
    }
    return true;
  });
}

export const isSnapshotTarget=(r:Review)=>r.target_ref!==reviewBaseHead(r);
