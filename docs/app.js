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
const DURATIONS = [3, 6, 12, 24];                          // hours a chat can last
const GUEST_DURATIONS = [3, 6];                            // ...without an account
const GUEST_MAX_CHATS = 2;                                 // keep in sync with schema.sql (can_create_chat)
const GUEST_MAX_MB = 200;                                  // keep in sync with schema.sql (chat_has_room)
const durations = () => (isAnon() ? GUEST_DURATIONS : DURATIONS);
const AUTO_LEAD = 3 * 60e3;                                // auto download this long before a chat expires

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
let channelGone = Promise.resolve();  // resolves when the previous chat channel is fully closed
function dropMsgChannel() {
  if (!msgChannel) return;
  const old = msgChannel;
  msgChannel = null;
  channelGone = sb.removeChannel(old).catch(() => {});
}
let openSeq = 0;
const msgEls = new Map();         // message id -> element (open chat)
const msgData = new Map();        // message id -> row (open chat)
let selecting = false;
const selected = new Set();
const urlCache = new Map();
let redeeming = false;
let openWhenReady = null;
const lastMsg = new Map();        // chat id -> newest message (for the list preview)
let chatQuery = "";
const tabKey = crypto.randomUUID();  // this browser tab, for "devices online"
let online = [];                  // [{label, uid, me}] in the open chat
const codes = new Map();          // chat id -> {code, expires} made on this device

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

/** "19h 27m" (or "12m") until the chat disappears. */
function leftShort(c) {
  const d = ms(c.expires_at) - Date.now();
  if (d <= 0) return "";
  const h = Math.floor(d / 3600e3), m = Math.floor((d % 3600e3) / 60e3);
  return h ? `${h}h ${m}m` : `${Math.max(m, 1)}m`;
}

const CLOCK = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="M12 7v5l3 2" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
/** Yellow "⏱ 19h 27m left" pill; red in the last hour. */
function timePill(c, prefix = "", suffix = " left") {
  const left = ms(c.expires_at) - Date.now();
  const p = el("span", { className: "pill" + (left < 3600e3 ? " soon" : "") });
  p.innerHTML = CLOCK;
  p.append(left > 0 ? `${prefix}${leftShort(c)}${suffix}` : "Expired");
  return p;
}

/** Share of the chat's life still left, 0..1 (for the ring and the bar). */
function lifeLeft(c) {
  const left = ms(c.expires_at) - Date.now();
  const total = Math.min(H24, ms(c.expires_at) - ms(c.created_at)) || H24;
  return Math.max(0, Math.min(1, left / total));
}

/** Small round letter avatar for a device / sender label. */
function letterAvatar(label, key, cls = "dot-av") {
  const a = el("span", { className: cls, textContent: [...(label || "?")][0].toUpperCase(), title: label || "" });
  a.style.setProperty("--c", avatarColor(key || label || "?"));
  return a;
}

const AVATAR_COLORS = ["#3a3ae0", "#5b5bf0", "#0e9f6e", "#d9480f", "#c2255c", "#1c7ed6", "#7048e8", "#0b7285"];
function initials(name) {
  const w = String(name || "?").trim().split(/\s+/).filter(Boolean);
  const chars = (x) => [...x];
  return (w.length > 1 ? chars(w[0])[0] + chars(w[1])[0] : chars(w[0] || "?").slice(0, 2).join("")).toUpperCase();
}
function avatarColor(id) {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

/** "10:52 PM" today, "Mon" this week, else a short date. */
function listTime(t) {
  const d = new Date(t), now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (now - d < 6 * H24) return d.toLocaleDateString([], { weekday: "short" });
  return d.toLocaleDateString([], { day: "numeric", month: "short" });
}

function previewOf(m) {
  if (!m) return "No messages yet";
  const who = m.sender_id === me?.id ? "You" : (m.sender_label || "?").split(" · ")[0];
  let what;
  if (m.kind === "text") what = (m.body || "").replace(/\s+/g, " ").slice(0, 120);
  else if ((m.content_type || "").startsWith("image/")) what = "📷 Photo";
  else if ((m.content_type || "").startsWith("video/")) what = "🎬 Video";
  else what = `📎 ${m.file_name}`;
  return `${who}: ${what}`;
}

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
function modal({ title, body, input, after, buttons = [{ label: "OK", value: "ok", primary: true }], onOpen, stacked = false }) {
  const dlg = $("#modal"), form = $("#modalForm");
  form.replaceChildren();
  if (title) form.append(el("h3", { textContent: title }));
  if (body) form.append(typeof body === "string" ? el("p", { textContent: body }) : body);
  let inp;
  if (input) {
    inp = el("input", { value: input.value || "", placeholder: input.placeholder || "", maxLength: input.maxLength || 80 });
    inp.className = "modal-input";
    // Enter = the OK button (otherwise the form would submit with the first button, Cancel)
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); $("#modal").close(buttons.some((b) => b.value === "ok") ? "ok" : "cancel"); }
    });
    form.append(inp);
  }
  if (after) form.append(after);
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

$("#guestBtn").onclick = async () => {
  const btn = $("#guestBtn");
  btn.disabled = true;
  $("#landingErr").textContent = "";
  try { check(await sb.auth.signInAnonymously()); }
  catch (e) { $("#landingErr").textContent = e.message; }
  finally { btn.disabled = false; }
};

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
/** Capital letters, and the dash added after 4 characters, while typing or pasting. */
function codeField(inp) {
  inp.autocapitalize = "characters";
  inp.autocomplete = "off";
  inp.spellcheck = false;
  inp.addEventListener("input", () => {
    const c = normalizeCode(inp.value).slice(0, 8);
    inp.value = c.length > 4 ? prettyCode(c) : c;
  });
}
codeField($("#codeInput"));

