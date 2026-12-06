# temp.

Throw text, images and files between your devices, with no WhatsApp needed. Every chat disappears after **24 hours**.

- **Your own devices** (phone, laptop): sign in once with Google and stay signed in. All your chats appear there live.
- **Any other device** (a work PC, a friend's laptop): no sign-in. On a signed-in device, open a chat and tap **Add device**. You get an 8-character code (for example `K7QM-3XPA`). Type it on the other device and **only that chat** opens there. A code works once and expires after 10 minutes. The device keeps access until the chat expires, until you remove it under *⋯ → Devices*, or until it taps *Leave*.
- Anyone with a Google account can sign in and gets their own private chats.

Features: live sync, name your chats, *Reset to 24h*, copy text with one click, images and video shown inline, drag & drop, paste screenshots with Ctrl+V, files up to 50 MB, dark mode, installable on your phone (*Add to Home screen*). On Android, once installed, Temp also appears in the **Share** menu of other apps.

**100% free, no card:** [Supabase](https://supabase.com) free plan (database, sign-in, live sync, 1 GB of files) plus GitHub Pages for the website.

## How it works

| Part | Role |
|---|---|
| `docs/` | The web app (plain HTML/JS, no build step), served by GitHub Pages |
| `docs/config.js` | Your Supabase project URL and public *anon* key |
| `supabase/schema.sql` | Tables, security rules (RLS), the `redeem_code` function, the private `temp` file bucket and a cleanup job every 15 minutes |

Security: only a chat's owner and the devices added with a code can read it or send to it. A guest device loses access when the chat expires. Codes are single-use, expire after 10 minutes, and each device gets at most 10 tries per 15 minutes. Files sit in a private bucket and are shown through short-lived signed links.

## Setup (one time, about 15 minutes, no card)

### 1. Supabase project
1. Sign up at <https://supabase.com> (e.g. with GitHub), then click **New project**. Name it `temp`, pick a region near you, and generate a database password (you won't need it again).
2. Go to **SQL Editor → New query**, paste all of [`supabase/schema.sql`](supabase/schema.sql) and click **Run**.
3. Go to **Authentication → Sign In / Providers** and turn on **Allow anonymous sign-ins**. Guest devices use these.
4. Go to **Authentication → URL Configuration**:
   - **Site URL:** `https://badirzoabi.github.io/Temp/`
   - **Redirect URLs:** add `https://badirzoabi.github.io/Temp/`
5. Go to **Project Settings → API** (or *Connect*). Copy the **Project URL** and the **anon / publishable key** into `docs/config.js`.

### 2. Google sign-in (free, no card)
1. Go to <https://console.cloud.google.com>, create a project (e.g. `temp`), then open **APIs & Services → OAuth consent screen**. Choose *External*, app name *Temp*, and enter your email.
2. Under **Audience**, click **Publish app** so any Google account can sign in. Alternatively, keep it in *Testing* and add your friends' emails as test users.
3. Go to **Credentials → Create credentials → OAuth client ID → Web application**.
   - **Authorized JavaScript origins:** `https://badirzoabi.github.io`
   - **Authorized redirect URIs:** the callback URL shown in Supabase under *Authentication → Providers → Google*, which looks like `https://<project>.supabase.co/auth/v1/callback`
4. Paste the **Client ID** and **Client secret** into Supabase (*Providers → Google*), turn the provider on, and save.

### 3. Website on GitHub Pages
In the GitHub repo, go to **Settings → Pages**. Set *Source* to **Deploy from a branch**, then choose branch **main** and folder **/docs**, and click **Save**. After about a minute the app is live at <https://badirzoabi.github.io/Temp/>.

Open it on your phone, sign in, then use the browser menu → **Add to Home screen**.

### Free plan notes
- Files are limited to 50 MB each and 1 GB in total. Expired chats are cleaned up automatically.
- Supabase pauses a free project after 7 days with no use at all. Restore it with one click in the dashboard.
- To scale up later, switch the Supabase project to a paid plan. No code changes are needed.
