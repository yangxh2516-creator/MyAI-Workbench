import { expect, it } from "vitest";
import { mapPathsInText, requireRemotePath, toRemotePath, toWindowsPath } from "../src/paths.ts";

const win = "C:\\Projects";
const remote = "/mnt/Projects";
const mappings = [{ win, remote }];
it("maps a complete path in both directions", () => {
  const file = win + "\\sub\\a.md";
  expect(toRemotePath(file, mappings)).toBe(remote + "/sub/a.md");
  expect(toWindowsPath(remote + "/sub/a.md", mappings)).toBe(file);
  expect(toWindowsPath(remote, mappings)).toBe(win);
  expect(requireRemotePath(win, mappings)).toBe(remote);
});
it("accepts lowercase drive letters and mixed separators", () => {
  expect(toRemotePath("c:/Projects/sub", mappings)).toBe(remote + "/sub");
  expect(toRemotePath("c:/Projects\\sub/a.md", mappings)).toBe(remote + "/sub/a.md");
});
it.each(["C:\\Projects2\\x", "G:/other", "sub\\x"])("preserves unmapped Windows path %s", path => {
  expect(toRemotePath(path, mappings)).toBe(path);
  expect(() => requireRemotePath(path, mappings)).toThrow(/远端目录.*SSH 路径映射/);
});
it.each([remote + "2/x", remote.toLowerCase() + "/x", "/tmp/other"])("preserves unmapped remote path %s", path => {
  expect(toWindowsPath(path, mappings)).toBe(path);
});
it("rewrites multiple embedded paths without changing surrounding text or unmapped tokens", () => {
  const original = '比较 "C:\\Projects\\目录 A\\a.md"，以及 c:/Projects/sub/b.md；保留 C:\\Projects2\\x。';
  const translated = '比较 "' + remote + '/目录 A/a.md"，以及 ' + remote + '/sub/b.md；保留 C:\\Projects2\\x。';
  expect(mapPathsInText(original, mappings, "toRemote")).toBe(translated);
  expect(mapPathsInText(translated, mappings, "toWindows")).toBe(original.replace("c:/Projects/sub/b.md", win + "\\sub\\b.md"));
  const outside = "https://host" + remote + "/sub /other" + remote + "/file";
  expect(mapPathsInText(outside, mappings, "toWindows")).toBe(outside);
  expect(mapPathsInText(win + "/a," + win + "/b", mappings, "toRemote")).toBe(remote + "/a," + remote + "/b");
});
it("prefers the most specific configured mapping", () => {
  expect(toRemotePath(win + "/sub/a", [...mappings, { win: win + "/sub/", remote: "/special/" }])).toBe("/special/a");
});