$("#joinBtn").onclick = async () => {
  const r = await modal({
    title: "Enter a chat code",
    body: "Get a code on the device that has the chat, with Add device.",
    input: { placeholder: "ABCD-2345", maxLength: 9 },
    buttons: [{ label: "Cancel", value: "cancel" }, { label: "Open chat", value: "ok", primary: true }],
    onOpen: (form) => { const inp = form.querySelector(".modal-input"); inp.classList.add("code-input"); codeField(inp); },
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
  const foot = $("#sideFoot");
  if (isAnon()) {
    btn.textContent = "G";
  } else {
    const photo = me.user_metadata?.avatar_url || me.user_metadata?.picture;
    if (photo) btn.append(el("img", { src: photo, alt: "", referrerPolicy: "no-referrer" }));
    else btn.textContent = firstName()[0].toUpperCase();
  }
  foot.replaceChildren(
    el("div", { className: "foot-title" }, el("span", { className: "online-dot" }), myLabel()),
    el("div", { className: "foot-sub", textContent: isAnon() ? "No account: your chats are kept in this browser only." : `Signed in with Google${me.email ? ` · ${me.email}` : ""}` }));
}

$("#accountBtn").onclick = async () => {
  if (isAnon()) {
    const body = el("div", {},
      el("p", { textContent: "You're using Temp without an account. Your chats live in this browser only: open them on other devices with Add device." }),
      el("p", { className: "muted", textContent: `Without an account: up to ${GUEST_MAX_CHATS} chats at a time, ${GUEST_DURATIONS.at(-1)} hours each, ${GUEST_MAX_MB} MB of files per chat. Sign in with Google for 24-hour chats that show up on all your devices.` }));
    const r = await modal({
      title: "No account", body,
      buttons: [
        { label: "Sign in with Google", value: "google", primary: true },
        { label: "Leave & forget this device", value: "leave", danger: true },
        { label: "Close", value: "cancel" }],
      stacked: true,
    });
    if (r.value === "google") {
      const own = liveChats().filter(isOwner).length;
      if (own) {
        const ok = await modal({
          title: "Switch to Google?",
          body: `The ${own} chat${own > 1 ? "s" : ""} you made without an account will no longer open on this device (${own > 1 ? "they" : "it"} still disappear${own > 1 ? "" : "s"} on time). Download anything you want to keep first.`,
          buttons: [{ label: "Cancel", value: "cancel" }, { label: "Continue", value: "ok", primary: true }],
        });
        if (ok.value !== "ok") return;
      }
      $("#googleBtn").click();
      return;
    }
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
  dropMsgChannel();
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
  loadPreviews();
}

/** Newest message of every live chat, for the list. */
async function loadPreviews() {
  const live = liveChats();
  const rows = await Promise.all(live.map((c) => sb.from("messages")
    .select("id, chat_id, sender_id, sender_label, kind, body, file_name, content_type, created_at")
    .eq("chat_id", c.id).order("created_at", { ascending: false }).limit(1)
    .then(({ data }) => data?.[0])));
  lastMsg.clear();
  rows.forEach((m) => m && lastMsg.set(m.chat_id, m));
  renderChatList();
}
let previewTimer;
const previewsSoon = () => { clearTimeout(previewTimer); previewTimer = setTimeout(loadPreviews, 400); };

function notePreview(m) {
  if (!m?.chat_id || !chats.has(m.chat_id)) return;
  const cur = lastMsg.get(m.chat_id);
  if (cur && ms(cur.created_at) >= ms(m.created_at)) return;
  lastMsg.set(m.chat_id, m);
  renderChatList();
}

function subscribeChats() {
  chatsChannel = sb.channel(`chats-${me.id}`)
    .on("postgres_changes", { event: "*", schema: "public", table: "chats" }, reloadSoon)
    .on("postgres_changes", { event: "*", schema: "public", table: "chat_guests" }, reloadSoon)
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages" }, (p) => notePreview(p.new))
    .on("postgres_changes", { event: "DELETE", schema: "public", table: "messages" }, previewsSoon)
    .subscribe((status) => { if (status === "SUBSCRIBED" && chatsLoaded) reloadSoon(); });
  loadChats();
  cleanupTrash();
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
  checkAutoDownloads();
}

const activity = (c) => Math.max(ms(c.created_at), lastMsg.has(c.id) ? ms(lastMsg.get(c.id).created_at) : 0);
const liveChats = () => [...chats.values()].filter(isLive).sort((a, b) => activity(b) - activity(a));

function renderChatList() {
  const list = $("#chatList");
  list.replaceChildren();
  const all = liveChats();
  const q = chatQuery.trim().toLowerCase();
  const live = q ? all.filter((c) => c.name.toLowerCase().includes(q) || previewOf(lastMsg.get(c.id)).toLowerCase().includes(q)) : all;
  $("#emptyChats").hidden = all.length > 0;
  $("#listLabel").hidden = !all.length;
  $("#listLabel").textContent = q ? (live.length ? "Results" : "No chats match") : "Active chats";
  $("#searchBox").hidden = all.length < 2 && !q;
  if (isAnon()) $("#emptyChats").innerHTML = "No chats yet.<br>Create one with <b>+ New chat</b>, or use <b>Enter code</b> to open one from another device.";
  for (const c of live) {
    const last = lastMsg.get(c.id);
    const auto = isAuto(c.id) ? el("span", { className: "auto-badge", title: "Auto download is on for this device", textContent: "⤓" }) : null;
    const more = el("button", { className: "ghost icon chat-more", type: "button", title: "Options: code, download, rename…", ariaLabel: "Chat options" });
    more.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20"><circle cx="5" cy="12" r="2" fill="currentColor"/><circle cx="12" cy="12" r="2" fill="currentColor"/><circle cx="19" cy="12" r="2" fill="currentColor"/></svg>';
    more.onclick = (e) => { e.stopPropagation(); chatMenu(c.id); };
    const soon = ms(c.expires_at) - Date.now() < 3600e3;
    const R = 25, C = 2 * Math.PI * R;
    const av = el("div", { className: "chat-avatar" + (soon ? " soon" : "") });
    av.innerHTML = `<svg viewBox="0 0 56 56" aria-hidden="true"><circle cx="28" cy="28" r="${R}" class="ring-track"/><circle cx="28" cy="28" r="${R}" class="ring" stroke-dasharray="${C}" stroke-dashoffset="${C * (1 - lifeLeft(c))}"/></svg>`;
    const face = el("span", { className: "face", textContent: initials(c.name) });
    face.style.background = avatarColor(c.id);
    av.append(face);
    const preview = el("div", { className: "chat-preview", textContent: previewOf(last), dir: "auto" });
    if (!last) preview.classList.add("empty");
    const li = el("li", { className: c.id === currentId ? "active" : "" },
      av,
      el("div", { className: "chat-text" },
        el("div", { className: "chat-top" },
          el("div", { className: "chat-name", textContent: c.name, dir: "auto" }),
          el("span", { className: "chat-time", textContent: listTime(last ? last.created_at : c.created_at) })),
        preview,
        el("div", { className: "chat-bottom" },
          el("span", { className: "chat-left" + (soon ? " soon" : ""), textContent: isLive(c) ? `${leftShort(c)} left` : "Expired" }),
          isOwner(c) ? null : el("span", { className: "chat-owner", textContent: `from ${c.owner_name || "someone"}` }),
          auto)),
      more);
    li.onclick = () => openChat(c.id);
    list.append(li);
  }
}

/** Without an account: how many more chats this device may create right now. */
const guestChatsLeft = () => GUEST_MAX_CHATS - liveChats().filter(isOwner).length;

async function createChat(name, hours = durations().at(-1)) {
  if (isAnon() && guestChatsLeft() <= 0) throw new Error(`Without an account you can have ${GUEST_MAX_CHATS} chats at a time. Delete one, or sign in with Google.`);
  const row = check(await sb.from("chats")
    .insert({ name, owner_name: isAnon() ? "Guest" : firstName(), expires_at: new Date(Date.now() + hours * 3600e3).toISOString() })
    .select("*, chat_guests(user_id, label, joined_at)").single());
  chats.set(row.id, row);
  renderChatList();
  return row.id;
}

/** Segmented 3h / 6h / 12h / 24h picker. */
function durationPicker(initial = durations().at(-1)) {
  const box = el("div", { className: "seg", role: "radiogroup" });
  box.value = initial;
  for (const h of durations()) {
    const b = el("button", { type: "button", textContent: `${h}h`, className: h === initial ? "on" : "" });
    b.setAttribute("role", "radio");
    b.onclick = () => {
      box.value = h;
      box.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    };
    box.append(b);
  }
  return box;
}

function switchRow(title, sub, on = false) {
  const input = el("input", { type: "checkbox", className: "switch", checked: on });
  const row = el("label", { className: "switch-row" },
    el("span", {}, el("b", { textContent: title }), el("small", { className: "muted", textContent: sub })), input);
  row.input = input;
  return row;
}

$("#newChatBtn").onclick = async () => {
  if (isAnon() && guestChatsLeft() <= 0) {
    const r = await modal({
      title: "Chat limit reached",
      body: `Without an account you can have ${GUEST_MAX_CHATS} chats at a time. Delete one, or sign in with Google for more.`,
      buttons: [{ label: "OK", value: "cancel" }, { label: "Sign in with Google", value: "google", primary: true }],
    });
    if (r.value === "google") $("#accountBtn").click();
    return;
  }
  const dur = durationPicker();
  const auto = switchRow("Auto download", "Save a .zip of the chat on this device just before it expires", false);
  const r = await modal({
    title: "New chat",
    input: { placeholder: "Name, e.g. Uni files, Work PC, Trip photos", maxLength: 60 },
    after: el("div", { className: "new-opts" }, el("div", { className: "opt-label", textContent: "Disappears after" }), dur, auto,
      isAnon() ? el("p", { className: "muted small-text guest-note", textContent: `No account: up to ${GUEST_DURATIONS.at(-1)} hours and ${GUEST_MAX_MB} MB of files. Sign in with Google for 24-hour chats on all your devices.` }) : null),
    buttons: [{ label: "Cancel", value: "cancel" }, { label: "Create", value: "ok", primary: true }],
  });
  if (r.value !== "ok") return;
  const name = r.input || `Chat ${new Date().toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}`;
  try {
    const id = await createChat(name, dur.value);
    if (auto.input.checked) setAuto(id, true);
    openChat(id);
  } catch (e) { fail(e); }
};

// ---- auto download (a per-device setting, kept in this browser)
const readJSON = (k) => { try { return JSON.parse(localStorage.getItem(k) || "{}"); } catch { return {}; } };
const isAuto = (id) => !!readJSON("temp:autoDl")[id];
function setAuto(id, on) {
  const s = readJSON("temp:autoDl");
  if (on) s[id] = Date.now(); else delete s[id];
  localStorage.setItem("temp:autoDl", JSON.stringify(s));
  renderChatList();
}
const autoBusy = new Set();

async function checkAutoDownloads() {
  if (!me || !chatsLoaded) return;
  const s = readJSON("temp:autoDl");
  const done = readJSON("temp:autoDlDone");
  let pruned = false;
  for (const id of Object.keys(s)) {
    const c = chats.get(id);
    if (!c) {
      if (Date.now() - s[id] > 7 * H24) { delete s[id]; delete done[id]; pruned = true; }
      continue;
    }
    const left = ms(c.expires_at) - Date.now();
    // guests lose access at expiry; owners can still read it until the cleanup job runs
    if (left > AUTO_LEAD || (left <= 0 && !isOwner(c))) continue;
    if (done[id] === c.expires_at || autoBusy.has(id)) continue;
    done[id] = c.expires_at;   // once per expiry time (extending the chat arms it again)
    localStorage.setItem("temp:autoDlDone", JSON.stringify(done));
    autoBusy.add(id);
    toast(`“${c.name}” expires soon: downloading it`);
    downloadZip(id).catch(fail).finally(() => autoBusy.delete(id));
  }
  if (pruned) {
    localStorage.setItem("temp:autoDl", JSON.stringify(s));
    localStorage.setItem("temp:autoDlDone", JSON.stringify(done));
  }
}

// files of deleted/expired chats: remove them from Storage (listed by a database trigger)
async function cleanupTrash() {
  try {
    const paths = check(await sb.rpc("claim_trash", { p_limit: 200 })) || [];
    const list = paths.map((p) => (typeof p === "string" ? p : p.claim_trash)).filter(Boolean);
    if (list.length) await sb.storage.from(BUCKET).remove(list);
  } catch (e) { console.warn("trash cleanup", e); }
}

// refresh countdowns
setInterval(() => {
  if (!me) return;
  renderChatList();
  if (currentId) { renderChatHeader(); renderDetails(); }
  checkAutoDownloads();
}, 30e3);

// ------------------------------------------------------------------ chat view
async function openChat(id) {
  if (!chats.has(id)) return;
  const seq = ++openSeq;
  dropMsgChannel();
  currentId = id;
  localStorage.setItem("temp:lastChat", id);
  exitSelect();
  closeViewer();
  closePdf();
  closeChatSearch();
  msgEls.clear();
  msgData.clear();
  $("#messages").replaceChildren();
  $("#pending").replaceChildren();
  $("#noChat").hidden = true;
  $("#chatPane").hidden = false;
  document.body.classList.add("in-chat");
  renderChatHeader();
  renderChatList();

  online = [];
  renderDetails();
  await channelGone;   // the topic is shared by all devices, so the old one must be gone first
  if (seq !== openSeq) return;
  // subscribe first, then load history (duplicates are ignored by id)
  const ch = sb.channel(`chat-${id}`, { config: { presence: { key: tabKey } } });
  msgChannel = ch
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages", filter: `chat_id=eq.${id}` },
      (p) => addMessage(p.new))
    .on("postgres_changes", { event: "DELETE", schema: "public", table: "messages" },
      (p) => removeMessage(p.old?.id))
    .on("presence", { event: "sync" }, () => {
      if (seq !== openSeq) return;
      const seen = new Map();
      for (const [key, metas] of Object.entries(ch.presenceState())) {
        const m = metas[0];
        if (!m?.label) continue;
        const k = `${m.uid}|${m.label}`;
        if (!seen.has(k) || key === tabKey) seen.set(k, { label: m.label, uid: m.uid, me: key === tabKey || seen.get(k)?.me });
      }
      online = [...seen.values()];
      renderChatHeader();
      renderDetails();
    })
    .subscribe((status) => {
      if (status === "SUBSCRIBED") ch.track({ label: myLabel(), uid: me.id }).catch(() => {});
    });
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
  const nodes = box.querySelectorAll(".msg");
  let before = null;
  if (nodes.length && +nodes[nodes.length - 1].dataset.t > t) {
    before = [...nodes].find((c) => +c.dataset.t > t) || null;
  }
  box.insertBefore(node, before);
  relayoutSoon();
  msgEls.set(m.id, node);
  msgData.set(m.id, m);
  notePreview(m);
  if (!bulk && (nearBottom || m.sender_id === me.id)) scrollToBottom();
}

function removeMessage(id) {
  msgEls.get(id)?.remove();
  relayoutSoon();
  msgEls.delete(id);
  msgData.delete(id);
  if (selected.delete(id)) updateSelection();
  previewsSoon();
  if (!$("#viewer").hidden && viewerList.includes(id)) refreshViewer(id);
}

/** Day separators, sender grouping and the details panel, after messages change. */
let relayoutQueued = false;
function relayoutSoon() {
  if (relayoutQueued) return;
  relayoutQueued = true;
  requestAnimationFrame(() => { relayoutQueued = false; relayout(); });
}
const sameGroup = (a, b) => a && b && a.sender_id === b.sender_id && a.sender_label === b.sender_label
  && new Date(a.created_at).toDateString() === new Date(b.created_at).toDateString()
  && Math.abs(ms(a.created_at) - ms(b.created_at)) < 10 * 60e3;
function dayLabel(t) {
  const d = new Date(t), today = new Date();
  const y = new Date(); y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "long", day: "numeric", month: "short" });
}
function relayout() {
  const box = $("#messages");
  box.querySelectorAll(".day").forEach((d) => d.remove());
  const nodes = [...box.querySelectorAll(".msg")];
  let prevDay = null, prev = null;
  nodes.forEach((n, i) => {
    const m = msgData.get(n.dataset.id);
    const day = new Date(+n.dataset.t).toDateString();
    if (day !== prevDay) {
      box.insertBefore(el("div", { className: "day" }, el("span", { textContent: dayLabel(+n.dataset.t) })), n);
      prevDay = day;
      prev = null;
    }
    const next = nodes[i + 1] && msgData.get(nodes[i + 1].dataset.id);
    n.classList.toggle("first", !sameGroup(prev, m));
    n.classList.toggle("last", !sameGroup(m, next));
    prev = m;
  });
  renderDetails();
  if (!$("#chatSearch").hidden) runChatSearch(true);
}

