import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { matchesDelivery, isSnapshotTarget, type PrivateIndex, type ReviewGit } from "./review-snapshot.ts";
import { promisify } from "node:util";
import { type ApiRequest, type Review, type Evidence, reviewBaseHead, CheckCommandSchema } from "@myai/shared/contracts";
import type { Config } from "../config.ts";
import { Store, StoreConflict, StoreNotFound } from "../db/store.ts";
import { apiKeyEnvs, childEnv } from "../drivers/spawn.ts";
import { requireRemotePath } from "../paths.ts";
import { checkWorkspace, containsPath } from "../workspace-policy.ts";
import { snapshotDiff } from "./git-snapshots.ts";
import type { Runner } from "./runner.ts";

const execute=promisify(execFile);
const sha=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const gitFlags=["--no-optional-locks","--literal-pathspecs","-c","core.splitIndex=false","-c","core.sparseCheckout=false","-c","core.ignoreStat=false","-c","core.fsmonitor=false","-c","core.hooksPath=/dev/null","-c","color.ui=false"];
const quote=(arg:string)=>"'"+arg.replaceAll("'","'\\''")+"'";
type Environment=Pick<Review,"env_check_status"|"env_check_detail"|"env_checked_head"|"env_worktree_clean">;
const envResult=(status:Environment["env_check_status"],detail:string,head:string|null=null,clean:boolean|null=null):Environment=>
  ({env_check_status:status,env_check_detail:detail,env_checked_head:head,env_worktree_clean:clean});

