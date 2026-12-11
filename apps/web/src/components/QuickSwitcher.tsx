import { useState } from "react";
import { useT } from "../lib/i18n.tsx";

export interface SwitchTarget { key:string; label:string; action:() => void }

export function QuickSwitcher({items, close}:{items:SwitchTarget[]; close:() => void}) {
  const t = useT();
  const [query,setQuery] = useState("");
  const [index,setIndex] = useState(0);
  const results = items.filter(item => {
    const label = item.label.toLocaleLowerCase();
    let pos = -1;
    for (const char of query.trim().toLocaleLowerCase()) {
      pos = label.indexOf(char,pos + 1);
      if (pos < 0) return false;
    }
    return true;
  });
  const active = Math.min(index,results.length - 1);
  const select = (item:SwitchTarget) => { close(); item.action(); };
  return <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/35 pt-[15vh]" onMouseDown={e => { if (e.target === e.currentTarget) close(); }}>
    <section role="dialog" aria-modal="true" aria-label={t.quickSwitch} className="w-full max-w-md rounded-xl bg-[var(--bg-panel)] p-3 shadow-xl"
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape") { e.preventDefault(); close(); }
        else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          if (results.length) setIndex((active + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length);
        } else if (e.key === "Enter" && results[active] && e.target instanceof HTMLInputElement) {
          e.preventDefault(); select(results[active]);
        }
      }}>
      <input autoFocus aria-label={t.quickSwitch} placeholder={t.quickSwitch} value={query}
        className="w-full rounded border border-[var(--border-strong)] px-3 py-2"
        onChange={e => { setQuery(e.target.value); setIndex(0); }} />
      <div className="mt-2 max-h-[50vh] overflow-auto">
        {results.map((item,i) => <button key={item.key} type="button"
          ref={el => { if (el && i === active) el.scrollIntoView?.({block:"nearest"}); }}
          className={"block w-full rounded px-3 py-1 text-left " + (active === i ? "bg-[var(--bg-active)]" : "")}
          onClick={() => select(item)}>{item.label}</button>)}
        {!results.length && <p>{t.noSwitchMatches}</p>}
      </div>
    </section>
  </div>;
}
