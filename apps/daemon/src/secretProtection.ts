import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";

// Binary pipes only. The command, environment and any errors must never contain user keys.
const header = `
$ErrorActionPreference = 'Stop'
$null = [System.Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')
$stream = [System.IO.MemoryStream]::new()
[Console]::OpenStandardInput().CopyTo($stream)
$raw = $stream.ToArray()
$entropy = [byte[]]::new(32)
$data = [byte[]]::new($raw.Length - 32)
[Array]::Copy($raw, 0, $entropy, 0, 32)
[Array]::Copy($raw, 32, $data, 0, $data.Length)
$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
`;
const protect = `
$result = [System.Security.Cryptography.ProtectedData]::Protect($data, $entropy, $scope)
$check = [System.Security.Cryptography.ProtectedData]::Unprotect($result, $entropy, $scope)
if ($check.Length -ne $data.Length) { exit 1 }
for ($i = 0; $i -lt $data.Length; $i++) { if ($data[$i] -ne $check[$i]) { exit 1 } }
`;
const unprotect = `
$result = [System.Security.Cryptography.ProtectedData]::Unprotect($data, $entropy, $scope)
`;
const output = "[Console]::OpenStandardOutput().Write($result, 0, $result.Length)";

function transform(id:string, origin:string, data:Buffer, action:"protect"|"unprotect") {
  const failure = new Error("无法使用当前 Windows 账户保护或读取密钥，请检查系统设置。");
  const root = process.env.SystemRoot;
  if (process.platform !== "win32" || !root || !/^[A-Za-z]:[\\/]/.test(root)) throw failure;
  const system = join(root,"System32");
  const shell = join(system,"WindowsPowerShell","v1.0");
  const entropy = createHash("sha256").update(JSON.stringify(["myai-api-key-v1",id,origin])).digest();
  const input = Buffer.concat([entropy,data]);
  const { USERPROFILE, LOCALAPPDATA, APPDATA, TEMP, TMP } = process.env;
  try {
    const result = spawnSync(join(shell,"powershell.exe"),[
      "-NoLogo","-NoProfile","-NonInteractive","-Command",header + (action === "protect" ? protect : unprotect) + output,
    ],{
      cwd:system, windowsHide:true, timeout:8000, maxBuffer:1024 * 1024, input,
      env:{ SystemRoot:root, WINDIR:root, Path:system + ";" + shell, USERPROFILE, LOCALAPPDATA, APPDATA, TEMP, TMP },
    });
    if (result.error || result.status !== 0 || !result.stdout?.length) throw failure;
    return result.stdout;
  } catch { throw failure; }
  finally { input.fill(0); data.fill(0); }
}

export function protectKey(id:string, origin:string, key:string) {
  return transform(id,origin,Buffer.from(key,"utf8"),"protect").toString("base64");
}

export function unprotectKey(id:string, origin:string, cipher:string) {
  const invalid = new Error("无法读取已保护的密钥");
  if (!cipher || cipher.length > 65536) throw invalid;
  const blob = Buffer.from(cipher,"base64");
  if (blob.toString("base64") !== cipher) throw invalid;
  const plain = transform(id,origin,blob,"unprotect");
  try {
    const key = plain.toString("utf8");
    if (!/^[!-~]{1,8192}$/.test(key)) throw invalid;
    return key;
  } finally { plain.fill(0); }
}
