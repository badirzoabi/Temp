// Temp - 24-hour chats for moving text and files between your devices.
// Backend: Supabase (Postgres + Auth + Realtime + Storage), free plan. See supabase/schema.sql.
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/+esm";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";

const H24 = 24 * 3600e3;
const CODE_TTL = 10 * 60e3;
const MAX_FILE = 50 * 1024 * 1024;    // Supabase free plan limit; keep in sync with schema.sql
const MAX_TEXT = 50000;               // keep in sync with schema.sql
const BUCKET = "temp";
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
const APP_URL = new URL(".", location.href).href;          // works on a sub-path (GitHub Pages)

// ------------------------------------------------------------------ setup
const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k != null));
  return e;
};

if (SUPABASE_URL.includes("YOUR-PROJECT")) {
  document.body.innerHTML = "<p style='padding:24px;font:16px system-ui'>Temp is not configured yet: put your Supabase URL and anon key in <code>docs/config.js</code>.</p>";
  throw new Error("not configured");
}
const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: "pkce" },
});
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});

// ------------------------------------------------------------------ state
let me = null;                    // Supabase user
let lastUid;                      // to ignore token refreshes
let chats = new Map();            // id -> chat row (+ chat_guests)
let chatsChannel = null;
let chatsLoaded = false;
let currentId = null;
let msgChannel = null;
let openSeq = 0;
const msgEls = new Map();
const urlCache = new Map();
let redeeming = false;
let openWhenReady = null;

// ------------------------------------------------------------------ helpers
function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "iPad";
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? "Android phone" : "Android tablet";
  if (/Windows/.test(ua)) return "Windows PC";
  if (/CrOS/.test(ua)) return "Chromebook";
  if (/Macintosh|Mac OS/.test(ua)) return "Mac";
  if (/Linux/.test(ua)) return "Linux PC";
  return "Browser";
}
const isAnon = (u = me) => !!u?.is_anonymous;
const fullName = (u = me) => u?.user_metadata?.full_name || u?.user_metadata?.name || u?.email || "Me";
const firstName = (u = me) => fullName(u).split(/[ @]/)[0];
const labelFor = (u) => (isAnon(u) ? `Guest · ${deviceName()}` : `${firstName(u)} · ${deviceName()}`);
const myLabel = () => labelFor(me);
const ms = (t, fallback = Date.now()) => (t ? Date.parse(t) : fallback);
const isOwner = (c) => c && c.owner_id === me?.id;
const isLive = (c) => ms(c.expires_at) > Date.now();
const guestsOf = (c) => c?.chat_guests || [];

function timeLeft(c) {
  const d = ms(c.expires_at) - Date.now();
  if (d <= 0) return "expired";
  const h = Math.floor(d / 3600e3), m = Math.floor((d % 3600e3) / 60e3);
  return h ? `${h}h ${m}m left` : `${Math.max(m, 1)}m left`;
}

