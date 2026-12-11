import { execFileSync } from "node:child_process";

const targetDir = process.argv[2] || process.cwd();
let out = "";
try {
  out = execFileSync("git", ["for-each-ref", "--format=%(refname)", "refs/myai/"], {
    cwd: targetDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
} catch (err) {
  console.error("Failed to inspect Git refs in:", targetDir);
  process.exit(2);
}

const refs = out ? out.split(/\r?\n/).filter(Boolean) : [];
if (refs.length > 0) {
  console.error(`[MyAI Preflight] Found ${refs.length} private snapshot ref(s) under refs/myai/ in ${targetDir}:`);
  for (const ref of refs.slice(0, 10)) console.error("  - " + ref);
  if (refs.length > 10) console.error(`  ... and ${refs.length - 10} more`);
  console.error("Do NOT run `git push --mirror`. Push explicit branches/tags only (e.g., `git push origin main`).");
  process.exit(1);
}

console.log(`[MyAI Preflight] OK: no private refs/myai/ snapshot refs found in ${targetDir}.`);
