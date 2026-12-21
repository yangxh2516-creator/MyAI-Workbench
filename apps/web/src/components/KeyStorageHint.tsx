import type { AuthInfo } from "../lib/api.ts";
import { useT } from "../lib/i18n.tsx";

export function KeyStorageHint({auth}:{auth:AuthInfo}) {
  const t = useT();
  const warn = auth.storage === "locked" || auth.storage === "plain" || auth.can_protect === false;
  const hint = auth.storage === "locked" ? t.keyStorageLocked
    : auth.storage === "dpapi" ? t.keyStorageProtected
    : auth.can_protect === false ? t.keyStoragePlain
    : auth.can_protect !== true ? t.keyStorageHelp
    : auth.storage === "plain" ? t.keyStorageLegacy : t.keyStorageWindows;
  return <div className="space-y-1 text-[11.5px] leading-relaxed">
    <p className="text-[var(--text-muted)]">{t.loginGuideApiKey}</p>
    <p className="text-[var(--text-secondary)]">
      {auth.source === "secret" ? t.keySourceSecret : auth.source === "env" ? t.keySourceEnv : t.keySourceNone}
    </p>
    <p className={warn ? "text-[var(--status-warn)]" : "text-[var(--text-muted)]"}>{hint}</p>
  </div>;
}
