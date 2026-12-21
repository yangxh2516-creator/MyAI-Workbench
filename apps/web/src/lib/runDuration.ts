export function duration(ms:number, en:boolean) {
  const sec = Math.max(0,Math.round(ms/1000));
  if (!sec) return en ? "<1s" : "不足 1 秒";
  if (sec < 60) return sec + (en ? "s" : " 秒");
  const m = Math.floor(sec/60);
  if (m>=60) return Math.floor(m/60)+(en?"h ":" 小时 ")+m%60+(en?"m":" 分钟");
  return m+(en?"m":" 分")+(sec%60 ? " "+sec%60+(en?"s":" 秒") : "");
}
