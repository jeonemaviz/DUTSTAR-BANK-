const CACHE="dutstar-shell-v8";const SHELL=["/","/app.js","/Style.css","/manifest.json","/pwa-icon.svg","/dutstar-logo.svg","/dutstar-hero.svg"];
self.addEventListener("install",event=>{event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(SHELL)).then(()=>self.skipWaiting()))});
self.addEventListener("activate",event=>{event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(key=>key!==CACHE).map(key=>caches.delete(key)))).then(()=>self.clients.claim()))});
self.addEventListener("fetch",event=>{const req=event.request;if(req.method!=="GET")return;const url=new URL(req.url);if(url.origin!==self.location.origin||url.pathname.startsWith("/api/")||url.pathname==="/app-version")return;if(url.pathname==="/dutstar-hero.svg"){event.respondWith(caches.open(CACHE).then(async cache=>{const cached=await cache.match(req);const refresh=fetch(req,{cache:"no-store"}).then(res=>{if(res.ok)cache.put(req,res.clone());return res}).catch(()=>null);if(cached){event.waitUntil(refresh);return cached}return (await refresh)||Response.error()}));return}if(req.mode==="navigate"){event.respondWith(fetch(req,{cache:"no-store"}).then(res=>{if(res.ok){const copy=res.clone();caches.open(CACHE).then(cache=>cache.put("/",copy))}return res}).catch(()=>caches.match(req).then(cached=>cached||caches.match("/"))));return}if(SHELL.includes(url.pathname)){event.respondWith(fetch(req,{cache:"no-store"}).then(res=>{if(res.ok){const copy=res.clone();caches.open(CACHE).then(cache=>cache.put(req,copy))}return res}).catch(()=>caches.match(req)));}});

self.addEventListener("push",event=>{
 let payload={};try{payload=event.data?event.data.json():{}}catch{payload={body:event.data?event.data.text():"You have a new account notification."}}
 const title=String(payload.title||"DUTSTAR notification").slice(0,100);
 const options={body:String(payload.body||"You have a new account notification.").slice(0,180),icon:"/pwa-icon.svg",badge:"/pwa-icon.svg",tag:String(payload.tag||"dutstar-notification"),renotify:false,data:payload.data||{url:"/?dutstarPush=Notifications"}};
 event.waitUntil(self.registration.showNotification(title,options));
});
self.addEventListener("notificationclick",event=>{
 event.notification.close();
 const target=event.notification.data&&event.notification.data.url||"/?dutstarPush=Notifications";
 event.waitUntil(clients.matchAll({type:"window",includeUncontrolled:true}).then(list=>{
  for(const client of list){if("focus" in client){client.navigate(target);return client.focus()}}
  return clients.openWindow(target);
 }));
});
