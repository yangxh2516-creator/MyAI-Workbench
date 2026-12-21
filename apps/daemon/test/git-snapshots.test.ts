import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { gitKeyNames, capture, finishSnapshot, isWorkTree, restoreFiles, snapshotDiff } from "../src/orchestrator/git-snapshots.ts";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(),"myai-snapshot-test-")); });
afterEach(async () => { await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}); });

it("recognizes a non-repository and captures an unborn worktree without staging files", async () => {
  expect(await isWorkTree(root)).toBe(false);
  execFileSync("git",["init","-q"],{cwd:root});
  expect(await isWorkTree(root)).toBe(true);
  const file = join(root,"note.txt");
  await writeFile(file,"before");
  const start = await capture(root);
  expect(start.head).toBeNull();
  await writeFile(file,"after");
  const snapshot = await finishSnapshot({root_path:root,run_id:"r",work_id:"w",base_head:null,
    pre_tree_ref:start.ref,post_tree_ref:null,changed_files_json:"[]",diff_summary:"",created_at:0,backup_ref:null});
  expect(JSON.parse(snapshot.changed_files_json)).toEqual(["note.txt"]);
  const preview = await snapshotDiff(snapshot);
  expect(preview).toMatchObject({truncated:false,diff:expect.stringContaining("+after")});
  await writeFile(file,"subsequent");
  expect(await snapshotDiff(snapshot)).toEqual(preview);
  const backup = await capture(root);
  await restoreFiles(snapshot,backup.ref);
  expect(await readFile(file,"utf8")).toBe("before");
  expect(execFileSync("git",["ls-files"],{cwd:root,encoding:"utf8"})).toBe("");
}, 15_000);

it("skips oversized tracked and new files before object creation, preserving the small delta",async () => {
  const git = (...args:string[]) => execFileSync("git",args,{cwd:root,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
  git("init","-q");
  await writeFile(join(root,"tracked"),"base");
  git("add","tracked"); git("-c","user.name=Test","-c","user.email=test@localhost","commit","-qm","base");
  await writeFile(join(root,"tracked"),"pre-existing small edit");
  const start = await capture(root);
  const large = Buffer.alloc(20*1024*1024+1,87);
  await writeFile(join(root,"tracked"),large);
  await writeFile(join(root,"new.bin"),large);
  await writeFile(join(root,"small.txt"),"record me");
  const hash = git("hash-object","--no-filters","tracked");
  const snapshot = await finishSnapshot({root_path:root,run_id:"r",work_id:"w",base_head:start.head,
    pre_tree_ref:start.ref,post_tree_ref:null,changed_files_json:"[]",diff_summary:"",created_at:0,backup_ref:null},start.skipped);
  expect(() => git("cat-file","-e",hash)).toThrow();
  expect(snapshot.diff_summary).toContain("(skipped 2 large files >20 MiB)");
  expect(JSON.parse(snapshot.changed_files_json)).toEqual(["small.txt"]);
  expect((await snapshotDiff(snapshot)).diff).not.toContain("tracked");
  expect(git("show",snapshot.post_tree_ref+":tracked")).toBe("pre-existing small edit");
});

it("strips configured environment names before running a clean filter", async () => {
  const git = (...args:string[]) => execFileSync("git",args,{cwd:root,encoding:"utf8"}).trim();
  git("init","-q");
  await writeFile(join(root,".gitattributes"),"sample filter=check\n");
  await writeFile(join(root,"check.cjs"),'process.stdout.write(process.env.MYAI_TEST_FILTER_FLAG ? "visible" : "absent")');
  git("config","filter.check.clean","node check.cjs");
  await writeFile(join(root,"sample"),"input");
  const previous = process.env.MYAI_TEST_FILTER_FLAG;
  process.env.MYAI_TEST_FILTER_FLAG = "fixture";
  try {
    const {ref} = await gitKeyNames.run(["MYAI_TEST_FILTER_FLAG"],()=>capture(root));
    expect(git("show",ref+":sample")).toBe("absent");
  } finally {
    if (previous === undefined) delete process.env.MYAI_TEST_FILTER_FLAG;
    else process.env.MYAI_TEST_FILTER_FLAG = previous;
  }
});