// Resolve the executable outside the delivery. Windows otherwise searches the working directory first.
async function executable(name:string,root:string) {
  const dirs=(process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
  for (const dir of dirs) {
    const path=join(dir,process.platform==="win32" ? name+".exe":name);
    try {
      const resolved=await realpath(path);
      if (!containsPath(root,resolved) && (await stat(resolved)).isFile()) return resolved;
    } catch { /* Continue searching trusted PATH entries. */ }
  }
  throw new Error("Executable unavailable: "+name);
}

export class Reviews {
  constructor(private config:Config,private store:Store,private runner:Runner) {}
  private options(cwd:string) {
    const env=childEnv(apiKeyEnvs(this.config));
    for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
    return {cwd,env:{...env,LC_ALL:"C",GIT_TERMINAL_PROMPT:"0"},windowsHide:true,timeout:15000,maxBuffer:4*1024*1024};
  }
  private async command(cwd:string,file:string,args:string[],index?:string,input?:string) {
    const opts=this.options(cwd);
    const pending=execute(file,args,{...opts,env:{...opts.env,...(index && {GIT_INDEX_FILE:index})}});
    pending.child.stdin?.on("error",()=>{}); // An early Git/SSH exit is reported by the promise.
    pending.child.stdin?.end(input);
    return (await pending).stdout;
  }
  private localGit(root:string):ReviewGit {
    let binary:Promise<string>|undefined;
    return async(args,index,input)=>this.command(root,await (binary??=executable("git",root)),[...gitFlags,...args],index,input);
  }
  private localIndex:PrivateIndex=async check=>{
    const dir=await mkdtemp(join(tmpdir(),"myai-review-"));
    try { return await check(join(dir,"index")); }
    finally { await rm(dir,{recursive:true,force:true}); }
  };
  private async head(git:ReviewGit) {
    try {
      const head=(await git(["rev-parse","--verify","--quiet","HEAD"])).trim();
      if (!sha.test(head)) throw new Error("Invalid Git HEAD");
      return head;
    } catch (error) {
      if ((error as {code?:number}).code===1 || /not a git repository/i.test(String((error as {stderr?:string}).stderr))) return null;
      throw error;
    }
  }
  async currentHead(work:string) {
    const root=this.store.getWork(work)?.root_path;
    if (!root) return null;
    try { checkWorkspace(root,this.config); return await this.head(this.localGit(root)); }
    catch { return null; }
  }
  private snapshotSource(r:Review,fallback:ReviewGit):ReviewGit {
    if (!isSnapshotTarget(r)) return fallback;
    if (!r.source_run_id) throw new Error("无法定位交付快照");
    const snapshot=this.store.getSnapshot(r.work_id,r.source_run_id);
    if (snapshot.pruned_at!=null || snapshot.post_tree_ref!==r.target_ref || snapshot.base_head!==reviewBaseHead(r))
      throw new Error("交付快照已清理或引用不匹配");
    checkWorkspace(snapshot.root_path,this.config);
    return this.localGit(snapshot.root_path);
  }
  private async inspectTree(r:Review,git:ReviewGit,index:PrivateIndex,source:ReviewGit):Promise<Environment> {
    const head=await this.head(git);
    if (head!==reviewBaseHead(r)) return envResult("waiting_env","HEAD 与目标基准不一致",head);
    if (!head && !isSnapshotTarget(r)) return envResult("verified","已核验非空目录");
    const clean=!(await git(["status","--porcelain","--untracked-files=all"])).trim();
    if (!isSnapshotTarget(r)) return envResult(clean ? "verified":"waiting_env",clean ? "HEAD 匹配，工作区干净":"工作区有未提交改动",head,clean);
    const matches=await matchesDelivery(r,source,git,index);
    return envResult(matches ? "verified":"waiting_env",matches ? "已核验未提交交付快照 · 基准 HEAD "+(head?.slice(0,7) ?? "unborn") :
      "当前工作树已偏离交付快照",head,clean);
  }
  private async inspect(r:Review):Promise<Environment> {
    const root=this.store.getWork(r.work_id)?.root_path;
    const origin=JSON.parse(r.history_json)[0];
    if(!origin||typeof origin!=="object"||origin.action!=="create")
      return envResult("waiting_env","缺少复核创建记录，请从原交付重新发起复核");
    if (!root) return origin.root || r.target_ref ? envResult("waiting_env","工作目录未绑定") : envResult("unverified","纯讨论工作");
    try {
      checkWorkspace(root,this.config);
      const agent=this.config.agents[r.reviewer_agent_id];
      if (!agent || !this.store.getWork(r.work_id)?.members.includes(r.reviewer_agent_id) || agent.enabled===false)
        throw new Error("复核引擎不可用");
      if (agent.transport.kind==="api" && agent.allowWorkspaceFiles===false) throw new Error("引擎工作区访问已关闭");
      const local=await realpath(root);
      const entries=await readdir(local);
      if (!entries.length) throw new Error("目录为空");
      const hostGit=this.localGit(local);
      const source=this.snapshotSource(r,hostGit);
      const host=await this.inspectTree(r,hostGit,this.localIndex,source);
      if (host.env_check_status==="waiting_env") return host;
      if (agent.transport.kind!=="ssh") {
        if (!r.target_ref && origin.root!==root) throw new Error("非 Git 工作目录已变化");
        return host;
      }
      const target=agent.transport.target, remote=requireRemotePath(root,agent.pathMap ?? []);
      const ssh=await executable("ssh",local);
      const control=(args:string[],input?:string)=>this.command(local,ssh,["-T","-o","BatchMode=yes","-o","StrictHostKeyChecking=yes","-o","ConnectTimeout=5","--",target,args.map(quote).join(" ")],undefined,input);
      if (!(await control(["find",remote,"-mindepth","1","-maxdepth","1","-print","-quit"])).trim()) throw new Error("远端目录为空");
      const git:ReviewGit=(args,index,input)=>control([...(index ? ["env","GIT_INDEX_FILE="+index]:[]),"git","-C",remote,...gitFlags,...args],input);
      const privateIndex:PrivateIndex=async check=>{
        const dir=(await control(["mktemp","-d","/tmp/myai-review.XXXXXXXXXX"])).trim();
        if (!/^\/tmp\/myai-review\.[a-zA-Z0-9]{10}$/.test(dir)) throw new Error("无效的远端临时目录");
        try { return await check(dir+"/index"); }
        finally {
          await control(["rm","-f","--",dir+"/index",dir+"/index.lock"]);
          await control(["rmdir","--",dir]);
        }
      };
      return await this.inspectTree(r,git,privateIndex,source);
    } catch(error) {
      return envResult("waiting_env",String(error instanceof Error ? error.message : error).slice(0,500));
    }
  }
  async create(input:ApiRequest<"createReview">) {
    const work=this.store.getWork(input.work_id)!;
    const msg=input.source_msg_id ? this.store.getMessage(work.id,input.source_msg_id):null;
    if (msg && msg.sender_kind!=="agent") throw new Error("请选择 AI 交付消息");
    if (input.source_run_id && msg && msg.run_id!==input.source_run_id) throw new Error("消息与运行不匹配");
    const runId=input.source_run_id ?? msg?.run_id ?? null;
    this.store.assertBlindPublished(work.id, runId);
    const run=runId ? this.store.getRun(runId):null;
    if (runId && run?.work_id!==work.id) throw new StoreNotFound("交付运行不存在");
    if (msg && run && msg.sender_id!==run.agent_id) throw new Error("交付执行者不匹配");
    const author=run?.agent_id ?? msg?.sender_id ?? null;
    const reviewer=input.reviewer_agent_id;
    if (reviewer===author) throw new Error("执行者不能复核自己的交付");
    const agent=this.config.agents[reviewer];
    if (!agent || agent.enabled===false || !work.members.includes(reviewer)) throw new Error("复核引擎不可用");
    this.runner.assertSourceVisibleForAgent(work.id, reviewer, reviewer, msg?.id, runId);
    const snapshot=runId ? this.store.listSnapshots(work.id).find(s=>s.run_id===runId):undefined;
    if (snapshot && !snapshot.post_tree_ref) throw new StoreConflict("交付快照尚未完成");
    if (snapshot && input.target_ref && input.target_ref!==snapshot.post_tree_ref) throw new Error("目标提交与交付快照不匹配");
    const currentHead=await this.currentHead(work.id);
    const target=snapshot?.post_tree_ref ?? input.target_ref ?? currentHead;
    const base=snapshot && target!==currentHead ? snapshot.base_head : target;
    const now=Date.now();
    const r:Review={id:randomUUID(),work_id:work.id,source_run_id:runId,source_msg_id:msg?.id ?? null,author_agent_id:author,
      reviewer_agent_id:reviewer,review_run_id:null,focus_notes:input.focus_notes ?? "",target_ref:target,target_base_head:base,
      changed_files_json:snapshot?.changed_files_json ?? "[]",...envResult("unverified",""),verdict:"pending",verdict_summary:"",
      same_vendor_warning:!!author && this.config.agents[author]?.driver===agent.driver,evidence_json:"[]",
      history_json:JSON.stringify([{action:"create",at:now,root:work.root_path,source_room:msg?.room ?? run?.room,requested_check:input.system_check_command}]),
      retract_reason:null,retracted_by:null,retracted_at:null,created_at:now,updated_at:now};
    this.store.saveReview(r);
    return this.launch(r);
  }
  async retry(work:string,id:string) {
    const r=this.store.review(work,id);
    const prior=r.review_run_id && this.store.getRun(r.review_run_id);
    if(prior)this.store.requireChecked(prior);
    const unfinished=r.verdict==="pending" && prior && prior.ended_at!==null;
    if (!unfinished && !["waiting_env","needs_reconfirm"].includes(r.verdict)) throw new StoreConflict("当前状态无法重试");
    return this.launch(r);
  }
  private async launch(r:Review) {
    const env=await this.inspect(r);
    let diff="";
    const snapshot=r.source_run_id && this.store.listSnapshots(r.work_id).find(s=>s.run_id===r.source_run_id);
    if (snapshot && env.env_check_status==="verified") {
      try {
        checkWorkspace(snapshot.root_path,this.config);
        const preview=await snapshotDiff(snapshot);
        diff=preview.diff+(preview.truncated ? "\n[Diff truncated]" : "");
      } catch { Object.assign(env,envResult("waiting_env","交付 Diff 不可用")); }
    }
    const current=this.store.review(r.work_id,r.id);
    if (current.updated_at!==r.updated_at) throw new StoreConflict("复核单已变化");
    if (env.env_check_status==="waiting_env") return this.store.revise(r,{...env,verdict:"waiting_env"},"environment");
    this.runner.assertSourceVisibleForAgent(r.work_id, r.reviewer_agent_id, r.reviewer_agent_id, r.source_msg_id, r.source_run_id);
    const source=r.source_msg_id ? this.store.getMessage(r.work_id,r.source_msg_id).content_md : "";
    const available:Evidence[]=JSON.parse(r.evidence_json);
    const evidenceList=available.filter(e=>e.status==="valid").slice(-32).map(e=>({id:e.id,provenance:e.provenance,label:e.label.slice(0,240),exit_code:e.exit_code,sha256:e.output_sha256}));
    // Preserve the leading sentinel matched by the orphan-fork privacy migration.
    const prompt=["以只读模式独立复核交付。区分实际观测与转述。仅在引用已有成功系统回执 ID 且能支持结论时提交 approved，否则明确待查。summary 中每项结论另起一行写 依据｜支持或反例｜结论｜出处｜方法｜结果｜局限｜下一步。",
      "末尾可附 myai-action JSON：",
      '{"review_verdict":{"verdict":"approved 或 changes_requested","summary":"结论依据","evidence_ids":[]}}',
      "Target: "+(r.target_ref ?? "—"),"Existing evidence (cite IDs you rely on in review_verdict.evidence_ids): "+JSON.stringify(evidenceList),"Files: "+r.changed_files_json,"Focus: "+r.focus_notes,source,diff].join("\n");
    const guard=async()=>{
      const fresh=this.store.review(r.work_id,r.id);
      if (fresh.verdict!=="pending") throw new StoreConflict("复核已变更");
      this.runner.assertSourceVisibleForAgent(fresh.work_id, fresh.reviewer_agent_id, fresh.reviewer_agent_id, fresh.source_msg_id, fresh.source_run_id);
      const check=await this.inspect(fresh);
      if (check.env_check_status==="waiting_env") {
        const latest=this.store.review(r.work_id,r.id);
        if (latest.verdict==="pending" && latest.review_run_id===fresh.review_run_id)
          this.store.revise(latest,{...check,verdict:"waiting_env"},"environment");
        throw new StoreConflict(check.env_check_detail);
      }
      if (this.store.review(r.work_id,r.id).verdict!=="pending") throw new StoreConflict("复核已变更");
    };
    try { return this.store.transaction(()=>{
      // A user may reopen a recovery check while the environment is inspected.
      const prior=r.review_run_id&&this.store.getRun(r.review_run_id);
      if(prior)this.store.requireChecked(prior);
      const sourceHashes = this.store.sourceFactHashes(r.work_id, r.source_msg_id, r.source_run_id);
      const msg=this.store.addMessage({work_id:r.work_id,room:r.reviewer_agent_id,sender_kind:"human",sender_id:"human",...(r.source_msg_id ? {quoted_msg_id:r.source_msg_id} : {}),content_md:prompt});
      if (sourceHashes.length) this.store.tagMessageFactHashes(r.work_id, msg.id, sourceHashes);
      const ticket=this.runner.dispatch({work_id:r.work_id,room:r.reviewer_agent_id,agent_id:r.reviewer_agent_id,
        trigger_msg_id:msg.id,access_mode:"read",reviewGuard:guard,origin:{parent:r.source_run_id,relation:"review"}});
      return this.store.revise(r,{...env,review_run_id:ticket.id,verdict:"pending",verdict_summary:""},"dispatch",{run:ticket.id,checked_head:env.env_checked_head,clean:env.env_worktree_clean});
    }); } catch (error) {
      return this.store.revise(r,{...envResult("waiting_env",String(error)),verdict:"waiting_env"},"dispatch_blocked");
    }
  }
  amend(input:ApiRequest<"amendReview">) {
    const r=this.store.review(input.work_id,input.review_id);
    const by="human", now=Date.now();
    const evidence:Evidence[]=JSON.parse(r.evidence_json);
    if(input.action==="regroup"){
      const entry=evidence.find(e=>e.id===input.evidence_id && e.status==="valid" && e.provenance==="reported");
      if(!entry)throw new StoreConflict("找不到可修订的依据");
      entry.source_groups={...entry.source_groups,[input.index]:input.group};
      return this.store.revise(r,{evidence_json:JSON.stringify(evidence)},"regroup",{by,evidence_id:entry.id,index:input.index,group:input.group});
    }
    if (input.action==="report") {
      evidence.push({id:randomUUID(),provenance:"reported",label:input.detail,status:"valid"});
      return this.store.revise(r,{evidence_json:JSON.stringify(evidence)},"report",{by});
    }
    if (input.action==="retract_evidence") {
      const e=evidence.find(e=>e.id===input.evidence_id);
      if (!e || e.status!=="valid") throw new StoreConflict("证据已撤回或不存在");
      Object.assign(e,{status:"retracted",retracted_at:now,retracted_by:by,retract_reason:input.reason});
      const history:{action:string;verdict?:string;depends_on?:string[]}[]=JSON.parse(r.history_json);
      const approval=history.filter(h=>h.verdict==="approved" && ["review_reply","correct"].includes(h.action)).at(-1);
      const depended=r.verdict==="approved" && (approval?.depends_on?.includes(e.id) ?? true);
      return this.store.revise(r,{evidence_json:JSON.stringify(evidence),...(depended && {verdict:"needs_reconfirm",verdict_summary:input.reason})},
        input.action,{by,reason:input.reason,evidence_id:e.id});
    }
    if (r.verdict==="retracted" || r.verdict==="superseded") throw new StoreConflict("复核单已关闭");
    if (input.action==="retract") return this.store.revise(r,{verdict:"retracted",retract_reason:input.reason,retracted_at:now,retracted_by:by},input.action,{by,reason:input.reason});
    if (r.verdict==="pending" && r.review_run_id && this.store.getRun(r.review_run_id)?.ended_at===null) throw new StoreConflict("复核仍在运行");
    if (input.verdict==="approved" && (r.env_check_status==="waiting_env" || !r.review_run_id || !evidence.some(e=>e.status==="valid")))
      throw new StoreConflict("需先完成环境核验并确认有效证据");
    const dependencies=input.evidence_ids ?? evidence.filter(e=>e.status==="valid").map(e=>e.id);
    if (input.verdict==="approved" && (!dependencies.length || !dependencies.every(id=>evidence.some(e=>e.id===id && e.status==="valid"))))
      throw new StoreConflict("无法依据已撤回或不存在的证据放行");
    return this.store.revise(r,{verdict:input.verdict,verdict_summary:input.reason},"correct",{by,reason:input.reason,depends_on:dependencies});
  }
  async check(input:ApiRequest<"runReviewCheck">) {
    const r=this.store.review(input.work_id,input.review_id);
    const root=this.store.getWork(r.work_id)?.root_path;
    if (!root || !input.confirmed) throw new Error("需要确认可信工作目录");
    checkWorkspace(root,this.config);
    const cwd=await realpath(root);
    const command=CheckCommandSchema.parse(input.command);
    const git=this.localGit(cwd);
    const source=this.snapshotSource(r,git);
    const before=await this.inspectTree(r,git,this.localIndex,source);
    if (before.env_check_status!=="verified") throw new StoreConflict(before.env_check_detail);
    const head=before.env_checked_head;
    const status=()=>git(["status","--porcelain","--untracked-files=all","-z"]);
    const initialStatus=before.env_worktree_clean===null ? null : await status();
    const args=command.split(" ");
    if (args[0]==="pnpm" && before.env_worktree_clean===false) throw new StoreConflict("运行类型检查前请确认目标工作树干净");
    let file:string, argv:string[];
    if (args[0]==="git") {
      file=await executable("git",cwd); argv=[...gitFlags,...(args[1]==="diff" ? ["diff","--no-ext-diff","--no-textconv","--stat"]:args.slice(1))];
    } else {
      const cli=await this.pnpmCli(cwd);
      const native=cli.toLowerCase().endsWith(".exe");
      file=native ? cli : process.execPath;
      argv=[...(native ? [] : [cli]),"--fail-if-no-match",...args.slice(1)];
    }
    const started_at=Date.now();
    const opts=this.options(cwd);
    const result=await new Promise<{exit_code:number|null;timed_out:boolean;output_sha256:string}>((resolve,reject)=>{
      const digest=createHash("sha256");
      let timed_out=false;
      const child=execFile(file,argv,{...opts,windowsHide:true,timeout:0,encoding:"buffer",env:{...opts.env,ELECTRON_RUN_AS_NODE:"1"}},error=>{
        clearTimeout(timer);
        if (error && typeof error.code!=="number" && !timed_out) { reject(error); return; }
        resolve({exit_code:timed_out ? null : error?.code as number ?? 0,timed_out,output_sha256:digest.digest("hex")});
      });
      child.stdout?.on("data",chunk=>digest.update(chunk));
      child.stderr?.on("data",chunk=>digest.update(chunk));
      const timer=setTimeout(()=>{timed_out=true;child.kill();},60000);
    });
    const ended_at=Date.now();
    let stable=false;
    try {
      checkWorkspace(cwd,this.config);
      const after=await this.inspectTree(r,git,this.localIndex,source);
      stable=this.store.getWork(r.work_id)?.root_path===root && await realpath(root)===cwd &&
        after.env_check_status==="verified" && after.env_checked_head===head && after.env_worktree_clean===before.env_worktree_clean &&
        (initialStatus===null || await status()===initialStatus);
    } catch { /* Retain the execution record if its workspace disappeared. */ }
    const evidence:Evidence={id:randomUUID(),label:command,provenance:"system_exec",status:"valid",command,commit:head,env:"local: "+cwd,
      detail:JSON.stringify({argv:[file,...argv],clean:before.env_worktree_clean,target_ref:r.target_ref,base_head:reviewBaseHead(r)}),started_at,ended_at,...result,
      ...(!stable && {status:"retracted" as const,retract_reason:"检查期间工作树状态发生变化",retracted_by:"system",retracted_at:Date.now()})};
    const fresh=this.store.review(r.work_id,r.id);
    return this.store.revise(fresh,{evidence_json:JSON.stringify([...JSON.parse(fresh.evidence_json),evidence])},"system_check",{evidence_id:evidence.id});
  }
  private async pnpmCli(root:string) {
    const candidates=[process.env.npm_execpath,...(process.env.PATH ?? "").split(delimiter).filter(isAbsolute)
      .flatMap(dir=>[join(dir,"node_modules","pnpm","bin","pnpm.cjs"),
        ...(process.platform==="win32" ? [join(dir,"pnpm.exe"),join(dir,"node_modules","pnpm","pnpm.exe")]:[])])];
    for (const candidate of candidates) {
      if (!candidate || !/[\\/]pnpm\.(?:m?js|cjs|exe)$/i.test(candidate)) continue;
      try { const file=await realpath(candidate); if (!containsPath(root,file)) {await access(file);return file;} } catch {}
    }
    throw new Error("Trusted pnpm runtime unavailable");
  }
}
