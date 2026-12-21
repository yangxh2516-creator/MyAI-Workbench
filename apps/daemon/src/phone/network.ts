import {X509Certificate,createPrivateKey} from "node:crypto";
import {lookup} from "node:dns/promises";
import {readFileSync,statSync} from "node:fs";
import {isIPv4} from "node:net";
import {homedir,networkInterfaces} from "node:os";
import {join,resolve} from "node:path";
import type {PhoneStatus} from "@myai/shared/contracts";

export const phoneTlsDir=resolve(process.env.MYAI_PHONE_TLS_DIR||join(homedir(),".myai","phone-tls"));
export function privateAddress(address:string) {
  if(!isIPv4(address)) return false;
  const [a,b]=address.split(".").map(Number);
  return a===10 || (a===172 && b!>=16 && b!<=31) || (a===192 && b===168) ||
    (a===100 && b!>=64 && b!<=127);
}
export function privateInterfaces():PhoneStatus["addresses"] {
  const addresses=new Map<string,string>();
  for(const [name,items] of Object.entries(networkInterfaces())) {
    for(const item of items??[]) if(!item.internal && privateAddress(item.address)) addresses.set(item.address,name);
  }
  return [...addresses].map(([address,label])=>({address,label}));
}

function pem(dir:string,file:string) {
  const path=join(dir,file);
  if(statSync(path).size>128*1024) throw new Error("certificate size");
  return readFileSync(path,"utf8");
}
export function phoneCertificate(dir:string) {
  let hostname="";
  try {hostname=pem(dir,"hostname.txt").trim().toLowerCase();}
  catch(e) {if((e as NodeJS.ErrnoException).code!=="ENOENT") return {problem:"无法读取 hostname.txt。"};}
  if (hostname && (hostname.length>253 || !hostname.includes(".") || isIPv4(hostname) ||
    !hostname.split(".").every(s=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)))) {
    return {problem:"hostname.txt 只能填写证书对应的完整主机名，不含协议和端口。"};
  }
  try {
    const cert=pem(dir,"cert.pem"), key=pem(dir,"key.pem");
    const leaf=new X509Certificate(cert);
    if(!leaf.checkPrivateKey(createPrivateKey(key))) return {problem:"证书与私钥不匹配。"};
    const now=Date.now();
    if (now<Date.parse(leaf.validFrom) || now>=Date.parse(leaf.validTo)) return {problem:"证书尚未生效或已经到期。"};
    if (hostname && !leaf.checkHost(hostname,{subject:"never"})) return {problem:"主机名与证书不匹配。"};
    return {cert,key,hostname,leaf};
  } catch {
    return {problem:"需先配置手机信任的 HTTPS 证书 cert.pem 和对应的 key.pem。"};
  }
}
export async function endpoint(dir:string,address:string,port:number) {
  const tls=phoneCertificate(dir);
  if(!tls.leaf) throw new Error(tls.problem);
  if(tls.hostname) {
    let ips:string[]=[];
    try {ips=(await lookup(tls.hostname,{family:4,all:true})).map(r=>r.address);} catch { /* fail closed */ }
    if(!ips.length || ips.some(ip=>ip!==address)) throw new Error("私网域名必须只解析到选择的本机地址。");
  } else if(!tls.leaf.checkIP(address)) throw new Error("证书未包含此 IP。若使用私网域名，请在 hostname.txt 填写对应主机名。");
  return {origin:"https://"+(tls.hostname||address)+":"+port,cert:tls.cert,key:tls.key,expires:Date.parse(tls.leaf.validTo)};
}
