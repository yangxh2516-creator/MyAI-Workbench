// The phone listener has a separate bundle with no desktop API client, bootstrap
// credentials, file viewers or model controls. Keep filenames in sync with gateway.ts.
import {build} from "vite";
import {fileURLToPath} from "node:url";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {mkdir,writeFile,readFile} from "node:fs/promises";
const root=fileURLToPath(new URL("../",import.meta.url));
const out=join(root,"dist/reader");
async function isolated(input){
  const {output}=await build({
    root,configFile:false,logLevel:"error",esbuild:{jsx:"automatic"},
    define:{"process.env.NODE_ENV":JSON.stringify("production")},
    build:{write:false,copyPublicDir:false,cssCodeSplit:false,minify:"esbuild",
      rollupOptions:{input:join(root,input),output:{format:"iife",inlineDynamicImports:true}}},
  });
  const js=output.find(file=>file.type==="chunk" && file.isEntry);
  const css=output.find(file=>file.type==="asset" && file.fileName.endsWith(".css"));
  if(!js || !css || js.imports.length || js.dynamicImports.length ||
    Object.keys(js.modules).some(path=>/\/src\/(?:lib\/(?:api|socket)\.ts|App\.tsx)$/.test(path.replaceAll("\\","/"))))
    throw Error("Expected an isolated renderer");
  return {js,css};
}
const {js,css}=await isolated("src/mobile/reader-entry.tsx");
await mkdir(out,{recursive:true});
await writeFile(join(out,"reader.js"),js.code);
await writeFile(join(out,"reader.css"),css.source);
await writeFile(join(out,"index.html"),`<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#131415"><meta name="apple-mobile-web-app-capable" content="yes">
<link rel="manifest" href="/reader.webmanifest"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="icon" href="/icon-192.png"><link rel="stylesheet" href="/reader.css">
<title>MyAI · 手机工作台</title></head><body><div id="root"></div><script src="/reader.js"></script></body></html>`);
await writeFile(join(out,"reader.webmanifest"),JSON.stringify({
  name:"MyAI 手机工作台",short_name:"MyAI",lang:"zh-CN",start_url:"/",scope:"/",display:"standalone",
  background_color:"#131415",theme_color:"#131415",
  icons:[192,512].map(size=>({src:"/icon-"+size+".png",type:"image/png",sizes:size+"x"+size})),
}));

const worker=await readFile(join(root,"scripts/reader-worker.js"),"utf8");
const digest=createHash("sha256").update(worker).update(js.code).update(css.source)
  .update(await readFile(join(out,"index.html"))).update(await readFile(join(out,"reader.webmanifest"))).digest("hex");
await writeFile(join(out,"reader-worker.js"),worker.replace("__SHELL_ID__",digest));

const island=await isolated("src/island/panel.tsx");
const floating=join(root,"dist/island");
await mkdir(floating,{recursive:true});
await writeFile(join(floating,"panel.js"),island.js.code);
await writeFile(join(floating,"panel.css"),island.css.source);
const html='<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'+
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'; style-src \'self\'; base-uri \'none\'; form-action \'none\'">'+
  '<link rel="stylesheet" href="./panel.css"><title>MyAI</title></head>'+
  '<body class="mi-native"><div id="root"></div><script src="./panel.js"></script></body></html>';
await writeFile(join(floating,"index.html"),html);
