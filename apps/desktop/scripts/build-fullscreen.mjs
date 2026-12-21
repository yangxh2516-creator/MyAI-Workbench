import {execFileSync} from "node:child_process";
import {join} from "node:path";

if (process.platform === "win32") {
  const csc = join(process.env.SystemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe");
  execFileSync(csc, ["/nologo", "/optimize+", "/out:"+join("dist","MyAI-Fullscreen.exe"), join("src","Fullscreen.cs")],
    {cwd:join(import.meta.dirname, ".."), windowsHide:true, stdio:"inherit"});
}
