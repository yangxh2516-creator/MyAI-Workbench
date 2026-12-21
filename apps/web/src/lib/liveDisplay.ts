import type { LiveDisplay, Run } from "@myai/shared/contracts";
import { appendDisplay, type DisplayEvent } from "@myai/shared/runDisplay";

// Events can arrive while a work's run list is in flight. Keep just that
// interval and replay the part newer than each returned snapshot.
export class LiveDisplayBuffer {
  private work?:string|null;
  private rows = new Map<string,LiveDisplay>();
  private pending?:Map<string,DisplayEvent[]>;

  begin(work:string|null,reset=false) {
    if(reset || work!==this.work) this.rows.clear();
    this.work=work;
    this.pending=new Map();
  }

  push(event:DisplayEvent) {
    if (event.work_id!==this.work) return;
    this.rows.set(event.run_id,appendDisplay(this.rows.get(event.run_id),event));
    if(this.pending) {
      const queue=this.pending.get(event.run_id)??[];
      queue.push(event);
      if(queue.length>4096) queue.splice(0,1024);
      this.pending.set(event.run_id,queue);
    }
  }

  end(id:string) {
    this.rows.delete(id);
    this.pending?.delete(id);
  }

  hydrate(runs:readonly Pick<Run,"work_id"|"room"|"id"|"ended_at"|"status"|"blind_group_id"|"live_display">[],terminal:ReadonlyMap<string,Run["status"]>) {
    for (const run of runs) {
      if (run.work_id!==this.work) continue;
      if (terminal.has(run.id) || run.ended_at!=null) { this.end(run.id); continue; }
      if (!run.live_display || run.status!=="running" || run.blind_group_id) continue;
      let state=run.live_display;
      for(const event of this.pending?.get(run.id)??[]) {
        if(event.room===run.room) state=appendDisplay(state,event);
      }
      if(state.seq >= (this.rows.get(run.id)?.seq??0)) this.rows.set(run.id,state);
    }
    this.pending=undefined;
  }

  view() {
    const text=new Map<string,string>(),progress=new Map<string,string[]>();
    const activities=new Map<string,LiveDisplay["activities"]>(),lastAt=new Map<string,number>();
    const compacting=new Set<string>();
    for(const [id,row] of this.rows) {
      if(row.compacting) compacting.add(id);
      text.set(id,row.text);
      progress.set(id,row.progress);
      activities.set(id,row.activities);
      lastAt.set(id,row.at);
    }
    return {text,progress,activities,lastAt,compacting};
  }
}
