import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { KeyStorageHint } from "../src/components/KeyStorageHint.tsx";
import { I18nProvider } from "../src/lib/i18n.tsx";
import type { AuthInfo } from "../src/lib/api.ts";

function render(auth: Partial<AuthInfo>, lang:"zh-CN"|"en" = "zh-CN") {
  return renderToStaticMarkup(<I18nProvider lang={lang}><KeyStorageHint auth={{
    kind:"api_key", configured:true, source:"secret", masked_hint:"MASKED_VALUE", can_protect:true, ...auth,
  }} /></I18nProvider>);
}

it("describes actual storage, explicit migration and rollback in both languages",() => {
  expect(render({storage:"plain"})).toContain("这条旧密钥仍以明文保存");
  expect(render({storage:"plain"})).toContain("旧版无法读取新格式");
  expect(render({storage:"plain",can_protect:false},"en")).toContain("in plain text");
  expect(render({storage:"dpapi"})).toContain("已用当前 Windows 账户保护");
  expect(render({storage:"dpapi"})).not.toContain("MASKED_VALUE");
  expect(render({storage:"locked",configured:false})).toContain("无法解锁");
  expect(render({storage:"locked",configured:false},"en")).toContain("Cannot unlock");
  expect(render({source:"env"})).toContain("环境变量");
  expect(render({source:"none",can_protect:false})).toContain("此系统会以明文保存密钥");
});
