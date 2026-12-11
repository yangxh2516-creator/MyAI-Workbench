import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { agentColors } from "../src/lib/agentTheme.ts";

const tokens = readFileSync(new URL("../src/styles/tokens.css", import.meta.url), "utf8");

function token(name: string, css = tokens) {
  const hex = css.match(new RegExp("--" + name + ": (#[0-9a-f]{6});"))?.[1];
  if (!hex) throw new Error("Missing color token " + name);
  return hex;
}

function luminance(hex: string) {
  const channels = [1, 3, 5].map(start => {
    const value = parseInt(hex.slice(start, start + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
}

it("keeps primary button labels and muted room numbers legible on their surfaces", () => {
  for (const [light, dark] of [
    ["#ffffff", token("accent-primary")],
    ["#ffffff", token("accent-primary-hover")],
    [token("bg-canvas"), token("text-muted")],
  ] as const) {
    expect((luminance(light) + 0.05) / (luminance(dark) + 0.05)).toBeGreaterThanOrEqual(4.5);
  }
});

it("keeps warm ink labels and accent controls readable on dark paper", () => {
  const css = tokens.split(':root[data-theme="dark"] {')[1].split("}")[0];
  for (const label of ["text-primary", "text-secondary", "text-muted", "accent-primary"]) {
    for (const surface of ["bg-canvas", "bg-panel", "bg-sidebar", "bg-card", "bg-hover", "accent-soft"]) {
      expect((luminance(token(label, css)) + 0.05) / (luminance(token(surface, css)) + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
  }
  expect((luminance(token("accent-primary", css)) + 0.05) / (luminance(token("on-primary", css)) + 0.05)).toBeGreaterThanOrEqual(4.5);
});

for (const theme of ["light", "dark"]) {
  for (const accent of ["terracotta", "pine", "cobalt", "ink"]) {
    it(`keeps ${accent} accessible in ${theme} mode`, () => {
      const base = theme === "light" ? ":root" : ':root[data-theme="dark"]';
      const block = (selector: string) => tokens.split(selector + " {")[1].split("}")[0];
      const palette = block(base);
      const accentCss = accent === "terracotta" ? palette : block((theme === "light" ? ":root" : base) + `[data-accent="${accent}"]`);
      for (const name of ["accent-primary", "accent-primary-hover"]) {
        const foreground = luminance(token(name, accentCss));
        for (const color of [token("accent-soft", accentCss), ...["bg-canvas", "bg-sidebar", "bg-hover", "bg-panel", "bg-card", "on-primary"].map(key => token(key, palette))]) {
          const background = luminance(color);
          expect((Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05)).toBeGreaterThanOrEqual(4.5);
        }
      }
    });
  }
}

it("keeps danger solid buttons, user bubbles, and per-AI badges legible in both themes", () => {
  for (const css of [tokens, tokens.split(':root[data-theme="dark"] {')[1].split("}")[0]]) {
    for (const [fgName, bgName] of [
      ["on-primary", "status-err"],
      ["on-primary", "status-warn"],
      ["text-primary", "user-bubble-bg"],
      ["user-avatar-fg", "user-avatar-bg"],
      ["agent-claude", "agent-claude-bg"],
      ["agent-codex", "agent-codex-bg"],
      ["agent-gemini", "agent-gemini-bg"],
      ["agent-deepseek", "agent-deepseek-bg"],
      ["agent-kimi", "agent-kimi-bg"],
    ] as const) {
      const fg = luminance(token(fgName, css));
      const bg = luminance(token(bgName, css));
      expect((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
  }
  const white = luminance("#ffffff");
  for (const id of ["claude", "codex", "gemini", "deepseek", "kimi", "custom-a", "custom-b", "custom-c", "custom-d", "ollama"]) {
    const palette = agentColors(id);
    const bg = luminance(palette.avatarBg);
    expect((Math.max(white, bg) + 0.05) / (Math.min(white, bg) + 0.05)).toBeGreaterThanOrEqual(4.5);
    if (palette.fg.startsWith("#") && palette.bg.startsWith("#")) {
      const fgLum = luminance(palette.fg), bgLum = luminance(palette.bg);
      expect((Math.max(fgLum, bgLum) + 0.05) / (Math.min(fgLum, bgLum) + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
  }
});

it("keeps Markdown code surfaces at 4.5:1 in both themes",() => {
  const source = readFileSync(new URL("../src/lib/markdown.tsx",import.meta.url),"utf8");
  expect(source).not.toMatch(/#(?:f8f9fb|f3f5f8|0f172a)/i);
  for (const css of [tokens,tokens.split(':root[data-theme="dark"] {')[1].split("}")[0]]) {
    for (const [text,surface] of [["text-primary","bg-card"],["text-primary","bg-subtle"],["text-muted","bg-sidebar"]]) {
      const a=luminance(token(text,css)), b=luminance(token(surface,css));
      expect((Math.max(a,b)+0.05)/(Math.min(a,b)+0.05)).toBeGreaterThanOrEqual(4.5);
    }
  }
});
