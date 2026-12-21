import type { PhoneView } from "@myai/shared/phone";

// Defense in depth for free text, never used to decide access. Handwritten
// text can still be sensitive. Keep sharing opt-in and project a small DTO.
export function clean(text:string) {
  return text.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*/gi,"[已隐藏]")
    .replace(/\b(?:https?|file):\/\/[^\s<>"，。；]+/gi,"[链接]")
    .replace(/(?:\b[a-z]:[\\/]|\\\\|\/(?:Users|home|root|var|tmp|etc)\/)[^\r\n<>"|?*，。；)）]+/gi,"[路径]")
    .replace(/(?:\b(?:bearer|token|password|secret|api[_ -]?key|authorization)\b|密码|密钥|令牌)[\s:：=]+[\w.+/=-]+/gi,"[已隐藏]")
    .replace(/(?:sk-|gh[pousr]_|github_pat_|AIza)[\w-]{12,}|[a-zA-Z0-9_-]{40,}/g,"[已隐藏]");
}
export function folderBasename(rootPath:string|null|undefined):string|undefined {
  if(!rootPath) return undefined;
  const leaf=rootPath.trim().split(/[\\/]+/).filter(Boolean).at(-1);
  if(!leaf || /^[A-Za-z]:$/.test(leaf)) return undefined;
  const safe=clean(leaf).trim();
  return safe && safe!=="[路径]" && safe!=="[已隐藏]" ? safe : undefined;
}
export function protectText(view:PhoneView):PhoneView {
  return {...view,title:clean(view.title),goal:clean(view.goal),
    ...(view.folder ? {folder:clean(view.folder)} : {}),
    ...(view.works ? {works:view.works.map(w=>({...w,title:clean(w.title),...(w.folder?{folder:clean(w.folder)}:{})}))} : {}),
    ...(view.launch ? {launch:{...view.launch,
      members:view.launch.members.map(m=>({...m,name:clean(m.name)})),
      steps:view.launch.steps.map(s=>({...s,title:clean(s.title)}))}} : {}),
    ...(view.solo_rooms ? {solo_rooms:view.solo_rooms.map(r=>({...r,name:clean(r.name),
      events:r.events.map(e=>({...e,text:clean(e.text)}))}))} : {}),
    steps:view.steps.map(s=>({...s,title:clean(s.title),criteria:clean(s.criteria),
      delivery:s.delivery?.map(item=>({...item,text:clean(item.text)}))})),
    members:view.members.map(m=>({...m,name:clean(m.name),quota:m.quota.map(clean)})),
    events:view.events.map(e=>({...e,text:clean(e.text)})),
    requests:view.requests.map(r=>({...r,title:clean(r.title),detail:clean(r.detail)}))};
}