function human(n) {
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${i ? n.toFixed(1) : n} ${u[i]}`;
}

function fmtTime(t) {
  const d = new Date(t);
  const today = new Date().toDateString() === d.toDateString();
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) + (today ? "" : ` · ${d.toLocaleDateString()}`);
}

let toastTimer;
function toast(msg, isError = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "show" + (isError ? " error" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ""), 3000);
}
const fail = (e) => { console.error(e); toast(e?.message || String(e), true); };
const check = ({ data, error }) => { if (error) throw error; return data; };

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = el("textarea", { value: text });
    document.body.append(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  toast("Copied");
}

function linkify(container, text) {
  const re = /(https?:\/\/[^\s<]+[^\s<.,:;"')\]!?])/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    container.append(text.slice(last, m.index));
    container.append(el("a", { href: m[0], target: "_blank", rel: "noopener noreferrer", textContent: m[0] }));
    last = m.index + m[0].length;
  }
  container.append(text.slice(last));
}

/** Signed (temporary) URL for a file; `downloadName` makes the browser download it under that name. */
function urlFor(path, downloadName) {
  const key = `${path}|${downloadName || ""}`;
  if (!urlCache.has(key)) {
    urlCache.set(key, sb.storage.from(BUCKET)
      .createSignedUrl(path, 6 * 3600, downloadName ? { download: downloadName } : undefined)
      .then(({ data, error }) => { if (error) throw error; return data.signedUrl; }));
  }
  return urlCache.get(key);
}

const normalizeCode = (raw) => String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const prettyCode = (c) => `${c.slice(0, 4)}-${c.slice(4)}`;

// ------------------------------------------------------------------ modal
/** Show a dialog. `buttons`: [{label, value, primary, danger}]. Resolves to {value, input}. */
function modal({ title, body, input, buttons = [{ label: "OK", value: "ok", primary: true }], onOpen, stacked = false }) {
  const dlg = $("#modal"), form = $("#modalForm");
  form.replaceChildren();
  if (title) form.append(el("h3", { textContent: title }));
  if (body) form.append(typeof body === "string" ? el("p", { textContent: body }) : body);
  let inp;
  if (input) {
    inp = el("input", { value: input.value || "", placeholder: input.placeholder || "", maxLength: input.maxLength || 80 });
    inp.className = "modal-input";
    form.append(inp);
  }
  const menu = el("menu", { className: stacked ? "stacked" : "" });
  for (const b of buttons) {
    const btn = el("button", { textContent: b.label, value: b.value });
    if (b.primary) btn.className = "primary";
    if (b.danger) btn.className = "danger";
    menu.append(btn);
  }
  form.append(menu);
  return new Promise((resolve) => {
    dlg.onclose = () => resolve({ value: dlg.returnValue, input: inp?.value.trim() });
    dlg.returnValue = "cancel";
    dlg.showModal();
    if (inp) { inp.focus(); inp.select(); }
    onOpen?.(form, dlg);
  });
}
$("#modal").addEventListener("click", (e) => { if (e.target.id === "modal") $("#modal").close("cancel"); });

// ------------------------------------------------------------------ auth
function applyUser(user) {
  me = user;
  stopSubscriptions();
  $("#loading").hidden = true;
  if (!user) {
    closeChat();
    $("#app").hidden = true;
    $("#landing").hidden = false;
    const code = new URLSearchParams(location.search).get("c");
    if (code) $("#codeInput").value = code;
    return;
  }
  $("#landing").hidden = true;
  $("#app").hidden = false;
  document.body.classList.toggle("guest", isAnon());
  renderSideFoot();
  subscribeChats();
}

sb.auth.onAuthStateChange((_event, session) => {
  const user = session?.user ?? null;
  if (redeeming) return; // the UI updates when redeeming finishes
  if ((user?.id ?? null) === lastUid) { me = user; return; } // token refresh / same user
  lastUid = user?.id ?? null;
  setTimeout(() => applyUser(user), 0); // don't call Supabase inside this callback
});

$("#googleBtn").onclick = async () => {
  const { error } = await sb.auth.signInWithOAuth({
    provider: "google",
    options: { redirectTo: APP_URL, queryParams: { prompt: "select_account" } },
  });
  if (error) $("#landingErr").textContent = error.message;
};

async function redeem(raw) {
  const code = normalizeCode(raw);
  if (code.length !== 8) throw new Error("A code has 8 characters, like ABCD-2345.");
  let createdGuest = false;
  if (!me) {
    redeeming = true;
    try {
      check(await sb.auth.signInAnonymously());
    } catch (e) {
      redeeming = false;
      throw e;
    }
    createdGuest = true;
  }
  try {
    const { data: { user } } = await sb.auth.getUser();
    const res = check(await sb.rpc("redeem_code", { p_code: code, p_label: labelFor(user) }));
    if (res.error) throw new Error(res.error);
    return res.chat_id;
  } catch (e) {
    if (createdGuest) await sb.auth.signOut();
    throw e;
  } finally {
    if (redeeming) {
      redeeming = false;
      const { data: { session } } = await sb.auth.getSession();
      lastUid = session?.user?.id ?? null;
      applyUser(session?.user ?? null);
    }
  }
}

$("#codeForm").onsubmit = async (e) => {
  e.preventDefault();
  const btn = $("#codeForm button");
  $("#landingErr").textContent = "";
  btn.disabled = true;
  try {
    openWhenReady = await redeem($("#codeInput").value);
    history.replaceState(null, "", APP_URL);
  } catch (err) {
    $("#landingErr").textContent = err.message;
  } finally {
    btn.disabled = false;
  }
};
$("#codeInput").addEventListener("input", (e) => {
  const c = normalizeCode(e.target.value).slice(0, 8);
  e.target.value = c.length > 4 ? prettyCode(c) : c;
});

$("#joinBtn").onclick = async () => {
  const r = await modal({
    title: "Enter a chat code",
    body: "Codes are made on a signed-in device with Add device.",
    input: { placeholder: "ABCD-2345", maxLength: 9 },
    buttons: [{ label: "Cancel", value: "cancel" }, { label: "Open chat", value: "ok", primary: true }],
  });
  if (r.value !== "ok" || !r.input) return;
  try {
    const chatId = await redeem(r.input);
    openWhenReady = chatId;
    await loadChats();
  } catch (e) { fail(e); }
};

function renderSideFoot() {
  const btn = $("#accountBtn");
  btn.replaceChildren();
  if (isAnon()) {
    btn.textContent = "G";
    $("#sideFoot").textContent = `Guest device (${deviceName()}). You only see chats opened with a code.`;
  } else {
    const photo = me.user_metadata?.avatar_url || me.user_metadata?.picture;
    if (photo) btn.append(el("img", { src: photo, alt: "", referrerPolicy: "no-referrer" }));
    else btn.textContent = firstName()[0].toUpperCase();
    $("#sideFoot").textContent = "";
  }
}

$("#accountBtn").onclick = async () => {
  if (isAnon()) {
    const r = await modal({
      title: "Guest device",
      body: "This browser can open only the chats you unlocked with a code. Leaving removes this device from all of them.",
      buttons: [{ label: "Close", value: "cancel" }, { label: "Leave & forget this device", value: "leave", danger: true }],
    });
    if (r.value === "leave") {
      try {
        check(await sb.from("chat_guests").delete().eq("user_id", me.id));
        closeChat();
        await sb.auth.signOut();
      } catch (e) { fail(e); }
    }
    return;
  }
  const body = el("div", {},
    el("p", { textContent: `${fullName()}${me.email ? ` (${me.email})` : ""}` }),
    el("p", { className: "muted", textContent: "Tip: on your phone use “Add to Home screen” so Temp opens like an app. On Android you can then share files to Temp straight from other apps." }));
  const r = await modal({
    title: "Account", body,
    buttons: [{ label: "Close", value: "cancel" }, { label: "Sign out", value: "out", danger: true }],
  });
  if (r.value === "out") { closeChat(); await sb.auth.signOut(); }
};

// ------------------------------------------------------------------ chat list
function stopSubscriptions() {
  if (chatsChannel) sb.removeChannel(chatsChannel);
  chatsChannel = null;
  if (msgChannel) sb.removeChannel(msgChannel);
  msgChannel = null;
  chats = new Map();
  chatsLoaded = false;
  currentId = null;
}

let reloadTimer;
const reloadSoon = () => { clearTimeout(reloadTimer); reloadTimer = setTimeout(loadChats, 250); };

async function loadChats() {
  if (!me) return;
  const { data, error } = await sb.from("chats").select("*, chat_guests(user_id, label, joined_at)");
  if (error) return fail(error);
  chats = new Map(data.map((c) => [c.id, c]));
  chatsChanged();
}

function subscribeChats() {
  chatsChannel = sb.channel(`chats-${me.id}`)
    .on("postgres_changes", { event: "*", schema: "public", table: "chats" }, reloadSoon)
    .on("postgres_changes", { event: "*", schema: "public", table: "chat_guests" }, reloadSoon)
    .subscribe((status) => { if (status === "SUBSCRIBED" && chatsLoaded) reloadSoon(); });
  loadChats();
  if (!isAnon()) cleanupTrash();
}

function chatsChanged() {
  const firstLoad = !chatsLoaded;
  chatsLoaded = true;
  renderChatList();
  if (currentId && !chats.has(currentId)) {
    closeChat();
    toast("That chat is no longer available");
  } else if (currentId) {
    renderChatHeader();
  }
  if (openWhenReady && chats.has(openWhenReady)) {
    const id = openWhenReady;
    openWhenReady = null;
    openChat(id);
  } else if (firstLoad && !currentId) {
    const live = liveChats();
    const last = localStorage.getItem("temp:lastChat");
    const wide = matchMedia("(min-width: 760px)").matches;
    if (last && chats.has(last) && isLive(chats.get(last)) && (wide || isAnon())) openChat(last);
    else if (isAnon() && live.length === 1) openChat(live[0].id);
  }
  if (firstLoad) handleSharedContent().catch(fail);
}

const liveChats = () => [...chats.values()].filter(isLive).sort((a, b) => ms(b.created_at) - ms(a.created_at));

function renderChatList() {
  const list = $("#chatList");
  list.replaceChildren();
  const live = liveChats();
  $("#emptyChats").hidden = live.length > 0;
  if (isAnon()) $("#emptyChats").innerHTML = "No chats on this device.<br>Use <b>Enter code</b> to open one.";
  for (const c of live) {
    const devices = guestsOf(c).length;
    const sub = isOwner(c)
      ? `${timeLeft(c)}${devices ? ` · ${devices} extra device${devices > 1 ? "s" : ""}` : ""}`
      : `${timeLeft(c)} · shared by ${c.owner_name || "someone"}`;
    const more = el("button", { className: "ghost icon chat-more", type: "button", title: "Options: code, download, rename…", ariaLabel: "Chat options" });
    more.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20"><circle cx="5" cy="12" r="2" fill="currentColor"/><circle cx="12" cy="12" r="2" fill="currentColor"/><circle cx="19" cy="12" r="2" fill="currentColor"/></svg>';
    more.onclick = (e) => { e.stopPropagation(); chatMenu(c.id); };
    const li = el("li", { className: c.id === currentId ? "active" : "" },
      el("div", { className: "chat-text" },
        el("div", { className: "chat-name", textContent: c.name }),
        el("div", { className: "chat-sub", textContent: sub })),
      more);
    if (ms(c.expires_at) - Date.now() < 3600e3) li.classList.add("soon");
    li.onclick = () => openChat(c.id);
    list.append(li);
  }
}

async function createChat(name) {
  const row = check(await sb.from("chats")
    .insert({ name, owner_name: firstName(), expires_at: new Date(Date.now() + H24).toISOString() })
    .select("*, chat_guests(user_id, label, joined_at)").single());
  chats.set(row.id, row);
  renderChatList();
  return row.id;
}

$("#newChatBtn").onclick = async () => {
  const r = await modal({
    title: "New chat",
    body: "Give it any name. It disappears after 24 hours (you can extend it).",
    input: { placeholder: "e.g. Uni files, Work PC, Trip photos", maxLength: 60 },
    buttons: [{ label: "Cancel", value: "cancel" }, { label: "Create", value: "ok", primary: true }],
  });
  if (r.value !== "ok") return;
  const name = r.input || `Chat ${new Date().toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}`;
  try { openChat(await createChat(name)); } catch (e) { fail(e); }
};

// files of deleted/expired chats: remove them from Storage (listed by a database trigger)
async function cleanupTrash() {
  try {
    const rows = check(await sb.from("trash_files").select("path").limit(500));
    if (!rows.length) return;
    const paths = rows.map((r) => r.path);
    await sb.storage.from(BUCKET).remove(paths);
    await sb.from("trash_files").delete().in("path", paths);
  } catch (e) { console.warn("trash cleanup", e); }
}

// refresh countdowns
setInterval(() => {
  if (!me) return;
  renderChatList();
  if (currentId) renderChatHeader();
}, 30e3);

// ------------------------------------------------------------------ chat view
async function openChat(id) {
  if (!chats.has(id)) return;
  const seq = ++openSeq;
  if (msgChannel) sb.removeChannel(msgChannel);
  currentId = id;
  localStorage.setItem("temp:lastChat", id);
  msgEls.clear();
  $("#messages").replaceChildren();
  $("#pending").replaceChildren();
  $("#noChat").hidden = true;
  $("#chatPane").hidden = false;
  document.body.classList.add("in-chat");
  renderChatHeader();
  renderChatList();

  // subscribe first, then load history (duplicates are ignored by id)
  msgChannel = sb.channel(`msgs-${id}-${seq}`)
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages", filter: `chat_id=eq.${id}` },
      (p) => addMessage(p.new))
    .on("postgres_changes", { event: "DELETE", schema: "public", table: "messages" },
      (p) => removeMessage(p.old?.id))
    .subscribe();
  const { data, error } = await sb.from("messages").select("*").eq("chat_id", id).order("created_at");
  if (seq !== openSeq) return;
  if (error) { closeChat(); return fail(error); }
  data.forEach((m) => addMessage(m, true));
  scrollToBottom();
  if (matchMedia("(pointer: fine)").matches) $("#textInput").focus();
}

function addMessage(m, bulk = false) {
  if (!m?.id || m.chat_id !== currentId || msgEls.has(m.id)) return;
  const box = $("#messages"), scroller = $("#scroller");
  const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
  const node = renderMessage(m);
  const t = ms(m.created_at);
  node.dataset.t = t;
  let before = null;
  if (box.lastElementChild && +box.lastElementChild.dataset.t > t) {
    before = [...box.children].find((c) => +c.dataset.t > t) || null;
  }
  box.insertBefore(node, before);
  msgEls.set(m.id, node);
  if (!bulk && (nearBottom || m.sender_id === me.id)) scrollToBottom();
}

function removeMessage(id) {
  msgEls.get(id)?.remove();
  msgEls.delete(id);
}

function scrollToBottom() {
  const s = $("#scroller");
  requestAnimationFrame(() => (s.scrollTop = s.scrollHeight));
}

function closeChat() {
  openSeq++;
  if (msgChannel) sb.removeChannel(msgChannel);
  msgChannel = null;
  currentId = null;
  $("#chatPane").hidden = true;
  $("#noChat").hidden = false;
  document.body.classList.remove("in-chat");
  if (me) renderChatList();
}
$("#backBtn").onclick = () => { localStorage.removeItem("temp:lastChat"); closeChat(); };

function renderChatHeader() {
  const c = chats.get(currentId);
  if (!c) return;
  $("#chatName").textContent = c.name;
  const t = $("#chatTimer");
  t.textContent = isOwner(c) ? timeLeft(c) : `${timeLeft(c)} · shared by ${c.owner_name || "someone"}`;
  t.classList.toggle("soon", ms(c.expires_at) - Date.now() < 3600e3);
  document.body.classList.toggle("owner", isOwner(c));
  const expired = !isLive(c);
  $("#textInput").disabled = expired;
  $("#sendBtn").disabled = expired;
}

function renderMessage(m) {
  const mine = m.sender_id === me.id;
  const c = chats.get(currentId);
  const wrap = el("div", { className: "msg" + (mine ? " mine" : "") });
  const bubble = el("div", { className: "bubble" });
  const actions = el("div", { className: "actions" });

  if (m.kind === "file") {
    const type = m.content_type || "";
    if (/^image\/(png|jpe?g|gif|webp|avif|bmp)$/.test(type)) {
      const img = el("img", { className: "thumb", alt: m.file_name, loading: "lazy" });
      urlFor(m.storage_path).then((u) => { img.src = u; img.onclick = () => window.open(u, "_blank", "noopener"); })
        .catch(() => { img.alt = "(file no longer available)"; });
      bubble.append(img);
    } else if (/^video\//.test(type)) {
      const v = el("video", { className: "thumb", controls: true, preload: "metadata" });
      urlFor(m.storage_path).then((u) => (v.src = u)).catch(() => {});
      bubble.append(v);
    }
    const ext = (m.file_name.includes(".") ? m.file_name.split(".").pop() : "file").slice(0, 4).toUpperCase();
    const dl = el("a", { className: "btn small", textContent: "Download", rel: "noopener" });
    urlFor(m.storage_path, m.file_name).then((u) => (dl.href = u)).catch(() => { dl.textContent = "Unavailable"; });
    bubble.append(el("div", { className: "file" },
      el("span", { className: "ext", textContent: ext }),
      el("div", { className: "file-info" },
        el("div", { className: "file-name", textContent: m.file_name, title: m.file_name }),
        el("div", { className: "file-size", textContent: human(m.file_size || 0) })),
      dl));
  } else {
    const t = el("div", { className: "text" });
    linkify(t, m.body || "");
    bubble.append(t);
    const copy = el("button", { className: "ghost small", textContent: "Copy", type: "button" });
    copy.onclick = () => copyText(m.body || "");
    actions.append(copy);
    bubble.ondblclick = () => copyText(m.body || "");
  }

  if (mine || isOwner(c)) {
    const del = el("button", { className: "ghost small danger-text", textContent: "Delete", type: "button" });
    del.onclick = () => deleteMessage(m);
    actions.append(del);
  }
  wrap.append(bubble, el("div", { className: "meta" },
    el("span", { textContent: `${m.sender_label || "?"} · ${fmtTime(ms(m.created_at))}` }), actions));
  return wrap;
}

async function deleteMessage(m) {
  try {
    check(await sb.from("messages").delete().eq("id", m.id));
    removeMessage(m.id);
    if (m.kind === "file") await sb.storage.from(BUCKET).remove([m.storage_path]);
  } catch (e) { fail(e); }
}

// ---- chat menu (from the chat header or the ⋯ next to each chat in the list)
$("#addDeviceBtn").onclick = () => showAddDevice(currentId);
$("#moreBtn").onclick = () => chatMenu(currentId);

async function chatMenu(id) {
  const c = chats.get(id);
  if (!c) return;
  const owner = isOwner(c);
  const buttons = owner
    ? [
      ...(isLive(c) ? [{ label: "Add device (get a code)", value: "code", primary: true }] : []),
      { label: "Download as .zip", value: "zip" },
      { label: "Rename", value: "rename" },
      { label: "Reset to 24 hours", value: "extend" },
      { label: `Devices with access (${guestsOf(c).length})`, value: "devices" },
      { label: "Delete chat", value: "delete", danger: true },
    ]
    : [
      { label: "Download as .zip", value: "zip", primary: true },
      { label: "Leave chat", value: "leave", danger: true },
    ];
  const r = await modal({
    title: c.name,
    body: owner ? `Created ${fmtTime(ms(c.created_at))} · ${timeLeft(c)}` : `Shared with you by ${c.owner_name || "someone"} · ${timeLeft(c)}`,
    buttons: [...buttons, { label: "Close", value: "cancel" }],
    stacked: true,
  });
  try {
    if (r.value === "code") {
      await showAddDevice(id);
    } else if (r.value === "zip") {
      await downloadZip(id);
    } else if (r.value === "leave") {
      check(await sb.from("chat_guests").delete().eq("chat_id", id).eq("user_id", me.id));
      if (currentId === id) closeChat();
      await loadChats();
      toast("You left the chat");
    } else if (r.value === "rename") {
      const n = await modal({
        title: "Rename chat", input: { value: c.name, maxLength: 60 },
        buttons: [{ label: "Cancel", value: "cancel" }, { label: "Save", value: "ok", primary: true }],
      });
      if (n.value === "ok" && n.input) { check(await sb.from("chats").update({ name: n.input }).eq("id", id)); await loadChats(); }
    } else if (r.value === "extend") {
      check(await sb.from("chats").update({ expires_at: new Date(Date.now() + H24).toISOString() }).eq("id", id));
      await loadChats();
      toast("The chat now lasts another 24 hours");
    } else if (r.value === "devices") {
      await showDevices(id);
    } else if (r.value === "delete") {
      const ok = await modal({
        title: "Delete this chat?", body: "All messages and files are removed for every device. Tip: download it as .zip first if you want to keep a copy.",
        buttons: [{ label: "Cancel", value: "cancel" }, { label: "Delete", value: "ok", danger: true }],
      });
      if (ok.value === "ok") {
        if (currentId === id) closeChat();
        check(await sb.from("chats").delete().eq("id", id));
        await cleanupTrash();
        await loadChats();
        toast("Chat deleted");
      }
    }
  } catch (e) { fail(e); }
}

// ---- export a chat: chat.txt + images/ + videos/ + files/
const zipSafe = (n) => (n || "file").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim().slice(0, 150) || "file";

async function downloadZip(id) {
  const c = chats.get(id);
  toast("Preparing the .zip…");
  const [{ default: JSZip }, msgs] = await Promise.all([
    import("https://cdn.jsdelivr.net/npm/jszip@3.10.1/+esm"),
    sb.from("messages").select("*").eq("chat_id", id).order("created_at").then(check),
  ]);
  if (!msgs.length) return toast("This chat is empty");
  const zip = new JSZip();
  const used = new Set();
  const unique = (dir, name) => {
    const dot = name.lastIndexOf(".");
    let n = name;
    for (let i = 2; used.has((dir + n).toLowerCase()); i++) n = dot > 0 ? `${name.slice(0, dot)} (${i})${name.slice(dot)}` : `${name} (${i})`;
    used.add((dir + n).toLowerCase());
    return dir + n;
  };
  const total = msgs.filter((m) => m.kind === "file").length;
  let done = 0, failed = 0;
  const lines = [c.name, `Exported from Temp on ${new Date().toLocaleString()}`, "=".repeat(40), ""];
  for (const m of msgs) {
    const head = `[${new Date(m.created_at).toLocaleString()}] ${m.sender_label || "?"}`;
    if (m.kind === "text") {
      lines.push(`${head}:`, m.body, "");
      continue;
    }
    const type = m.content_type || "";
    const dir = type.startsWith("image/") ? "images/" : type.startsWith("video/") ? "videos/" : "files/";
    const path = unique(dir, zipSafe(m.file_name));
    try {
      const res = await fetch(await urlFor(m.storage_path));
      if (!res.ok) throw new Error(res.status);
      zip.file(path, await res.blob(), { binary: true });
      lines.push(`${head}: [${path}] (${human(m.file_size || 0)})`, "");
    } catch {
      failed++;
      lines.push(`${head}: ${m.file_name} (could not be downloaded)`, "");
    }
    toast(`Preparing the .zip… ${++done}/${total} files`);
  }
  zip.file("chat.txt", lines.join("\r\n"), { compression: "DEFLATE" });
  // images/videos are already compressed, so files are stored as-is (fast)
  const blob = await zip.generateAsync({ type: "blob", compression: "STORE" });
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ").replace(":", "-");
  const a = el("a", { href: URL.createObjectURL(blob), download: `${zipSafe(c.name)} ${stamp}.zip` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60e3);
  toast(failed ? `Downloaded, but ${failed} file(s) were missing` : `Downloaded ${human(blob.size)}`, failed > 0);
}

async function showDevices(chatId) {
  const guests = [...guestsOf(chats.get(chatId))].sort((a, b) => ms(a.joined_at) - ms(b.joined_at));
  const list = el("ul", { className: "devices" });
  if (!guests.length) list.append(el("li", { className: "muted", textContent: "No extra devices. Use Add device to open this chat somewhere else." }));
  for (const g of guests) {
    const rm = el("button", { className: "danger small", textContent: "Remove", type: "button" });
    rm.onclick = async () => {
      try {
        check(await sb.from("chat_guests").delete().eq("chat_id", chatId).eq("user_id", g.user_id));
        rm.closest("li").remove();
        toast("Device removed");
        loadChats();
      } catch (e) { fail(e); }
    };
    list.append(el("li", {}, el("div", {},
      el("div", { textContent: g.label || "Device" }),
      el("div", { className: "muted small-text", textContent: `added ${fmtTime(ms(g.joined_at))}` })), rm));
  }
  await modal({ title: "Devices with access", body: list, buttons: [{ label: "Close", value: "cancel" }] });
}

function makeCode() {
  const a = new Uint32Array(8);
  crypto.getRandomValues(a);
  return [...a].map((x) => CODE_ALPHABET[x % CODE_ALPHABET.length]).join("");
}

async function showAddDevice(chatId) {
  const codeEl = el("div", { className: "big-code", textContent: "…" });
  const timer = el("div", { className: "muted center-text" });
  const site = APP_URL.replace(/^https?:\/\//, "").replace(/\/$/, "");
  const body = el("div", {},
    el("p", {}, "On the other device open ", el("b", { textContent: site }), " and type this code:"),
    codeEl, timer,
    el("p", { className: "muted small-text", textContent: "It works once and expires in 10 minutes. That device can then see only this chat, until the chat expires or you remove the device." }));
  let tick, expires = 0;
  const generate = async () => {
    const code = makeCode();
    codeEl.textContent = "…";
    check(await sb.from("codes").insert({ code, chat_id: chatId, expires_at: new Date(Date.now() + CODE_TTL).toISOString() }));
    expires = Date.now() + CODE_TTL;
    codeEl.textContent = prettyCode(code);
  };
  const done = modal({
    title: "Add a device", body,
    buttons: [{ label: "New code", value: "again" }, { label: "Done", value: "cancel", primary: true }],
    onOpen: (form) => {
      form.querySelector('button[value="again"]').addEventListener("click", (e) => { e.preventDefault(); generate().catch(fail); });
      tick = setInterval(() => {
        if (!expires) return;
        const left = Math.max(0, expires - Date.now());
        timer.textContent = left ? `expires in ${Math.floor(left / 60e3)}:${String(Math.floor((left % 60e3) / 1e3)).padStart(2, "0")}` : "expired, tap New code";
      }, 500);
    },
  });
  generate().catch((e) => { codeEl.textContent = "error"; fail(e); });
  await done;
  clearInterval(tick);
}

// ------------------------------------------------------------------ sending
const ta = $("#textInput");
function autosize() {
  ta.style.height = "auto";
  ta.style.height = Math.min(ta.scrollHeight, 200) + "px";
}
ta.addEventListener("input", autosize);
ta.addEventListener("keydown", (e) => {
  const touch = matchMedia("(pointer: coarse)").matches;
  if (e.key === "Enter" && !e.shiftKey && !touch && !e.isComposing) {
    e.preventDefault();
    sendText();
  }
});
$("#composer").onsubmit = (e) => { e.preventDefault(); sendText(); };

async function sendText(chatId = currentId, text = ta.value) {
  text = text.trim();
  if (!text || !chatId) return;
  const fromBox = chatId === currentId && text === ta.value.trim();
  if (fromBox) { ta.value = ""; autosize(); }
  if (text.length > MAX_TEXT) {
    // very long text goes as a .txt file
    return sendFiles([new File([text], `text-${Date.now()}.txt`, { type: "text/plain" })], chatId);
  }
  try {
    const row = check(await sb.from("messages")
      .insert({ chat_id: chatId, kind: "text", body: text, sender_label: myLabel() }).select().single());
    addMessage(row);
  } catch (e) {
    if (fromBox && !ta.value) { ta.value = text; autosize(); }
    fail(e);
  }
}

/** Storage keys must be plain ASCII; the real name is kept in the message row. */
function storageKey(name) {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot).replace(/[^A-Za-z0-9.]/g, "").slice(0, 10) : "";
  const stem = (dot > 0 ? name.slice(0, dot) : name).normalize("NFKD")
    .replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80);
  return (stem || "file") + ext;
}

function upload(path, file, onProgress) {
  const xhr = new XMLHttpRequest();
  const promise = (async () => {
    const { data: { session } } = await sb.auth.getSession();
    return new Promise((resolve, reject) => {
      xhr.open("POST", `${SUPABASE_URL}/storage/v1/object/${BUCKET}/${path.split("/").map(encodeURIComponent).join("/")}`);
      xhr.setRequestHeader("Authorization", `Bearer ${session.access_token}`);
      xhr.setRequestHeader("apikey", SUPABASE_ANON_KEY);
      xhr.setRequestHeader("x-upsert", "false");
      xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      xhr.onload = () => {
        if (xhr.status < 300) return resolve();
        let msg = `Upload failed (${xhr.status})`;
        try { msg = JSON.parse(xhr.responseText).message || msg; } catch {}
        reject(new Error(msg));
      };
      xhr.onerror = () => reject(new Error("Upload failed: network error"));
      xhr.onabort = () => reject(Object.assign(new Error("canceled"), { canceled: true }));
      xhr.send(file);
    });
  })();
  return { promise, cancel: () => xhr.abort() };
}

async function sendFiles(files, chatId = currentId) {
  if (!chatId) return;
  for (const f of files) {
    if (f.size > MAX_FILE) { toast(`${f.name} is larger than ${human(MAX_FILE)} (free plan limit)`, true); continue; }
    const id = crypto.randomUUID();
    const path = `${chatId}/${id}/${storageKey(f.name)}`;
    const bar = el("div", { className: "bar" }, el("i"));
    const cancel = el("button", { className: "ghost small", textContent: "Cancel", type: "button" });
    const row = el("div", { className: "upload" }, el("span", { className: "file-name", textContent: f.name }), bar, cancel);
    if (chatId === currentId) { $("#pending").append(row); scrollToBottom(); }
    const task = upload(path, f, (p) => { bar.firstChild.style.width = `${100 * p}%`; });
    cancel.onclick = task.cancel;
    try {
      await task.promise;
      const msg = check(await sb.from("messages").insert({
        id, chat_id: chatId, kind: "file", file_name: f.name.slice(0, 200), file_size: f.size,
        content_type: f.type || "", storage_path: path, sender_label: myLabel(),
      }).select().single());
      addMessage(msg);
    } catch (e) {
      if (!e.canceled) fail(e);
    } finally {
      row.remove();
    }
  }
}

$("#fileInput").onchange = (e) => { sendFiles([...e.target.files]); e.target.value = ""; };

// paste screenshots/files
document.addEventListener("paste", (e) => {
  if (!currentId || $("#modal").open) return;
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) {
    e.preventDefault();
    const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
    sendFiles(files.map((f) => (f.name === "image.png" ? new File([f], `screenshot-${stamp}.png`, { type: f.type }) : f)));
  }
});

// drag & drop
let dragDepth = 0;
const pane = $("#chatPane");
pane.addEventListener("dragenter", (e) => { if (e.dataTransfer?.types?.includes("Files")) { dragDepth++; pane.classList.add("dragging"); } });
pane.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; pane.classList.remove("dragging"); } });
pane.addEventListener("dragover", (e) => { if (e.dataTransfer?.types?.includes("Files")) e.preventDefault(); });
pane.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  pane.classList.remove("dragging");
  const files = [...(e.dataTransfer?.files || [])];
  if (files.length) sendFiles(files);
  else {
    const text = e.dataTransfer.getData("text");
    if (text) sendText(currentId, text);
  }
});

// ------------------------------------------------------------------ share from other apps (installed app)
async function handleSharedContent() {
  if (!new URLSearchParams(location.search).has("share") || !("caches" in window)) return;
  const cache = await caches.open("temp-share");
  const text = (await (await cache.match("shared/text"))?.text()) || "";
  const meta = JSON.parse((await (await cache.match("shared/meta"))?.text()) || "[]");
  const files = [];
  for (const f of meta) {
    const r = await cache.match(`shared/file/${f.i}`);
    if (r) files.push(new File([await r.blob()], f.name, { type: f.type }));
  }
  await caches.delete("temp-share");
  history.replaceState(null, "", APP_URL);
  if (!text && !files.length) return;

  const what = [files.length ? `${files.length} file${files.length > 1 ? "s" : ""}` : "", text ? "text" : ""].filter(Boolean).join(" + ");
  const r = await modal({
    title: "Send to which chat?",
    body: `Sharing ${what}`,
    buttons: [...liveChats().slice(0, 8).map((c) => ({ label: c.name, value: c.id })),
      ...(isAnon() ? [] : [{ label: "+ New chat", value: "new", primary: true }]),
      { label: "Cancel", value: "cancel" }],
  });
  let target = r.value;
  if (!target || target === "cancel") return;
  if (target === "new") {
    target = await createChat(`Shared ${new Date().toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}`);
  }
  await openChat(target);
  if (text) await sendText(target, text);
  if (files.length) await sendFiles(files, target);
}
