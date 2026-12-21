// Deliberately independent of the daemon API. This is all the floating
// renderer is allowed to see or request. No workspace identifiers or URLs.
export type IslandMode="off"|"demo"|"live";
export type IslandOptions={mode:IslandMode;motion:boolean;eco:boolean};
export type IslandMember={
  id:string;label:string;status:"idle"|"working"|"waiting"|"done"|"attention";
  percent:number|null;reset:number|null;
  quotaKind?:"claude"|"five_hour"|"week"|"limited";
};
export type IslandWorkSummary={
  token:string;title:string;current:boolean;
  running:number;pending:number;reviews:number;
};
export type IslandActionItem={
  token:string;workToken:string;workTitle:string;
  agentId?:string;agentLabel:string;roomLabel:string;
  kind:"question"|"sensitive"|"review";
  mode?:"suggestion"|"important"|"required";
  scope?:"read"|"write";
  title:string;options?:string[];recommended?:number;allowText?:boolean;
};
export type IslandState=IslandOptions & {
  en:boolean;online:boolean;pending:number;members:IslandMember[];
  reviews?:number;
  picker?:{token:string;title:string;current:boolean}[];
  worksSummary?:IslandWorkSummary[];
  items?:IslandActionItem[];
  busyToken?:string;
  feedback?:string;
  workNumber?:number;
  flow:"relay"|"blind"|"ordinary";from?:string;to?:string;
};
type WorkCommand="works"|"cancelWorks"|{pick:string}|{jump:string}|{answer:{token:string;option?:number;text?:string}};
export type IslandCommand=WorkCommand|"ready"|"open"|"inbox"|"usage"|"tree"|"disable"|"expand"|"collapse"|"start"|"move"|"end";
export type IslandNotice=WorkCommand|"disable"|"inbox"|"usage"|"tree"|"unavailable";
export interface IslandBridge {
  publish:(state:IslandState)=>void;
  onNotice:(handler:(message:IslandNotice)=>void)=>()=>void;
}
export interface IslandPanel {
  send:(action:IslandCommand)=>void;
  listen:(handler:(state:IslandState,expanded:boolean)=>void)=>()=>void;
}
