import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { launchDaemon } from "../dist/daemon.js";

if (process.platform !== "darwin") throw new Error("Build the macOS distribution on macOS.");
const exec = promisify(execFile);
const desktop = resolve(import.meta.dirname, "..");
const workspace = resolve(desktop, "../..");
const require = createRequire(import.meta.url);
const electronBin = require("electron");
const electronApp = resolve(dirname(electronBin), "../..");
const release = join(workspace, "release");
await mkdir(release, { recursive: true });
const stage = await mkdtemp(join(release, ".desktop-mac-"));
const bundleDir = join(stage, "MyAI");
const appBundle = join(bundleDir, "MyAI.app");
const app = join(appBundle, "Contents", "Resources", "app");
const exe = join(appBundle, "Contents", "MacOS", "MyAI");
const archive = `MyAI-darwin-${process.arch}.zip`;

async function smoke() {
  const profile = join(stage, "test-profile");
  await mkdir(profile);
  const probe = createServer();
  await new Promise((ok, fail) => probe.once("error", fail).listen(0, "127.0.0.1", ok));
  const { port } = probe.address();
  await new Promise((ok, fail) => probe.close((err) => (err ? fail(err) : ok())));
  const config = join(profile, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      dataDir: profile,
      server: { host: "127.0.0.1", port },
      agents: { local: { label: "Smoke", driver: "openai-api", transport: { kind: "api", baseUrl: "http://127.0.0.1:11434/v1" } } },
    }),
  );
  const child = launchDaemon(exe, app, config);
  try {
    const { origin, token } = await child.ready;
    const page = await fetch(origin);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /id="root"/);
    assert.equal((await fetch(origin + "/api/config/settings")).status, 401);
    const settings = await fetch(origin + "/api/config/settings", { headers: { "X-MyAI-Token": token } });
    assert.equal((await settings.json()).uiLanguage, "zh-CN");
    const headers = { "X-MyAI-Token": token, "Content-Type": "application/json" };
    const work = await fetch(origin + "/api/works", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "Review smoke", members: ["local"] }),
    });
    assert.equal(work.status, 200);
    const reviewUrl = origin + "/api/works/" + (await work.json()).id + "/reviews";
    assert.equal((await fetch(reviewUrl)).status, 401);
    const reviews = await fetch(reviewUrl, { headers });
    assert.equal(reviews.status, 200);
    assert.deepEqual(await reviews.json(), { current_head: null, reviews: [], pending_decisions: [] });
  } finally {
    await child.stop();
  }
  const lock = new DatabaseSync(join(profile, "daemon-lock.sqlite"));
  try {
    lock.exec("BEGIN EXCLUSIVE; ROLLBACK");
  } finally {
    lock.close();
  }
}

try {
  await mkdir(bundleDir, { recursive: true });
  await cp(electronApp, appBundle, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (p) => basename(p) !== "default_app.asar",
  });
  await mkdir(app, { recursive: true });
  for (const name of ["LICENSE", "README.md", "SECURITY.md"]) {
    await cp(join(workspace, name), join(bundleDir, name === "LICENSE" ? "LICENSE-MyAI.txt" : name));
  }
  const { name, productName, version, type, main } = JSON.parse(await readFile(join(desktop, "package.json"), "utf8"));
  await writeFile(join(app, "package.json"), JSON.stringify({ name, productName, version, type, main }));
  await cp(join(desktop, "dist"), join(app, "dist"), { recursive: true });
  const daemon = join(workspace, "apps", "daemon");
  const packagedDaemon = join(app, "apps", "daemon");
  await mkdir(packagedDaemon, { recursive: true });
  await cp(join(daemon, "dist"), join(packagedDaemon, "dist"), { recursive: true });
  await cp(join(daemon, "package.json"), join(packagedDaemon, "package.json"));
  await cp(join(workspace, "apps", "web", "dist"), join(app, "apps", "web", "dist"), { recursive: true });
  const shared = join(workspace, "packages", "shared");
  const packagedShared = join(app, "node_modules", "@myai", "shared");
  await mkdir(packagedShared, { recursive: true });
  await cp(join(shared, "dist"), join(packagedShared, "dist"), { recursive: true });
  await cp(join(shared, "package.json"), join(packagedShared, "package.json"));
  for (const dependency of ["ws", "zod", "yaml", "unpdf"]) {
    const src = await realpath(join(daemon, "node_modules", dependency));
    await cp(src, join(app, "node_modules", dependency), {
      recursive: true,
      filter: (p) => basename(p) !== "node_modules",
    });
  }

  // Rename main executable so Electron detects app.isPackaged === true on macOS,
  // update Info.plist display metadata, and re-sign ad-hoc so Apple Silicon runs cleanly.
  await rename(join(appBundle, "Contents", "MacOS", "Electron"), exe);
  const plistPath = join(appBundle, "Contents", "Info.plist");
  for (const [key, val] of [
    ["CFBundleExecutable", "MyAI"],
    ["CFBundleDisplayName", productName || "MyAI"],
    ["CFBundleName", productName || "MyAI"],
    ["CFBundleIdentifier", "dev.myai.desktop"],
    ["CFBundleShortVersionString", version || "0.1.0"],
  ]) {
    await exec("plutil", ["-replace", key, "-string", val, plistPath]);
  }
  await exec("codesign", ["--force", "--deep", "--sign", "-", appBundle]);

  await smoke();
  await exec("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", bundleDir, join(stage, archive)]);
  await rename(join(stage, archive), join(release, archive));
  console.log("Verified packaged macOS daemon, Web UI, settings and lock release:", join(release, archive));
} finally {
  await rm(stage, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
}
