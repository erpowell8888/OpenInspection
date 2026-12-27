const cacheName='hg-field-v1';
const assets=['/field/','/field/field.js','/field/field.css'];
self.addEventListener('install',event=>event.waitUntil(caches.open(cacheName).then(cache=>cache.addAll(assets))));
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
self.addEventListener('fetch',event=>{
    const url=new URL(event.request.url);
    if(event.request.method==='GET'&&url.origin===location.origin&&assets.includes(url.pathname)&&!url.search){
        event.respondWith(caches.open(cacheName).then(cache=>cache.match(url.pathname)).then(hit=>hit||fetch(event.request)));
    }
});