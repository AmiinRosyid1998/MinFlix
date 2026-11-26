# Publishing MinFlix

Step-by-step to publish to the **VS Code Marketplace** (and optionally **Open VSX** for
VSCodium / Cursor / Windsurf). The account/token steps you must do yourself; the rest is scripted.

> ⚠️ **Read first — content policy.** Microsoft's Marketplace has removed extensions seen as
> facilitating access to pirated content. MinFlix is a neutral player for an open protocol, and the
> README is intentionally neutral (it does **not** bundle or recommend torrent addons, and defaults
> to public metadata + legal subtitles only). Keep it that way in the public listing: don't name or
> link torrent/piracy addons in the description, screenshots, tags, or README. That's your best
> protection against takedown.

---

## VS Code Marketplace

### 1. Create a publisher
1. Go to <https://marketplace.visualstudio.com/manage> and sign in with a Microsoft account.
2. **Create publisher** → choose a **publisher ID** (lowercase, unique, e.g. `amiinrosyid`) and a display name.
   - The ID is permanent and becomes part of your extension id: `<publisher>.minflix`.

### 2. Create a Personal Access Token (PAT)
1. Go to <https://dev.azure.com> (same Microsoft account) and create an organization if asked.
2. Top-right avatar → **Personal access tokens** → **New Token**.
3. Settings:
   - **Organization:** `All accessible organizations`
   - **Expiration:** up to 1 year
   - **Scopes:** click *Show all scopes* → **Marketplace → Manage** (checked)
4. **Create** and **copy the token** (shown once — save it somewhere safe).

### 3. Put your publisher id in the manifest
Edit `package.json`:
```json
"publisher": "amiinrosyid"   // <- your real publisher ID (replace "local-dev")
```

### 4. Log in and publish
```bash
npx vsce login amiinrosyid     # paste the PAT when prompted (once per machine)
npm run publish                # typecheck + build + upload the current version
```
First publish uses the current `version` (0.0.x). The extension appears on the Marketplace in a few
minutes; users who install it get **auto-updates**.

### 5. Shipping updates later
Bump the version and publish — no manual `.vsix` needed:
```bash
npm run publish:patch          # 0.0.4 -> 0.0.5, build + upload
# or: npx vsce publish minor | major
```

---

## Open VSX (optional — for VSCodium, Cursor, Windsurf, Gitpod)
1. Sign in at <https://open-vsx.org> with GitHub, then **Settings → Access Tokens** → generate one.
   (You may also need to sign the publisher agreement once via `npx ovsx create-namespace`.)
2. Publish:
   ```bash
   npm i -D ovsx
   npx ovsx publish -p <open-vsx-token>
   ```

---

## Checklist before first publish
- [ ] `publisher` in `package.json` is your real publisher ID (not `local-dev`).
- [ ] `version` is the one you want to ship.
- [ ] `README.md` + screenshots look right (they render on the listing page).
- [ ] Listing stays neutral (no torrent/piracy addon names or links).
- [ ] `npm run build` passes clean.
