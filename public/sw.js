// Minimal service worker: makes Temp installable and receives files/text
// shared from other apps (Android share sheet) via the Web Share Target API.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "POST" || url.pathname !== "/share-target") return;
  event.respondWith((async () => {
    const form = await event.request.formData();
    const cache = await caches.open("temp-share");
    const text = [form.get("title"), form.get("text"), form.get("url")].filter(Boolean).join("\n");
    const files = form.getAll("files").filter((f) => f && typeof f !== "string");
    await cache.put("/shared/text", new Response(text));
    await cache.put("/shared/meta", new Response(JSON.stringify(files.map((f, i) => ({ i, name: f.name, type: f.type })))));
    await Promise.all(files.map((f, i) => cache.put(`/shared/file/${i}`, new Response(f))));
    return Response.redirect("/?share=1", 303);
  })());
});
