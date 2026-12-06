# temp.

Throw text, images and files between your devices, with no WhatsApp needed. Every chat disappears after **24 hours**.

- **Your own devices** (phone, laptop): sign in once with Google and stay signed in. All your chats appear there live.
- **Any other device** (a work PC, a friend's laptop): no sign-in. On a signed-in device, open a chat and tap **Add device**. You get an 8-character code (for example `K7QM-3XPA`). Type it on the other device and **only that chat** opens there. A code works once and expires after 10 minutes. The device keeps access until the chat expires, until you remove it under *⋯ → Devices*, or until it taps *Leave*.
- Anyone with a Google account can sign in and gets their own private chats.

Features: live sync, name your chats, *Reset to 24h*, copy text with one click, images and video shown inline, drag & drop, paste screenshots with Ctrl+V, files up to 100 MB, dark mode, installable on your phone (*Add to Home screen*). On Android, once installed, Temp also appears in the **Share** menu of other apps.

## How it works

| Part | Role |
|---|---|
| `public/` | The web app (plain HTML/JS, Firebase JS SDK from the CDN, no build step) |
| Firebase Auth | Google sign-in for your devices; anonymous sessions for code-unlocked devices |
| Firestore | `chats/{id}` (name, owner, expiry, guest devices), `chats/{id}/messages`, `codes/{code}` |
| Cloud Storage | Files at `chats/{chatId}/{messageId}/{name}` |
| `functions/` | `redeemCode` (checks a code, rate-limited per IP, single use), `cleanup` (every 15 min deletes expired chats and their files), `onChatDeleted` |
| `firestore.rules`, `storage.rules` | Only the owner and the devices added to a chat can read or write it; guest devices lose access when the chat expires |

## Setup (one time, about 10 minutes)

1. Go to <https://console.firebase.google.com>, click **Create a project** and name it, e.g. `temp-badir`. Analytics is not needed.
2. **Upgrade to the Blaze plan** (*Upgrade*, bottom-left). Firebase requires it for Cloud Storage and Cloud Functions. Personal use stays inside the free monthly quota (5 GB stored, 2M function calls), so the bill is normally $0. Set a **budget alert** of e.g. $1 when asked.
3. **Build → Authentication → Get started.** Enable **Google** and **Anonymous**.
4. **Build → Firestore Database → Create database.** Start in *production mode* and pick a region near you, e.g. `eur3` or `europe-west`.
5. **Build → Storage → Get started.** Use the same region.
6. In a terminal, in this folder:
   ```
   firebase use --add            (pick your project, alias: default)
   cd functions && npm install && cd ..
   firebase deploy
   ```
   If the deploy asks to let Storage rules read Firestore, answer **yes**.
7. Open `https://<your-project-id>.web.app` on your phone, sign in, then use the browser menu → **Add to Home screen**. Do the same on your laptop.

To use your own domain (e.g. `temp.yourname.com`), go to *Hosting → Add custom domain*, then add that domain under *Authentication → Settings → Authorized domains*.

## Local testing

`firebase emulators:start` (needs Java 11+), then open <http://localhost:5000>.
