/* Service worker tối giản: luôn ưu tiên mạng (để cập nhật game ngay), chỉ dùng bản lưu khi mất mạng. Không đụng vào Supabase/Render/WebSocket. */
const C="tg-v203";
self.addEventListener("install",e=>self.skipWaiting());
self.addEventListener("activate",e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==C).map(x=>caches.delete(x)))).then(()=>self.clients.claim())));
self.addEventListener("fetch",e=>{
  const r=e.request;if(r.method!=="GET")return;const u=new URL(r.url);
  if(u.origin!==location.origin)return;
  e.respondWith(fetch(r).then(res=>{if(res&&res.ok&&(r.destination==="document"||r.destination==="image"||r.destination==="style"||r.destination==="script")){const cp=res.clone();caches.open(C).then(c=>c.put(r,cp)).catch(()=>{})}return res}).catch(()=>caches.match(r).then(m=>m||(r.destination==="document"?caches.match("./index.html"):undefined))))});