let pinned = true;   // the user is at the bottom of the chat (so growing content keeps it there)
$("#scroller").addEventListener("scroll", () => {
  const sc = $("#scroller");
  pinned = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 80;
}, { passive: true });

function scrollToBottom() {
  pinned = true;
  const s = $("#scroller");
  requestAnimationFrame(() => (s.scrollTop = s.scrollHeight));
}

function closeChat() {
  openSeq++;
  dropMsgChannel();
  currentId = null;
  exitSelect();
  closeViewer();
  online = [];
  closeChatSearch();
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
  const by = isOwner(c) ? "you" : c.owner_name || "someone";
  const n = online.length;
  t.replaceChildren(el("span", { className: "head-meta" }, "Shared by ", el("b", { textContent: by }),
    n ? ` · ${n} device${n > 1 ? "s" : ""} online` : ""));
  $("#headAvatars").replaceChildren(...online.slice(0, 4).map((d) => letterAvatar(d.label, d.uid)));
  const soon = ms(c.expires_at) - Date.now() < 3600e3;
  const bar = $("#lifebar");
  bar.classList.toggle("soon", soon);
  bar.querySelector("i").style.width = `${100 * lifeLeft(c)}%`;
  bar.querySelector("span").textContent = isLive(c) ? `Disappears in ${leftShort(c)}` : "Expired";
  document.body.classList.toggle("owner", isOwner(c));
  const expired = !isLive(c);
  $("#textInput").disabled = expired;
  $("#sendBtn").disabled = expired;
}

const DL_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 4v11M7 10l5 5 5-5M5 20h14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const extOf = (name) => (name.includes(".") ? name.split(".").pop() : "file").slice(0, 4).toUpperCase();
const isPdf = (m) => m.content_type === "application/pdf" || /\.pdf$/i.test(m.file_name || "");
const isImage = (m) => /^image\/(png|jpe?g|gif|webp|avif|bmp)$/.test(m.content_type || "");

function downloadLink(m, cls = "dl-btn") {
  const a = el("a", { className: cls, rel: "noopener", title: `Download ${m.file_name}`, ariaLabel: `Download ${m.file_name}` });
  a.innerHTML = DL_ICON;
  urlFor(m.storage_path, m.file_name).then((u) => (a.href = u)).catch(() => { a.classList.add("gone"); a.title = "No longer available"; });
  return a;
}

