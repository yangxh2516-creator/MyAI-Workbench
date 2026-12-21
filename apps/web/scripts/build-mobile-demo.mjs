// Bundle only the sample entry. No desktop API, network bridge, or project data.
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const release = resolve(root, "../../release");
const site = join(release, "mobile-demo");
const assets = join(root, "public/mobile");
const result = await build({
  root, configFile: false, logLevel: "error", esbuild: { jsx: "automatic" },
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    write: false, copyPublicDir: false, cssCodeSplit: false, minify: "esbuild",
    rollupOptions: {
      input: resolve(root, "src/mobile/main.tsx"),
      output: { format: "iife", inlineDynamicImports: true },
    },
  },
});
const chunk = result.output.find(item => item.type === "chunk" && item.isEntry);
const css = result.output.find(item => item.type === "asset" && item.fileName.endsWith(".css"));
if (!chunk || !css || chunk.imports.length || chunk.dynamicImports.length ||
    Object.keys(chunk.modules).some(path => /\/src\/lib\/(api|socket)\.ts$/.test(path.replaceAll("\\","/")))) {
  throw new Error("Expected a standalone mobile example with no API client.");
}
const template = await readFile(join(root, "mobile/index.html"), "utf8");
const security = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  "img-src 'self' data:; manifest-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'";
const html = template.replace("<head>", '<head>\n  <meta http-equiv="Content-Security-Policy" content="'+security+'"/>')
  .replaceAll('href="/mobile/', 'href="./')
  .replace("</head>", () => "<style>"+css.source+"</style></head>")
  .replace(/<script type="module" src="[^"]+"><\/script>/, () =>
    "<script>"+chunk.code.replace(/<\/script/gi, "<\\/script")+"</script>");
if (html.includes('type="module"') || !html.includes('<script>')) throw new Error("Unexpected mobile HTML entry");
await mkdir(site, {recursive: true});
await writeFile(join(release, "MyAI-mobile-demo.html"), html.replace(/ *<link [^>]+>\s*/g, "\n"));
await writeFile(join(site, "index.html"), html);
for (const name of ["demo.webmanifest","icon.svg","icon-192.png","icon-512.png","apple-touch-icon.png"]) {
  await copyFile(join(assets, name), join(site, name));
}
console.log("Generated the offline example and mobile-demo site in release/");
