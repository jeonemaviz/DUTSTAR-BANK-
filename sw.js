const CACHE="dutstar-shell-v15-avatar-save-no-validation";
const SHELL=["/","/app.js","/Style.css","/manifest.json","/pwa-icon.svg","/dutstar-logo.svg","/dutstar-hero.svg"];
self.addEventListener("install",event=>{event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(SHELL)).then(()=>self.skipWaiting()))});
self.addEventListener("activate",event=>{event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(key=>key!==CACHE).map(key=>caches.delete(key)))).then(()=>self.clients.claim()))});
self.addEventListener("fetch",event=>{const req=event.request;if(req.method!=="GET")return;const url=new URL(req.url);if(url.origin!==self.location.origin||url.pathname.startsWith("/api/")||url.pathname==="/app-version")return;if(url.pathname==="/dutstar-hero.svg"){event.respondWith(caches.open(CACHE).then(async cache=>{const cached=await cache.match(req);const refresh=fetch(req,{cache:"no-store"}).then(res=>{if(res.ok)cache.put(req,res.clone());return res}).catch(()=>null);if(cached){event.waitUntil(refresh);return cached}return (await refresh)||Response.error()}));return}if(req.mode==="navigate"){event.respondWith(fetch(req,{cache:"no-store"}).then(res=>{if(res.ok){const copy=res.clone();caches.open(CACHE).then(cache=>cache.put("/",copy))}return res}).catch(()=>caches.match(req).then(cached=>cached||caches.match("/"))));return}if(SHELL.includes(url.pathname)){event.respondWith(fetch(req,{cache:"no-store"}).then(res=>{if(res.ok){const copy=res.clone();caches.open(CACHE).then(cache=>cache.put(req,copy))}return res}).catch(()=>caches.match(req)));}});
self.addEventListener("push",event=>{
 let data={};try{data=event.data?event.data.json():{}}catch{data={body:event.data?.text()||""}}
 const page=["Support","Mailbox","Notifications"].includes(data.page)?data.page:"Support";
 event.waitUntil(self.registration.showNotification(data.title||"DUTSTAR BANK alert",{
  body:data.body||"You have a new administrator update.",
  icon:"/pwa-icon.svg",badge:"/pwa-icon.svg",
  tag:data.tag||("dutstar-"+page.toLowerCase()),
  renotify:true,
  data:{page,url:"/?dutstarPush="+encodeURIComponent(page)}
 }));
});
self.addEventListener("notificationclick",event=>{
 event.notification.close();
 const page=event.notification.data?.page;
 const url=new URL("/",self.location.origin);
 if(["Support","Mailbox","Notifications"].includes(page))url.searchParams.set("dutstarPush",page);
 event.waitUntil((async()=>{
  const windows=await self.clients.matchAll({type:"window",includeUncontrolled:true});
  for(const client of windows){
   if(new URL(client.url).origin===self.location.origin){
    client.postMessage({type:"DUTSTAR_PUSH_NAVIGATE",page});
    return client.focus();
   }
  }
  return self.clients.openWindow(url.href);
 })());
});
