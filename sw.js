const CACHE="dutstar-shell-v8";const SHELL=["/","/app.js","/Style.css","/manifest.json","/pwa-icon.svg","/dutstar-logo.svg","/dutstar-hero.svg"];
self.addEventListener("install",event=>{event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(SHELL)).then(()=>self.skipWaiting()))});
self.addEventListener("activate",event=>{event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(key=>key!==CACHE).map(key=>caches.delete(key)))).then(()=>self.clients.claim()))});

self.addEventListener("push",event=>{
 let data={};try{data=event.data?event.data.json():{}}catch{data={body:event.data?.text?.()||""}}
 const page=["Notifications","Admin Dashboard","Support","Mailbox"].includes(data.page)?data.page:"Notifications";
 event.waitUntil(self.registration.showNotification(data.title||"DUTSTAR BANK update",{
  body:data.body||"There is a new update on your DUTSTAR account.",
  icon:"/pwa-icon.svg",
  badge:"/pwa-icon.svg",
  tag:data.tag||"dutstar-update",
  renotify:false,
  data:{page,url:"/?dutstarPush="+encodeURIComponent(page)}
 }));
});
self.addEventListener("notificationclick",event=>{
 event.notification.close();
 const page=["Notifications","Admin Dashboard","Support","Mailbox"].includes(event.notification.data?.page)?event.notification.data.page:"Notifications";
 const url=new URL("/",self.location.origin);url.searchParams.set("dutstarPush",page);
 event.waitUntil(self.clients.matchAll({type:"window",includeUncontrolled:true}).then(async clients=>{
  const client=clients.find(item=>new URL(item.url).origin===self.location.origin);
  if(client){await client.focus();client.postMessage({type:"DUTSTAR_PUSH_NAVIGATE",page});return}
  return self.clients.openWindow(url.href);
 }));
});
self.addEventListener("fetch",event=>{const req=event.request;if(req.method!=="GET")return;const url=new URL(req.url);if(url.origin!==self.location.origin||url.pathname.startsWith("/api/")||url.pathname==="/app-version")return;if(url.pathname==="/dutstar-hero.svg"){event.respondWith(caches.open(CACHE).then(async cache=>{const cached=await cache.match(req);const refresh=fetch(req,{cache:"no-store"}).then(res=>{if(res.ok)cache.put(req,res.clone());return res}).catch(()=>null);if(cached){event.waitUntil(refresh);return cached}return (await refresh)||Response.error()}));return}if(req.mode==="navigate"){event.respondWith(fetch(req,{cache:"no-store"}).then(res=>{if(res.ok){const copy=res.clone();caches.open(CACHE).then(cache=>cache.put("/",copy))}return res}).catch(()=>caches.match(req).then(cached=>cached||caches.match("/"))));return}if(SHELL.includes(url.pathname)){event.respondWith(fetch(req,{cache:"no-store"}).then(res=>{if(res.ok){const copy=res.clone();caches.open(CACHE).then(cache=>cache.put(req,copy))}return res}).catch(()=>caches.match(req)));}});
