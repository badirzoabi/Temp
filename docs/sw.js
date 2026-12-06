// Minimal service worker: makes Temp installable and receives files/text
// shared from other apps (Android share sheet) via the Web Share Target API.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "POST" || !url.pathname.endsWith("/share-target")) return;
  event.respondWith((async () => {
    const base = self.registration.scope; // e.g. https://user.github.io/Temp/
    const form = await event.request.formData();
    const cache = await caches.open("temp-share");
    const text = [form.get("title"), form.get("text"), form.get("url")].filter(Boolean).join("\n");
    const files = form.getAll("files").filter((f) => f && typeof f !== "string");
    await cache.put(new URL("shared/text", base), new Response(text));
    await cache.put(new URL("shared/meta", base), new Response(JSON.stringify(files.map((f, i) => ({ i, name: f.name, type: f.type })))));
    await Promise.all(files.map((f, i) => cache.put(new URL(`shared/file/${i}`, base), new Response(f))));
    return Response.redirect(new URL("./?share=1", base).href, 303);
  })());
});
