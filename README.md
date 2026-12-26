# ZEPHIR://

**Private chat that runs on your own PC.** Invite only. End-to-end encrypted. Messages live in RAM and self-destruct.

- **Group messages** vanish **10 minutes after they are sent**.
- **Direct messages** vanish **10 minutes after the other person reads them**. Unread DMs are gone after 24 hours.
- **Nothing is written to disk**: not on the server, not on the phone. Quit the server and every message is wiped.
- **Alerts on Android**: sound, vibration and a notification that says who wrote, never what. The app stays connected by itself, with no Google push service. **Quit** in its ongoing notification stops it.
- True-black terminal look, full emoji, and your own text colour.

## Install (Windows PC = the server)

1. Download **`Zephir-Setup.exe`** from [Releases](https://github.com/Succuby/zephir/releases) and run it. No admin rights needed.
2. Install **[Tailscale](https://tailscale.com/download/windows)** and sign in. It gives your PC a public HTTPS address (Tailscale Funnel), so you need no port forwarding. The first time, Tailscale may ask you to allow Funnel for your account. Zephir shows the link.
3. Zephir opens in your browser. Pick your name. You are the owner.

Zephir then sits in the tray. **Quit** from the tray icon wipes all messages.

## Invite people

| You want | Do this | They do this |
|---|---|---|
| A private 1-to-1 chat | **+ INVITE** → copy the DM link → send it privately | Tap the link → pick a name → chatting |
| A permanent group | **+ GROUP** → show the **QR code** | Scan it with the phone camera → pick a name → in the group for good |

On Android, the invite page offers **Zephir.apk** (served by your own server) and an **Open in app** button. Any browser works too, on a phone or a PC.

Links and QR codes work while your PC and Zephir are running.

## How it works

```
 phone / browser ──HTTPS──> Tailscale Funnel ──> 127.0.0.1:18842  Zephir (Node)
                                                  127.0.0.1:18841  owner page (this PC only)
```

- **Encryption.** Each device makes its own P-256 keys in the browser (WebCrypto). Private keys never leave the device. Every message gets a fresh AES-256-GCM key, wrapped for each member with ECDH + HKDF and signed with ECDSA. The server only stores and forwards ciphertext.
- **No key swapping.** A user's ID *is* the SHA-256 of their public keys. Invite links carry the inviter's key fingerprint, so a tampering server is caught when you join. DMs show a **safety code** both people can compare.
- **RAM-only.** Messages are held as `Buffer`s, zero-filled (`fill(0)`) when they expire, and wiped on shutdown (`server/ephemeral.js`). Messages never touch disk.
- **On disk (account data only)**, in `%APPDATA%\Zephir\state.json`: names, public keys, text colours, group membership, and invite records. Nothing else.
- **No passwords.** Devices log in by signing a one-time challenge.

### Honest limits

- RAM can be paged to disk by the operating system (Windows pagefile, Linux swap). If that matters to you, turn off the pagefile or use encrypted swap.
- There is no forward secrecy between messages, as there is with Signal's ratchet. Messages are short-lived on the server, but someone who recorded the encrypted traffic *and* later stole a device's private key could decrypt what they recorded.
- The account data shows who is in which group and who has a DM with whom.
- Anyone holding an invite link or QR code can join with it. Share them privately. Rotate a group QR if it leaks.

## Folder layout

```
Zephir-Setup.exe   Windows installer (built, see Releases)
Zephir.apk         Android app (built, see Releases)
Start Zephir.bat   run from source (developers)
server/            Node server: ephemeral.js, state.js, auth.js, funnel.js, index.js
public/            web client: app.js, crypto.js, style.css
android/           Android app (Java, WebView shell, FLAG_SECURE, no cache)
installer/         Launcher.cs (tray), Setup.cs (installer), build.ps1
test/              node --test suites (crypto + server end to end)
docs/PRD-ZEPHIR.md original product requirements
```

## Build

```powershell
npm ci
npm test
cd android; .\gradlew.bat assembleRelease; cd ..   # then copy app\build\outputs\apk\release\app-release.apk to Zephir.apk
.\installer\build.ps1                               # makes Zephir-Setup.exe (bundles Zephir.apk if present)
```

## License

AGPL-3.0. Zephir began as a fork of [ancsemi/Haven](https://github.com/ancsemi/Haven) and was rebuilt as a small, RAM-only core. Haven's code remains in this repository's history. Because Zephir is AGPL, anyone who uses your server is entitled to its source. This repository is that source.
