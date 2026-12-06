// Cloud Functions for Temp:
//  - redeemCode: a device enters a one-time code and gains access to exactly one chat
//  - cleanup:    every 15 minutes, deletes expired chats (messages + files) and stale codes
//  - onChatDeleted: when a chat document is deleted, removes its messages and files
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onDocumentDeleted } = require("firebase-functions/v2/firestore");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
const { getStorage } = require("firebase-admin/storage");
const crypto = require("crypto");

initializeApp();
const db = getFirestore();

const MAX_ATTEMPTS = 10;            // wrong/right attempts per IP ...
const WINDOW_MS = 15 * 60 * 1000;   // ... per 15 minutes

async function rateLimit(ip) {
  const key = crypto.createHash("sha256").update(String(ip || "unknown")).digest("hex").slice(0, 40);
  const ref = db.doc(`rateLimits/${key}`);
  const now = Date.now();
  await db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    let d = snap.exists ? snap.data() : null;
    if (!d || now - d.windowStart > WINDOW_MS) d = { count: 0, windowStart: now };
    if (d.count >= MAX_ATTEMPTS) {
      throw new HttpsError("resource-exhausted", "Too many attempts. Try again in 15 minutes.");
    }
    t.set(ref, { count: d.count + 1, windowStart: d.windowStart });
  });
}

exports.redeemCode = onCall(async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  await rateLimit(req.rawRequest?.ip);

  const code = String(req.data?.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const label = String(req.data?.label || "Device").slice(0, 60);
  if (!/^[A-Z2-9]{8}$/.test(code)) throw new HttpsError("invalid-argument", "That code doesn't look right.");

  const uid = req.auth.uid;
  return db.runTransaction(async (t) => {
    const codeRef = db.doc(`codes/${code}`);
    const codeSnap = await t.get(codeRef);
    if (!codeSnap.exists || codeSnap.data().expiresAt.toMillis() < Date.now()) {
      throw new HttpsError("not-found", "Wrong or expired code. Make a new one on your signed-in device.");
    }
    const { chatId } = codeSnap.data();
    const chatRef = db.doc(`chats/${chatId}`);
    const chatSnap = await t.get(chatRef);
    if (!chatSnap.exists || chatSnap.data().expiresAt.toMillis() < Date.now()) {
      throw new HttpsError("not-found", "This chat has expired.");
    }
    const chat = chatSnap.data();
    if (chat.ownerUid !== uid) {
      t.update(chatRef, {
        guestUids: FieldValue.arrayUnion(uid),
        [`guests.${uid}`]: { label, joinedAt: Timestamp.now() },
      });
    }
    t.delete(codeRef); // one-time use
    return { chatId, name: chat.name };
  });
});

async function purgeChatContents(chatId) {
  await db.recursiveDelete(db.collection(`chats/${chatId}/messages`));
  try {
    await getStorage().bucket().deleteFiles({ prefix: `chats/${chatId}/` });
  } catch (e) {
    console.warn(`storage cleanup for ${chatId}:`, e.message);
  }
}

exports.onChatDeleted = onDocumentDeleted("chats/{chatId}", (event) => purgeChatContents(event.params.chatId));

exports.cleanup = onSchedule("every 15 minutes", async () => {
  const now = Timestamp.now();

  const expired = await db.collection("chats").where("expiresAt", "<", now).get();
  for (const d of expired.docs) {
    await purgeChatContents(d.id);
    await d.ref.delete();
  }

  const codes = await db.collection("codes").where("expiresAt", "<", now).get();
  const limits = await db.collection("rateLimits").where("windowStart", "<", Date.now() - WINDOW_MS).get();
  const writer = db.bulkWriter();
  [...codes.docs, ...limits.docs].forEach((d) => writer.delete(d.ref));
  await writer.close();

  console.log(`cleanup: ${expired.size} chats, ${codes.size} codes, ${limits.size} rate-limit docs`);
});