function renderMessage(m) {
  const mine = m.sender_id === me.id;
  const c = chats.get(currentId);
  const wrap = el("div", { className: "msg" + (mine ? " mine" : "") });
  wrap.dataset.id = m.id;
  const bubble = el("div", { className: "bubble" });
  const actions = el("div", { className: "actions" });

  if (m.kind === "file") {
    const type = m.content_type || "";
    const view = isPdf(m) ? el("button", { className: "view-btn", type: "button", textContent: "View" }) : null;
    const fileBar = el("div", { className: "file" + (view ? " openable" : "") },
      el("span", { className: "ext", textContent: extOf(m.file_name) }),
      el("div", { className: "file-info" },
        el("div", { className: "file-name", textContent: m.file_name, title: m.file_name }),
        el("div", { className: "file-size", textContent: `${extOf(m.file_name)} · ${human(m.file_size || 0)}` })),
      view, downloadLink(m));
    if (view) fileBar.onclick = (e) => { if (!e.target.closest("a")) openPdf(m); };
    if (isImage(m) || /^video\//.test(type)) {
      bubble.classList.add("media");
      if (isImage(m)) {
        const img = el("img", { className: "thumb", alt: m.file_name, loading: "lazy" });
        img.dataset.id = m.id;
        img.onclick = () => openViewer(m.id);
        img.onload = () => { if (pinned) scrollToBottom(); };
        urlFor(m.storage_path).then((u) => { img.src = u; })
          .catch(() => { img.alt = "(file no longer available)"; });
        bubble.append(img);
      } else {
        const v = el("video", { className: "thumb", controls: true, preload: "metadata" });
        urlFor(m.storage_path).then((u) => (v.src = u)).catch(() => {});
        bubble.append(v);
      }
    }
    bubble.append(fileBar);
  } else {
    const t = el("div", { className: "text" });
    linkify(t, m.body || "");
    bubble.append(t);
    const copy = el("button", { className: "ghost small", textContent: "Copy", type: "button" });
    copy.onclick = () => copyText(m.body || "");
    actions.append(copy);
    bubble.ondblclick = () => copyText(m.body || "");
  }

  const sel = el("button", { className: "ghost small", textContent: "Select", type: "button" });
  sel.onclick = () => enterSelect(m.id);
  actions.append(sel);
  if (mine || isOwner(c)) {
    const del = el("button", { className: "ghost small danger-text", textContent: "Delete", type: "button" });
    del.onclick = () => deleteMessage(m);
    actions.append(del);
  }
  const [who, ...dev] = (m.sender_label || "?").split(" · ");
  const time = new Date(ms(m.created_at)).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  wrap.append(...[
    el("span", { className: "tick", ariaHidden: "true" }),
    mine ? null : el("div", { className: "sender" }, el("b", { textContent: who }), dev.length ? ` · ${dev.join(" · ")}` : ""),
    el("div", { className: "row" }, mine ? null : letterAvatar(who, m.sender_id, "msg-av"), bubble),
    el("div", { className: "meta" }, el("span", { className: "time", textContent: time }), actions),
  ].filter(Boolean));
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

const autoLabel = (id) => `Auto download before it expires: ${isAuto(id) ? "On" : "Off"}`;

async function chatMenu(id) {
  const c = chats.get(id);
  if (!c) return;
  const owner = isOwner(c);
  const buttons = owner
    ? [
      ...(isLive(c) ? [{ label: "Add device (get a code)", value: "code", primary: true }] : []),
      { label: "Download as .zip", value: "zip" },
      { label: "Select messages", value: "select" },
      { label: autoLabel(id), value: "auto" },
      { label: "Rename", value: "rename" },
      { label: "Change time left", value: "extend" },
      { label: `Devices with access (${guestsOf(c).length})`, value: "devices" },
      { label: "Delete chat", value: "delete", danger: true },
    ]
    : [
      { label: "Download as .zip", value: "zip", primary: true },
      { label: "Select messages", value: "select" },
      { label: autoLabel(id), value: "auto" },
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
    } else if (r.value === "select") {
      if (currentId !== id) await openChat(id);
      enterSelect();
    } else if (r.value === "auto") {
      const on = !isAuto(id);
      setAuto(id, on);
      toast(on ? "This device will save a .zip just before the chat expires (keep Temp open in a tab)" : "Auto download is off");
      if (on) checkAutoDownloads();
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
      const t = await modal({
        title: "Change time left",
        body: `Now: ${timeLeft(c)}. From now on, the chat will last:`,
        buttons: [...durations().map((h) => ({ label: `${h} hours`, value: String(h) })), { label: "Cancel", value: "cancel" }],
        stacked: true,
      });
      const h = +t.value;
      if (!durations().includes(h)) return;
      check(await sb.from("chats").update({ expires_at: new Date(Date.now() + h * 3600e3).toISOString() }).eq("id", id));
      await loadChats();
      toast(`The chat now lasts ${h} more hours`);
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

/** Download a whole chat, or only the messages in `only` (from Select). */
async function downloadZip(id, only = null) {
  const c = chats.get(id);
  if (!c) return;
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ").replace(":", "-");
  const save = (blob, name) => {
    const a = el("a", { href: URL.createObjectURL(blob), download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60e3);
  };
  const msgs = [...(only || await sb.from("messages").select("*").eq("chat_id", id).order("created_at").then(check))]
    .sort((a, b) => ms(a.created_at) - ms(b.created_at));
  if (!msgs.length) return toast("This chat is empty");
  if (!msgs.some((m) => m.kind === "file")) {   // text only: a plain .txt is enough
    save(new Blob([await transcriptHtml(c, msgs, new Map(), new Map())], { type: "text/html;charset=utf-8" }), `${zipSafe(c.name)} ${stamp}.html`);
    return toast("Downloaded");
  }
  toast("Preparing the .zip…");
  const { default: JSZip } = await import("https://cdn.jsdelivr.net/npm/jszip@3.10.1/+esm");
  const zip = new JSZip();
  const used = new Set();
  const unique = (dir, name) => {
    const dot = name.lastIndexOf(".");
    let n = name;
    for (let i = 2; used.has((dir + n).toLowerCase()); i++) n = dot > 0 ? `${name.slice(0, dot)} (${i})${name.slice(dot)}` : `${name} (${i})`;
    used.add((dir + n).toLowerCase());
    return dir + n;
  };
  const fileMsgs = msgs.filter((m) => m.kind === "file");
  const paths = new Map();   // message id -> path inside the zip (missing = could not be downloaded)
  const blobs = new Map();   // message id -> file contents, embedded into chat.html
  let done = 0;
  for (const m of fileMsgs) {
    const type = m.content_type || "";
    const dir = type.startsWith("image/") ? "images/" : type.startsWith("video/") ? "videos/" : "files/";
    const path = unique(dir, zipSafe(m.file_name));
    try {
      const res = await fetch(await urlFor(m.storage_path));
      if (!res.ok) throw new Error(res.status);
      const blob = await res.blob();
      zip.file(path, blob, { binary: true });
      paths.set(m.id, path);
      blobs.set(m.id, blob);
    } catch { /* listed as missing in the transcript */ }
    toast(`Preparing the .zip… ${++done}/${fileMsgs.length} files`);
  }
  const failed = fileMsgs.length - paths.size;
  toast("Preparing the .zip… building chat.html");
  zip.file("chat.html", await transcriptHtml(c, msgs, paths, blobs), { compression: "DEFLATE" });
  // images/videos are already compressed, so files are stored as-is (fast)
  const blob = await zip.generateAsync({ type: "blob", compression: "STORE" });
  save(blob, `${zipSafe(c.name)} ${stamp}.zip`);
  toast(failed ? `Downloaded, but ${failed} file(s) were missing` : `Downloaded ${human(blob.size)}`, failed > 0);
}

// ---- transcripts for the export
const tTime = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const tDay = (t) => new Date(t).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long", year: "numeric" });
const kindWord = (m) => ((m.content_type || "").startsWith("image/") ? "Photo" : (m.content_type || "").startsWith("video/") ? "Video" : "File");

/** Messages split into days, and each day into runs from the same sender. */
function groupForExport(msgs) {
  const days = [];
  for (const m of msgs) {
    const day = new Date(m.created_at).toDateString();
    let d = days[days.length - 1];
    if (!d || d.key !== day) days.push(d = { key: day, t: m.created_at, groups: [] });
    let g = d.groups[d.groups.length - 1];
    if (!g || g.label !== (m.sender_label || "?") || g.sender !== m.sender_id) d.groups.push(g = { label: m.sender_label || "?", sender: m.sender_id, msgs: [] });
    g.msgs.push(m);
  }
  return days;
}

function exportSummary(c, msgs, paths) {
  const files = msgs.filter((m) => m.kind === "file");
  const count = (dir) => [...paths.values()].filter((p) => p.startsWith(dir)).length;
  const folders = [["images/", count("images/")], ["videos/", count("videos/")], ["files/", count("files/")]].filter(([, n]) => n);
  const senders = [...new Set(msgs.map((m) => m.sender_label || "?"))];
  const first = msgs[0].created_at, last = msgs[msgs.length - 1].created_at;
  return [
    ["Exported", `${tDay(Date.now())}, ${tTime(Date.now())}`],
    ["Period", tDay(first) === tDay(last) ? `${tDay(first)}, ${tTime(first)} – ${tTime(last)}` : `${tDay(first)} – ${tDay(last)}`],
    ["Messages", `${msgs.length}${files.length ? ` (${files.length} file${files.length > 1 ? "s" : ""})` : ""}`],
    ["People", senders.join(", ")],
    ...(folders.length ? [["Folders", folders.map(([d, n]) => `${d} (${n})`).join(", ")]] : []),
  ];
}

const EMBED_MAX = 40 * 1024 * 1024;     // files up to this size go inside chat.html
const EMBED_TOTAL = 250 * 1024 * 1024;  // ...as long as chat.html stays below this

const blobToDataUrl = (blob) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});

/** One self-contained page: works even when opened straight from inside the .zip. */
async function transcriptHtml(c, msgs, paths, blobs) {
  const esc = (t) => String(t).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
  const linkified = (t) => esc(t).replace(/(https?:\/\/[^\s<]+[^\s<.,:;"')\]!?])/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
  const href = (p) => p.split("/").map(encodeURIComponent).join("/");
  // embed files (biggest last, so a size cap drops the fewest)
  const data = new Map();
  let total = 0;
  for (const m of [...msgs].filter((x) => blobs.has(x.id)).sort((a, b) => blobs.get(a.id).size - blobs.get(b.id).size)) {
    const b = blobs.get(m.id);
    if (b.size > EMBED_MAX || total + b.size > EMBED_TOTAL) continue;
    const type = m.content_type || b.type || "application/octet-stream";
    data.set(m.id, await blobToDataUrl(new Blob([b], { type })));
    total += b.size;
  }
  const files = [];   // [name, type, dataUrl] for the Open/Save buttons
  let body = "";
  for (const day of groupForExport(msgs)) {
    body += `<div class="day"><span>${esc(tDay(day.t))}</span></div>`;
    for (const g of day.groups) {
      const side = g.sender === me?.id ? "me" : "them";
      body += `<div class="group ${side}"><div class="who">${esc(g.label)}</div>`;
      for (const m of g.msgs) {
        let inner = "";
        if (m.kind === "text") {
          inner = `<div class="text" dir="auto">${linkified(m.body || "")}</div>`;
        } else {
          const type = m.content_type || "";
          const src = data.get(m.id);
          const path = paths.get(m.id);
          if (src && type.startsWith("image/")) inner += `<img src="${src}" alt="${esc(m.file_name)}" class="zoomable">`;
          else if (src && type.startsWith("video/")) inner += `<video src="${src}" controls preload="metadata"></video>`;
          let actions = "";
          if (src) {
            const n = files.push([m.file_name, type, src]) - 1;
            const canOpen = isPdf(m) || type.startsWith("image/") || type.startsWith("text/") || type.startsWith("video/") || type.startsWith("audio/");
            actions = `${canOpen ? `<button data-open="${n}">Open</button>` : ""}<button data-save="${n}">Save</button>`;
          } else if (path) {
            actions = `<a class="btnlike" href="${href(path)}">Open</a>`;
          }
          const note = !path ? " · not included (could not be downloaded)"
            : !src ? ` · too big to put in this page: it is in the ${esc(path.split("/")[0])} folder of the zip` : "";
          inner += `<div class="file"><span class="ext">${esc(extOf(m.file_name))}</span><span class="fn"><span class="name">${esc(m.file_name)}</span><small>${esc(human(m.file_size || 0))}${note}</small></span><span class="acts">${actions}</span></div>`;
        }
        body += `<div class="msg"><div class="bubble${m.kind === "file" ? " media" : ""}">${inner}</div><time>${esc(tTime(m.created_at))}</time></div>`;
      }
      body += `</div>`;
    }
  }
  const summary = exportSummary(c, msgs, paths).filter(([k]) => k !== "Folders").map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("");
  const filesJson = JSON.stringify(files).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(c.name)} · Temp</title>
<style>
:root { --accent: #5b5bf0; --bg: #f4f5fa; --panel: #fff; --line: #e3e5ee; --text: #1b1e2b; --muted: #7b8196; color-scheme: light dark; }
@media (prefers-color-scheme: dark) { :root { --bg: #0f1117; --panel: #171a23; --line: #262a36; --text: #e8eaf2; --muted: #8a90a6; } }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 760px; margin: 0 auto; padding: 24px 16px 60px; }
header { background: var(--panel); border: 1px solid var(--line); border-radius: 16px; padding: 18px 20px; margin-bottom: 8px; }
h1 { margin: 0 0 10px; font-size: 22px; } h1::after { content: " · temp."; color: var(--accent); font-size: 14px; font-weight: 700; }
dl { display: grid; grid-template-columns: auto 1fr; gap: 3px 14px; margin: 0; font-size: 13.5px; } dt { color: var(--muted); } dd { margin: 0; }
.day { text-align: center; margin: 22px 0 6px; } .day span { font-size: 12.5px; font-weight: 600; color: var(--muted); background: var(--panel); border: 1px solid var(--line); padding: 3px 12px; border-radius: 999px; }
.group { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; margin-top: 12px; }
.group.me { align-items: flex-end; }
.who { font-size: 12.5px; color: var(--muted); font-weight: 600; padding: 0 4px; }
.msg { display: flex; align-items: flex-end; gap: 6px; max-width: 85%; } .me .msg { flex-direction: row-reverse; }
time { font-size: 11.5px; color: var(--muted); flex: none; }
.bubble { background: var(--panel); border: 1px solid var(--line); border-radius: 16px; padding: 8px 12px; min-width: 0; overflow-wrap: anywhere; }
.me .bubble { background: var(--accent); border-color: var(--accent); color: #fff; } .me .bubble a { color: #fff; }
.text { white-space: pre-wrap; }
.bubble.media { padding: 6px; width: min(360px, 100%); }
.bubble img, .bubble video { display: block; width: 100%; max-height: 420px; object-fit: cover; border-radius: 11px; background: #0002; }
.bubble video { object-fit: contain; background: #000; }
img.zoomable { cursor: zoom-in; }
.file { display: flex; align-items: center; gap: 10px; padding: 6px; }
.ext { width: 38px; height: 38px; border-radius: 9px; display: grid; place-items: center; font-size: 10.5px; font-weight: 800; background: rgba(127,127,160,.18); flex: none; }
.fn { display: flex; flex-direction: column; min-width: 0; flex: 1; } .name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } .fn small { opacity: .75; }
.acts { display: flex; gap: 6px; flex: none; }
.acts button, .btnlike { font: inherit; font-size: 13px; font-weight: 600; padding: 6px 12px; border-radius: 9px; border: 0; cursor: pointer; text-decoration: none;
  background: color-mix(in srgb, var(--accent) 14%, transparent); color: var(--accent); }
.me .acts button, .me .btnlike { background: rgba(255,255,255,.22); color: #fff; }
#lb { position: fixed; inset: 0; background: rgba(5,6,12,.92); display: none; align-items: center; justify-content: center; cursor: zoom-out; z-index: 9; }
#lb.on { display: flex; } #lb img { max-width: 96vw; max-height: 94vh; object-fit: contain; }
</style></head>
<body><main><header><h1>${esc(c.name)}</h1><dl>${summary}</dl></header>${body}</main>
<div id="lb"><img alt=""></div>
<script>
const FILES = ${filesJson};
function blobOf(n) {
  const [name, type, url] = FILES[n];
  const bin = atob(url.slice(url.indexOf(",") + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: type || "application/octet-stream" }));
}
document.addEventListener("click", (e) => {
  const o = e.target.closest("[data-open]"), s = e.target.closest("[data-save]");
  if (o) window.open(blobOf(+o.dataset.open), "_blank");
  if (s) { const a = document.createElement("a"); a.href = blobOf(+s.dataset.save); a.download = FILES[+s.dataset.save][0]; document.body.append(a); a.click(); a.remove(); }
  if (e.target.classList.contains("zoomable")) { lb.querySelector("img").src = e.target.src; lb.classList.add("on"); }
  else if (e.target.closest("#lb")) lb.classList.remove("on");
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") lb.classList.remove("on"); });
</script></body></html>`;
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

async function createCode(chatId) {
  const code = makeCode();
  check(await sb.from("codes").insert({ code, chat_id: chatId, expires_at: new Date(Date.now() + CODE_TTL).toISOString() }));
  const entry = { code, expires: Date.now() + CODE_TTL };
  codes.set(chatId, entry);
  renderDetails();
  return entry;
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
    codeEl.textContent = "…";
    const entry = await createCode(chatId);
    expires = entry.expires;
    codeEl.textContent = prettyCode(entry.code);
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

// ------------------------------------------------------------------ photo viewer
let viewerList = [];   // image message ids, in chat order
let viewerIdx = 0;

function openViewer(id) {
  viewerList = [...$("#messages").querySelectorAll("img.thumb")].map((i) => i.dataset.id);
  viewerIdx = Math.max(0, viewerList.indexOf(id));
  $("#viewer").hidden = false;
  showViewer();
}

function closeViewer() {
  $("#viewer").hidden = true;
  $("#viewerImg").removeAttribute("src");
}

function refreshViewer(goneId) {
  const cur = viewerList[viewerIdx];
  viewerList = [...$("#messages").querySelectorAll("img.thumb")].map((i) => i.dataset.id);
  if (!viewerList.length) return closeViewer();
  if (cur !== goneId) viewerIdx = Math.max(0, viewerList.indexOf(cur));
  viewerIdx = Math.min(viewerIdx, viewerList.length - 1);
  showViewer();
}

function showViewer() {
  const id = viewerList[viewerIdx];
  const m = msgData.get(id);
  if (!m) return closeViewer();
  const img = $("#viewerImg");
  img.removeAttribute("src");
  img.alt = m.file_name;
  urlFor(m.storage_path).then((u) => { if (viewerList[viewerIdx] === id) img.src = u; }).catch(() => {});
  $("#viewerName").textContent = m.file_name;
  $("#viewerCount").textContent = viewerList.length > 1 ? `${viewerIdx + 1} / ${viewerList.length}` : "";
  const dl = $("#viewerDl");
  dl.removeAttribute("href");
  urlFor(m.storage_path, m.file_name).then((u) => { if (viewerList[viewerIdx] === id) dl.href = u; }).catch(() => {});
  $("#viewerPrev").hidden = viewerIdx === 0;
  $("#viewerNext").hidden = viewerIdx >= viewerList.length - 1;
  // warm up the neighbours so swiping is instant
  for (const n of [viewerIdx - 1, viewerIdx + 1]) {
    const nm = msgData.get(viewerList[n]);
    if (nm) urlFor(nm.storage_path).then((u) => { new Image().src = u; }).catch(() => {});
  }
}

function stepViewer(d) {
  const i = viewerIdx + d;
  if (i < 0 || i >= viewerList.length) return;
  viewerIdx = i;
  showViewer();
}

$("#viewerPrev").onclick = (e) => { e.stopPropagation(); stepViewer(-1); };
$("#viewerNext").onclick = (e) => { e.stopPropagation(); stepViewer(1); };
$("#viewerClose").onclick = closeViewer;
$("#viewer").addEventListener("click", (e) => { if (e.target.id === "viewer" || e.target.id === "viewerStage") closeViewer(); });
let touchX = null, touchY = null;
$("#viewer").addEventListener("touchstart", (e) => {
  if (e.touches.length !== 1) { touchX = null; return; }
  touchX = e.touches[0].clientX; touchY = e.touches[0].clientY;
}, { passive: true });
$("#viewer").addEventListener("touchend", (e) => {
  if (touchX == null) return;
  const dx = e.changedTouches[0].clientX - touchX, dy = e.changedTouches[0].clientY - touchY;
  touchX = null;
  if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) stepViewer(dx < 0 ? 1 : -1);
  else if (dy > 90 && Math.abs(dy) > Math.abs(dx)) closeViewer();   // swipe down closes
});

document.addEventListener("keydown", (e) => {
  if ($("#modal").open) return;
  if (!$("#pdfViewer").hidden) {
    if (e.key === "Escape") closePdf();
    else if ((e.ctrlKey || e.metaKey) && (e.key === "=" || e.key === "+")) { e.preventDefault(); zoomPdf(1.25); }
    else if ((e.ctrlKey || e.metaKey) && e.key === "-") { e.preventDefault(); zoomPdf(0.8); }
    return;
  }
  if (!$("#viewer").hidden) {
    if (e.key === "Escape") closeViewer();
    else if (e.key === "ArrowLeft") stepViewer(-1);
    else if (e.key === "ArrowRight") stepViewer(1);
    else return;
    e.preventDefault();
  } else if (selecting && e.key === "Escape") {
    exitSelect();
  } else if (e.key === "Escape" && !$("#chatSearch").hidden) {
    closeChatSearch();
  }
});

// ------------------------------------------------------------------ select messages
function enterSelect(id) {
  if (!currentId) return;
  selecting = true;
  document.body.classList.add("selecting");
  if (id) selected.add(id);
  updateSelection();
}

function exitSelect() {
  selecting = false;
  selected.clear();
  document.body.classList.remove("selecting");
  updateSelection();
}

function toggleSelected(id) {
  if (!selected.delete(id)) selected.add(id);
  updateSelection();
}

const selectedRows = () => [...selected].map((id) => msgData.get(id)).filter(Boolean)
  .sort((a, b) => ms(a.created_at) - ms(b.created_at));
const canDelete = (m) => m.sender_id === me?.id || isOwner(chats.get(currentId));

function updateSelection() {
  for (const [id, node] of msgEls) node.classList.toggle("selected", selected.has(id));
  const rows = selectedRows();
  $("#selCount").textContent = `${rows.length} selected`;
  $("#selAll").textContent = rows.length && rows.length === msgEls.size ? "None" : "All";
  $("#selCopy").disabled = !rows.some((m) => m.kind === "text");
  $("#selDownload").disabled = !rows.length;
  $("#selDelete").disabled = !rows.some(canDelete);
}

// while selecting, a tap on a message selects it instead of opening links/images
$("#messages").addEventListener("click", (e) => {
  if (!selecting) return;
  const node = e.target.closest(".msg");
  if (!node) return;
  e.preventDefault();
  e.stopPropagation();
  if (Date.now() - longPressAt < 700) return;   // the release of the long press itself
  toggleSelected(node.dataset.id);
}, true);

// long press on a phone starts selecting
let pressTimer, pressStart, longPressAt = 0;
$("#messages").addEventListener("pointerdown", (e) => {
  if (e.pointerType !== "touch" || selecting) return;
  const node = e.target.closest(".msg");
  if (!node) return;
  pressStart = [e.clientX, e.clientY];
  pressTimer = setTimeout(() => {
    longPressAt = Date.now();
    navigator.vibrate?.(15);
    window.getSelection()?.removeAllRanges();
    enterSelect(node.dataset.id);
  }, 500);
});
const cancelPress = () => clearTimeout(pressTimer);
$("#messages").addEventListener("pointerup", cancelPress);
$("#messages").addEventListener("pointercancel", cancelPress);
$("#messages").addEventListener("pointermove", (e) => {
  if (pressStart && Math.hypot(e.clientX - pressStart[0], e.clientY - pressStart[1]) > 10) cancelPress();
});
$("#messages").addEventListener("contextmenu", (e) => { if (Date.now() - longPressAt < 1000 || selecting) e.preventDefault(); });

$("#selCancel").onclick = exitSelect;
$("#selAll").onclick = () => {
  if (selected.size === msgEls.size) selected.clear();
  else for (const id of msgEls.keys()) selected.add(id);
  updateSelection();
};
$("#selCopy").onclick = () => {
  const texts = selectedRows().filter((m) => m.kind === "text").map((m) => m.body);
  if (texts.length) copyText(texts.join("\n\n"));
};
$("#selDownload").onclick = async () => {
  const rows = selectedRows();
  if (!rows.length) return;
  try {
    if (rows.length === 1 && rows[0].kind === "file") {
      const a = el("a", { href: await urlFor(rows[0].storage_path, rows[0].file_name), rel: "noopener" });
      document.body.append(a);
      a.click();
      a.remove();
    } else {
      await downloadZip(currentId, rows);
    }
    exitSelect();
  } catch (e) { fail(e); }
};
$("#selDelete").onclick = async () => {
  const rows = selectedRows();
  const ok = rows.filter(canDelete);
  if (!ok.length) return;
  const skipped = rows.length - ok.length;
  const r = await modal({
    title: `Delete ${ok.length} message${ok.length > 1 ? "s" : ""}?`,
    body: `They are removed for every device.${skipped ? ` ${skipped} message${skipped > 1 ? "s were" : " was"} sent by someone else and will stay.` : ""}`,
    buttons: [{ label: "Cancel", value: "cancel" }, { label: "Delete", value: "ok", danger: true }],
  });
  if (r.value !== "ok") return;
  try {
    check(await sb.from("messages").delete().in("id", ok.map((m) => m.id)));
    ok.forEach((m) => removeMessage(m.id));
    const paths = ok.filter((m) => m.kind === "file").map((m) => m.storage_path);
    if (paths.length) await sb.storage.from(BUCKET).remove(paths);
    exitSelect();
    toast("Deleted");
  } catch (e) { fail(e); }
};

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

/** Plain ASCII extension for the storage key, e.g. ".pdf". */
function storageExt(name) {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).replace(/[^A-Za-z0-9.]/g, "").slice(0, 10).toLowerCase() : "";
}

function upload(path, file, onProgress) {
  const xhr = new XMLHttpRequest();
  let canceled = false;
  const promise = (async () => {
    // make sure the browser can actually read the file (OneDrive placeholders, locked files…)
    try { await file.slice(0, 1).arrayBuffer(); }
    catch { throw new Error(`Can't read ${file.name}. If it's in OneDrive, make sure it's downloaded to this device, then try again.`); }
    // ask for permission first: a refused upload then gives a clear reason
    // instead of the connection being cut halfway through the file
    const { data: signed, error } = await sb.storage.from(BUCKET).createSignedUploadUrl(path);
    if (error) {
      let msg = error.message || "Upload not allowed";
      if (/row-level security|unauthorized/i.test(msg)) {
        msg = `The server refused this file: the chat may have expired, or (for a chat made without an account) be full at ${GUEST_MAX_MB} MB.`;
      }
      throw new Error(msg);
    }
    if (canceled) throw Object.assign(new Error("canceled"), { canceled: true });
    return new Promise((resolve, reject) => {
      xhr.open("PUT", signed.signedUrl);
      xhr.setRequestHeader("apikey", SUPABASE_ANON_KEY);
      xhr.setRequestHeader("x-upsert", "false");
      xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      xhr.onload = () => {
        if (xhr.status < 300) return resolve();
        let msg = `Upload failed (${xhr.status})`;
        try { msg = JSON.parse(xhr.responseText).message || msg; } catch {}
        if (/row-level security|unauthorized/i.test(msg) && xhr.status !== 401) {
          msg = `This chat is full: chats made without an account can hold ${GUEST_MAX_MB} MB of files.`;
        }
        reject(new Error(msg));
      };
      xhr.onerror = () => reject(new Error(`Upload of ${file.name} was cut off. Check your internet connection and try again.`));
      xhr.onabort = () => reject(Object.assign(new Error("canceled"), { canceled: true }));
      xhr.send(file);
    });
  })();
  return { promise, cancel: () => { canceled = true; xhr.abort(); } };
}

async function sendFiles(files, chatId = currentId) {
  if (!chatId) return;
  for (const f of files) {
    if (f.size > MAX_FILE) { toast(`${f.name} is larger than ${human(MAX_FILE)} (free plan limit)`, true); continue; }
    const id = crypto.randomUUID();
    const path = `${chatId}/${id}/file${storageExt(f.name)}`;   // the real name is kept in the message row only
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
      ...(isAnon() && guestChatsLeft() <= 0 ? [] : [{ label: "+ New chat", value: "new", primary: true }]),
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

// ------------------------------------------------------------------ search chats
$("#searchInput").addEventListener("input", (e) => { chatQuery = e.target.value; renderChatList(); });
$("#searchInput").addEventListener("keydown", (e) => {
  if (e.key === "Escape") { e.target.value = ""; chatQuery = ""; renderChatList(); }
  if (e.key === "Enter") $("#chatList li")?.click();
});

// ------------------------------------------------------------------ chat details (right panel, wide screens)
function renderDetails() {
  const c = chats.get(currentId);
  if (!c) return;
  const left = Math.max(0, ms(c.expires_at) - Date.now());
  const h = Math.floor(left / 3600e3), m = Math.floor((left % 3600e3) / 60e3);
  $("#details .time-card").classList.toggle("soon", left < 3600e3);
  $("#dTime").textContent = left ? `${h}:${String(m).padStart(2, "0")}` : "0:00";
  $("#dTimeSub").textContent = left ? "hours · everything is deleted after" : "expired · being deleted";

  // join code (owner only)
  $("#dCodeSec").hidden = !isOwner(c) || !isLive(c);
  renderCodeBox();

  // files, newest first
  const files = [...msgData.values()].filter((x) => x.kind === "file").sort((a, b) => ms(b.created_at) - ms(a.created_at));
  $("#dFilesLabel").textContent = `Files · ${files.length}`;
  $("#dZipBtn").hidden = !files.length;
  const fl = $("#dFiles");
  fl.replaceChildren();
  if (!files.length) fl.append(el("li", { className: "muted small-text", textContent: "Files you send show up here." }));
  for (const f of files) {
    const tile = el("span", { className: "ext", textContent: extOf(f.file_name) });
    if (isImage(f)) urlFor(f.storage_path).then((u) => { tile.textContent = ""; tile.style.backgroundImage = `url("${u}")`; tile.classList.add("pic"); }).catch(() => {});
    const li = el("li", { className: "d-file" }, tile,
      el("div", { className: "file-info" },
        el("div", { className: "file-name", textContent: f.file_name, title: f.file_name }),
        el("div", { className: "muted small-text", textContent: `${human(f.file_size || 0)} · ${(f.sender_label || "?").split(" · ")[0]}` })),
      (isImage(f) || isPdf(f)) ? viewButton() : null,
      downloadLink(f, "dl-btn small"));
    li.onclick = (e) => {
      if (e.target.closest("a")) return;
      if (isImage(f)) openViewer(f.id);
      else if (isPdf(f)) openPdf(f);
      else msgEls.get(f.id)?.scrollIntoView({ behavior: "smooth", block: "center" });
    };
    fl.append(li);
  }

  // devices: who is online now + (for the owner) every device that was added
  const devices = new Map();
  for (const d of online) devices.set(`${d.uid}|${d.label}`, { ...d, on: true });
  for (const g of guestsOf(c)) {
    const k = `${g.user_id}|${g.label}`;
    if (!devices.has(k)) devices.set(k, { label: g.label || "Device", uid: g.user_id, on: false });
  }
  const list = [...devices.values()].sort((a, b) => (!!b.me - !!a.me) || (!!b.on - !!a.on));
  $("#dDevicesLabel").textContent = `Devices · ${list.length}`;
  const dl = $("#dDevices");
  dl.replaceChildren();
  for (const d of list) {
    const [who, ...dev] = d.label.split(" · ");
    dl.append(el("li", { className: "d-device" + (d.on ? " on" : "") },
      letterAvatar(who, d.uid),
      el("span", { className: "d-name" }, el("b", { textContent: d.me ? "You" : who }), dev.length ? ` · ${dev.join(" · ")}` : ""),
      el("span", { className: "online-dot", title: d.on ? "Online now" : "Offline" })));
  }
}

const EYE_ICON = '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="2"/></svg>';
/** "View" button for the files list (the row's click handler opens the viewer). */
function viewButton() {
  const b = el("button", { className: "d-view", type: "button", title: "View", ariaLabel: "View" });
  b.innerHTML = EYE_ICON;
  return b;
}

function renderCodeBox() {
  const box = $("#dCode");
  const entry = codes.get(currentId);
  const left = entry ? entry.expires - Date.now() : 0;
  if (!entry || left <= 0) {
    if (box.dataset.state === "none") return;
    box.dataset.state = "none";
    const b = el("button", { className: "code-get", type: "button", textContent: entry ? "Code expired · get a new one" : "Get a code for another device" });
    b.onclick = async () => { b.disabled = true; try { await createCode(currentId); } catch (e) { fail(e); b.disabled = false; } };
    box.replaceChildren(b);
    return;
  }
  const timer = `expires in ${Math.floor(left / 60e3)}:${String(Math.floor((left % 60e3) / 1e3)).padStart(2, "0")} · works once`;
  if (box.dataset.state === entry.code) { box.querySelector(".code-timer").textContent = timer; return; }
  box.dataset.state = entry.code;
  const copy = el("button", { className: "ghost icon", type: "button", title: "Copy code", ariaLabel: "Copy code" });
  copy.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18"><rect x="8" y="8" width="12" height="12" rx="2.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" fill="none" stroke="currentColor" stroke-width="2"/></svg>';
  copy.onclick = () => copyText(prettyCode(entry.code));
  box.replaceChildren(el("div", { className: "code-box" }, el("span", { className: "code-text", textContent: prettyCode(entry.code) }), copy),
    el("div", { className: "code-timer muted small-text", textContent: timer }));
}
setInterval(() => { if (currentId && codes.has(currentId)) renderCodeBox(); }, 1000);

// hide / show the details panel (remembered on this device)
function setDetailsHidden(hidden) {
  document.body.classList.toggle("details-hidden", hidden);
  localStorage.setItem("temp:detailsHidden", hidden ? "1" : "");
}
setDetailsHidden(localStorage.getItem("temp:detailsHidden") === "1");
$("#hideDetailsBtn").onclick = () => setDetailsHidden(true);
$("#showDetailsBtn").onclick = () => setDetailsHidden(false);

// all files of the chat in one .zip
$("#dZipBtn").onclick = async () => {
  const files = [...msgData.values()].filter((x) => x.kind === "file").sort((a, b) => ms(a.created_at) - ms(b.created_at));
  if (!files.length) return;
  const btn = $("#dZipBtn");
  btn.disabled = true;
  try { await downloadZip(currentId, files); } catch (e) { fail(e); } finally { btn.disabled = false; }
};

// ------------------------------------------------------------------ PDF viewer (PDF.js, works on phones too)
const PDFJS = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build";
let pdfLib = null;
let pdf = null;          // {doc, zoom, seq, pages: [{div, canvas, rendered, task}]}
let pdfSeq = 0;

async function loadPdfLib() {
  if (!pdfLib) {
    pdfLib = await import(`${PDFJS}/pdf.min.mjs`);
    pdfLib.GlobalWorkerOptions.workerSrc = `${PDFJS}/pdf.worker.min.mjs`;
  }
  return pdfLib;
}

async function openPdf(m) {
  const seq = ++pdfSeq;
  closePdf(true);
  $("#pdfViewer").hidden = false;
  $("#pdfName").textContent = m.file_name;
  $("#pdfPage").textContent = "Loading…";
  const dl = $("#pdfDl");
  dl.removeAttribute("href");
  urlFor(m.storage_path, m.file_name).then((u) => { if (seq === pdfSeq) dl.href = u; }).catch(() => {});
  $("#pdfPages").replaceChildren(el("div", { className: "pdf-loading" }, el("div", { className: "spinner" })));
  try {
    const [lib, url] = await Promise.all([loadPdfLib(), urlFor(m.storage_path)]);
    const doc = await lib.getDocument({ url }).promise;
    if (seq !== pdfSeq) return doc.destroy();
    const first = await doc.getPage(1);
    const vp = first.getViewport({ scale: 1 });
    pdf = { doc, zoom: 1, seq, ratio: vp.height / vp.width, pages: [] };
    layoutPdf();
  } catch (e) {
    if (seq !== pdfSeq) return;
    console.error(e);
    $("#pdfPages").replaceChildren(el("div", { className: "pdf-loading" },
      el("p", { textContent: "This PDF could not be shown here." }),
      el("a", { className: "btn", href: dl.href || "#", textContent: "Download it instead", rel: "noopener" })));
    $("#pdfPage").textContent = "";
  }
}

function closePdf(keepOpen = false) {
  if (pdf) {
    pdf.observer?.disconnect();
    pdf.doc.destroy();
    pdf = null;
  }
  if (!keepOpen) { pdfSeq++; $("#pdfViewer").hidden = true; $("#pdfPages").replaceChildren(); }
}

/** Page width in CSS px at the current zoom. */
const pdfWidth = () => Math.max(200, Math.min($("#pdfPages").clientWidth - 24, 900) * pdf.zoom);

function layoutPdf() {
  const box = $("#pdfPages");
  // on zoom/resize keep the same spot in the document; the first layout starts at the top
  const keep = pdf.laidOut && box.scrollHeight ? (box.scrollTop + box.clientHeight / 2) / box.scrollHeight : 0;
  pdf.laidOut = true;
  pdf.observer?.disconnect();
  box.replaceChildren();
  const w = pdfWidth();
  pdf.pages = [];
  pdf.observer = new IntersectionObserver((entries) => {
    for (const en of entries) if (en.isIntersecting) renderPdfPage(+en.target.dataset.n);
  }, { root: box, rootMargin: "600px 0px" });
  for (let n = 1; n <= pdf.doc.numPages; n++) {
    const div = el("div", { className: "pdf-page" });
    div.dataset.n = n;
    div.style.width = `${w}px`;
    div.style.height = `${w * (pdf.pages[n - 2]?.ratio || pdf.ratio)}px`;
    pdf.pages[n] = { div, rendered: false };
    box.append(div);
    pdf.observer.observe(div);
  }
  $("#pdfZoom").textContent = `${Math.round(pdf.zoom * 100)}%`;
  box.scrollTop = keep ? keep * box.scrollHeight - box.clientHeight / 2 : 0;
  updatePdfPage();
}

async function renderPdfPage(n) {
  const p = pdf?.pages[n];
  if (!p || p.rendered) return;
  p.rendered = true;
  const seq = pdf.seq, zoom = pdf.zoom;
  try {
    const page = await pdf.doc.getPage(n);
    if (!pdf || pdf.seq !== seq || pdf.zoom !== zoom) return;
    const w = pdfWidth();
    const base = page.getViewport({ scale: 1 });
    const scale = w / base.width;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const vp = page.getViewport({ scale: scale * dpr });
    const canvas = el("canvas", { width: Math.floor(vp.width), height: Math.floor(vp.height) });
    p.div.style.height = `${w * (base.height / base.width)}px`;
    await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
    if (!pdf || pdf.seq !== seq || pdf.zoom !== zoom) return;
    p.div.replaceChildren(canvas);
  } catch (e) {
    console.warn("pdf page", n, e);
    p.rendered = false;
  }
}

function updatePdfPage() {
  if (!pdf) return;
  const box = $("#pdfPages");
  const mid = box.scrollTop + box.clientHeight / 3;
  let cur = 1;
  for (let n = 1; n <= pdf.doc.numPages; n++) {
    if (pdf.pages[n].div.offsetTop <= mid) cur = n; else break;
  }
  $("#pdfPage").textContent = `Page ${cur} of ${pdf.doc.numPages}`;
}

function zoomPdf(f) {
  if (!pdf) return;
  const z = Math.min(4, Math.max(0.5, Math.round(pdf.zoom * f * 100) / 100));
  if (z === pdf.zoom) return;
  pdf.zoom = z;
  layoutPdf();
}

$("#pdfPages").addEventListener("scroll", updatePdfPage, { passive: true });
$("#pdfClose").onclick = () => closePdf();
$("#pdfIn").onclick = () => zoomPdf(1.25);
$("#pdfOut").onclick = () => zoomPdf(0.8);
let pdfResize;
window.addEventListener("resize", () => {
  if (!pdf) return;
  clearTimeout(pdfResize);
  pdfResize = setTimeout(layoutPdf, 200);
});

// ------------------------------------------------------------------ search in the open chat
const canHighlight = typeof Highlight === "function" && !!CSS.highlights;
let hits = [];      // [{range, node}]
let hitIdx = -1;

function openChatSearch() {
  $("#chatSearch").hidden = false;
  const inp = $("#chatSearchInput");
  inp.focus();
  inp.select();
  if (inp.value) runChatSearch();
}

function closeChatSearch() {
  $("#chatSearch").hidden = true;
  hits = [];
  hitIdx = -1;
  if (canHighlight) { CSS.highlights.delete("chat-hit"); CSS.highlights.delete("chat-hit-now"); }
  document.querySelectorAll(".msg.hit-now").forEach((n) => n.classList.remove("hit-now"));
}

/** Find every occurrence in message texts and file names (newest match first, like other chat apps). */
function runChatSearch(keepPlace = false) {
  const q = $("#chatSearchInput").value.trim().toLowerCase();
  const prevNode = hits[hitIdx]?.node;
  hits = [];
  if (q) {
    for (const node of $("#messages").querySelectorAll(".msg")) {
      for (const part of node.querySelectorAll(".text, .file-name")) {
        const walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
        for (let t = walker.nextNode(); t; t = walker.nextNode()) {
          const text = t.data.toLowerCase();
          for (let i = text.indexOf(q); i !== -1; i = text.indexOf(q, i + q.length)) {
            const range = document.createRange();
            range.setStart(t, i);
            range.setEnd(t, i + q.length);
            hits.push({ range, node });
          }
        }
      }
    }
  }
  if (keepPlace && prevNode) {
    const i = hits.findIndex((h) => h.node === prevNode);
    hitIdx = i >= 0 ? i : hits.length - 1;
  } else {
    hitIdx = hits.length - 1;   // start at the newest
  }
  showHit(!keepPlace);
}

function showHit(scroll = true) {
  const count = $("#chatSearchCount");
  const q = $("#chatSearchInput").value.trim();
  count.textContent = !q ? "" : hits.length ? `${hitIdx + 1} of ${hits.length}` : "No results";
  count.classList.toggle("none", !!q && !hits.length);
  $("#chatSearchPrev").disabled = hits.length < 2;
  $("#chatSearchNext").disabled = hits.length < 2;
  document.querySelectorAll(".msg.hit-now").forEach((n) => n.classList.remove("hit-now"));
  const cur = hits[hitIdx];
  if (canHighlight) {
    CSS.highlights.set("chat-hit", new Highlight(...hits.filter((h) => h !== cur).map((h) => h.range)));
    if (cur) CSS.highlights.set("chat-hit-now", new Highlight(cur.range)); else CSS.highlights.delete("chat-hit-now");
  }
  if (!cur) return;
  cur.node.classList.add("hit-now");
  if (scroll) {
    const el = cur.range.startContainer.parentElement;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
  }
}

function stepHit(d) {
  if (!hits.length) return;
  hitIdx = (hitIdx + d + hits.length) % hits.length;
  showHit();
}

$("#searchBtn").onclick = () => ($("#chatSearch").hidden ? openChatSearch() : closeChatSearch());
$("#chatSearchClose").onclick = closeChatSearch;
$("#chatSearchPrev").onclick = () => stepHit(-1);   // older
$("#chatSearchNext").onclick = () => stepHit(1);    // newer
let searchTimer;
$("#chatSearchInput").addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => runChatSearch(), 120); });
$("#chatSearchInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); stepHit(e.shiftKey ? 1 : -1); }   // Enter walks back in time
  else if (e.key === "Escape") { e.preventDefault(); closeChatSearch(); }
});
