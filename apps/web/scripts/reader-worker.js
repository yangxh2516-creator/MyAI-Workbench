// Only the public, immutable shell is available offline. Session checks and
// every API response bypass this worker, including failed network requests.
const namePrefix="myai-reader-shell-";
const cacheName=namePrefix+"__SHELL_ID__";
const paths=["/","/reader.js","/reader.css","/reader.webmanifest","/icon-192.png","/icon-512.png","/apple-touch-icon.png"];
self.addEventListener("install",event=>event.waitUntil((async()=>{
  const cache=await caches.open(cacheName);
  await Promise.all(paths.map(async path=>{
    const response=await fetch(path,{credentials:"omit",cache:"no-store",redirect:"error"});
    if(!response.ok || response.headers.get("X-MyAI-Shell")!=="1") throw Error("Unexpected reader shell");
    await cache.put(path,response);
  }));
  await self.skipWaiting();
})()));
self.addEventListener("activate",event=>event.waitUntil((async()=>{
  const old=(await caches.keys()).filter(key=>key.startsWith(namePrefix)&&key!==cacheName);
  await Promise.all(old.map(key=>caches.delete(key)));
  await self.clients.claim();
})()));
self.addEventListener("fetch",event=>{
  const req=event.request;
  if(req.method!=="GET")return;
  const url=new URL(req.url);
  if(url.origin!==self.location.origin || url.search || !paths.includes(url.pathname))return;
  event.respondWith(fetch(req).catch(async()=>{
    const fallback=await (await caches.open(cacheName)).match(url.pathname);
    return fallback??Response.error();
  }));
});
