# Host-Caster for Windows, Mac and Linux

The desktop app is the same Host-Caster as [app.host-caster.com](https://app.host-caster.com): you sign in to the same
account, your hosts, stations, songs and plan sync with the web and your phone, and the plans with Host-Caster AI and
voices work the same. On top of that it does two things a web page cannot:

- **Use your ChatGPT plan** as your hosts' brain (Sign in with ChatGPT). Off unless you turn it on, see below.
- **AI and voices on your computer or home network**: Ollama, LM Studio, Kokoro and any other OpenAI-compatible model
  or voice at a plain `http://` address. A web page served over https may not call them; the desktop app can.

Everything else (stations, hosts, the radio, songs from this computer, YouTube, internet radio) is the web app.

## Download and open it

Get it from the Download page, [host-caster.com/download](https://host-caster.com/download/#desktop), or from the
Releases page of Host-Caster's GitHub repository (every file, with its SHA-256 in `SHA256SUMS.txt`).

The builds are not signed yet, so Windows and macOS ask once before they open it. That is expected for a new app from
a small developer; the steps below are the safe way through.

### Windows (10 and 11)

1. Download `Host-Caster-Setup-<version>-x64.exe`.
2. Open it. If you see **"Windows protected your PC"**, click **More info**, then **Run anyway**.
3. Pick where to install (or keep the suggestion) and finish. Host-Caster is in the Start menu and on the desktop.

If your browser says the file "is not commonly downloaded", open the browser's download list, choose the three dots
next to the file and pick **Keep** (Edge: **Keep anyway**).

No install: `Host-Caster-<version>-win-x64.zip` is the same app to unzip anywhere; open `Host-Caster.exe` inside (the
same "Windows protected your PC" steps apply).

### macOS (12 Monterey and later, Apple silicon and Intel)

1. Download `Host-Caster-<version>-mac-universal.dmg`, open it and drag **Host-Caster** into **Applications**.
2. Open Host-Caster from Applications. macOS says it "cannot be opened because Apple cannot check it for malicious
   software" (newer versions: "could not verify"), because it is not notarized by Apple yet. Click **Done** (or **OK**).
3. Open **System Settings**, **Privacy & Security**. Scroll down to the message about Host-Caster and click
   **Open Anyway**, then confirm with your password and click **Open**.
   - On macOS 14 and earlier you can instead Control-click (or right-click) Host-Caster in Applications, choose
     **Open**, then **Open** again.
4. From then on it opens normally.

If macOS says the app "is damaged and can't be opened", the download was quarantined in a way Settings cannot clear.
Open **Terminal** and run `xattr -dr com.apple.quarantine /Applications/Host-Caster.app`, then open it again.

### Linux (64-bit)

- **AppImage** (any distribution): download `Host-Caster-<version>-linux-x86_64.AppImage`, make it executable
  (Files: Properties, Permissions, "Allow executing file as program", or `chmod +x Host-Caster-*.AppImage`) and open it.
  Ubuntu 22.04 and later need FUSE 2 for AppImages: `sudo apt install libfuse2t64` (22.04: `libfuse2`). Without it,
  start it with `--appimage-extract-and-run`. The first start adds a hidden menu entry so `hostcaster://` sign-in
  links come back to it.
- **Debian, Ubuntu, Mint** (.deb): double-click it and choose Install in the software center, or
  `sudo apt install ./Host-Caster-<version>-linux-amd64.deb`. Host-Caster is in the app menu; **Update now** opens
  each new version in the same installer (see [Updates](#updates)).

## Signing in

Choose **Continue with Google**, **Continue with X** or **Continue with Apple**: your normal browser opens, you sign in
there, and the browser hands you back to Host-Caster (it may ask "Open Host-Caster?": allow it). Or choose
**Continue with email** and type the code from the email right in the app. Plans bought on the website work here, and
the plan page here opens Stripe in your browser and comes back the same way.

Pointing the app at your own Host-Caster server: Settings, Account, Server.

**Notion** (Settings, Connections) works the same way: Connect Notion opens Notion in your browser, you pick the pages
there, and the browser hands you back to Host-Caster with a `hostcaster://notion` link. The Talk mix (each station) and
What your hosts can see (Settings) are the same as on the web.

## Playing

- Music keeps playing when the window is minimized or hidden. Closing the window keeps Host-Caster running in the tray
  (see below); **Quit** in the tray menu or **File, Quit** ends it. On a Mac it keeps playing until you choose Quit,
  like Music.
- **YouTube songs play only while Host-Caster is on screen**, with the YouTube player visible (YouTube's rules for
  apps). When the window is minimized or hidden the YouTube song pauses and songs that may play in the background go
  first; when the window is back, YouTube plays on.
- Media keys and the system's media controls (Windows media overlay, macOS Now Playing, Linux MPRIS) control
  Host-Caster.

## The tray and starting with your computer

**Settings, Desktop app, Keep Host-Caster running.**

- **Keep running in the tray when I close the window** (on by default). Closing the window hides it; Host-Caster keeps
  playing and, with Your devices sharing on, your other devices can keep playing this computer's music. The tray icon
  (Windows: the notification area, Linux: the status icons of your panel, Mac: the menu bar) has **Show Host-Caster**
  and **Quit**; clicking the icon opens the window on Windows and Linux. The first time you close the window, a
  notification says it is still running. Opening Host-Caster again (Start menu, app menu, Dock) also brings the window
  back. Turn it off and closing the window quits, as before. On a Mac the switch shows the menu bar icon; closing the
  window always keeps Host-Caster in the Dock until you quit.
- **Open Host-Caster when I sign in to this computer** (off by default). It starts in the tray, without a window, so
  your music is ready for your other devices. Windows and macOS list it in their startup apps (Windows: Settings,
  Apps, Startup; macOS: System Settings, General, Login Items), where you can also turn it off. On Linux it is the file
  `~/.config/autostart/host-caster.desktop` (it starts the AppImage or the installed app with `--hidden`, follows the
  AppImage when you move it, and is removed when you turn the switch off).
- **Linux desktops without a tray.** GNOME shows tray icons only with the AppIndicator extension (Ubuntu has it on by
  default; on Fedora and others install "AppIndicator and KStatusNotifierItem Support"). Without a tray, closing the
  window quits Host-Caster and Settings says so; started at sign-in, it opens minimized instead. `HOSTCASTER_TRAY=on`
  or `off` in the environment overrides the check.
- Starting it by hand with `--hidden` (for example `host-caster --hidden`) also starts it in the tray.

## Your devices: playing music between your computers and phones

With **Settings, Your devices** set up, your other devices signed in to the same account play this computer's music
while Host-Caster runs here, also from the tray (the desktop app serves all day; the Android app while it is open or
playing; the website only plays). The songs go straight from one device to the other, encrypted with a key only your
devices have; Host-Caster's servers never store them.

This computer plays songs from your other devices the same way: the app asks the other device for the bytes the player
needs (seeking asks for the part it jumps to) and hands them to the player at a local address inside the app
(`app://host-caster/_remote/...`). Nothing listens on the network for it, and only the app's own window can answer
those addresses. The name this computer suggests for itself is its computer name, or "Windows PC", "Mac" or "Linux
PC" when the system made that name up; rename it in Your devices.

## Use your ChatGPT plan (off by default)

**Settings, Desktop app, "ChatGPT plan brains on this computer".** Then Settings, Brains, Add a brain, **Use your
ChatGPT plan**, **Continue with ChatGPT**: your browser opens ChatGPT, you allow Host-Caster to use your plan, and the
browser comes back to Host-Caster on this computer. Pick a model, Test, Save, and give your hosts that brain.

- The ChatGPT sign-in is kept **only on this computer**, locked with the system keychain (Keychain on macOS, Windows
  data protection, the Secret Service keyring on Linux; without a keyring Linux gets basic protection in a file only you
  can read, and Settings says so). It never goes to Host-Caster's servers or to your other devices.
- **Your phone, tablet and other devices** use the brain through this computer while Host-Caster is open here: the
  brain's **Runs on** names this computer (set when you add it here, or the first time it answers here; change it in the
  brain's sheet). Their hosts' chats go to this computer over Your devices, end-to-end encrypted, and only the chat
  (with this computer's model for that brain) goes to ChatGPT; "Let my other devices use the models on this computer"
  (Settings, Your devices) turns it off. When this computer is offline they say so and use the brain's fallback.
- Usage counts against your ChatGPT plan's limits; Host-Caster does not charge for it.

**Why it is off by default.** OpenAI's Sign in with ChatGPT lets open-source apps that run locally use a person's
ChatGPT plan without approval, and asks paid or remotely hosted apps to apply first. Host-Caster's desktop app is open
source (AGPL-3.0) and runs the ChatGPT part entirely on your computer, but it comes from the same owner as a paid
hosted service, and OpenAI does not say how that case counts. Until OpenAI confirms it (through its interest form,
https://openai.com/form/sign-in-with-chatgpt-interest/), the option is fully built and yours to turn on. What OpenAI
publishes (checked 2026-10-31):

- "These docs explain ChatGPT plan usage for open-source and locally hosted apps. If you're interested in offering it
  in a paid or remotely hosted app, complete the interest form."
  https://developers.openai.com/siwc/token-sharing-open-source
- "If you're building a paid or remotely hosted app, join the waitlist to request access before offering it to users."
  https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt
- "If you're a commercial partner interested in integrating Sign in with ChatGPT, with or without token sharing,
  please complete this interest form." https://help.openai.com/en/articles/20001542
- Tokens: "Keep access, refresh, and retained ID tokens in protected local or self-hosted runtime storage. Keep tokens
  out of browser storage..." https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions
- Callback: an `http://127.0.0.1:<port>/auth/callback` loopback ("Do not substitute with localhost").
  https://developers.openai.com/siwc/token-sharing-open-source/sign-in
- OpenAI's DevKit (`@siwc/local`, `@siwc/react`) is under a noncommercial license, so Host-Caster implements the
  protocol from the docs instead. https://github.com/openai/sign-in-with-chatgpt-devkit/blob/main/LICENSE

How the app follows those rules: it registers itself as "Host-Caster" with dynamic client registration, keeps one
stable opaque agent host id per installation, uses a 127.0.0.1 callback on this computer, keeps tokens out of the page
(the main process holds them, sealed by the keychain), and calls the public Responses API directly from this computer.

## AI and voices on your computer or network

Add them in Settings, Brains and Settings, Voices with their address, for example `http://localhost:11434/v1` for
Ollama, `http://localhost:1234/v1` for LM Studio, `http://localhost:8880/v1` for Kokoro, or the address of another
computer on your network. They work while this computer can reach them; they sync to your other devices as entries,
and there they work only if that device can reach the same address.

## Updates

Host-Caster looks for a new version a few seconds after it starts and every 3 hours, again soon after a check that
failed (no network yet) and after the computer wakes up (Settings, Desktop app can turn that off or check now). When
there is one it says "A new version is ready", on Home and in Settings, Desktop app. Nothing installs until you click.

**Downloads by itself** (Windows installed with the Setup, the Linux AppImage and the .deb; Settings, Desktop app:
"Download updates by themselves", on unless you turn it off): as soon as a new version is found, Host-Caster downloads
it in the background and checks it, shows how far it is, then says "Downloaded and checked: ready to install" with
**Restart to update** (**Install** for the .deb). A connection that drops is tried again by itself and the download goes
on from where it stopped, also after Host-Caster was closed; a download that still fails is tried again later. Clicking
before it is done waits for that same download.

**Update now / Restart to update**: Host-Caster uses the file it downloaded (or downloads it now, with how far it is in
percent and MB), checks it again (its size and SHA-256 must match what the release published; otherwise it refuses and
says why), and then:

- **Windows**: runs the installer silently over your install, in the folder you chose, without an admin prompt, quits
  (also out of the tray) and the new version starts by itself.
- **AppImage**: puts the new AppImage in place of the old one (same file name and place, so your shortcuts keep
  working; the old file is replaced in one step, never half-written) and restarts. If Host-Caster can't write to the
  AppImage's folder, it saves the new one to your Downloads folder and says so: open it to finish.
- **.deb**: opens the new .deb in your system's installer: choose Install (or Upgrade), then start Host-Caster again.
  Or in a terminal: `sudo apt install <the path it shows>`. Host-Caster never runs `sudo` itself.

It waits while a call is on (finish the call first). If something goes wrong it says what, with **Try again** and
**Download instead**. After the update, the new version says "Updated to <version>" once.

**Download** (always there, the only button on macOS and in the Windows zip) opens the Download page in your browser
with the file for each system and the first-open steps; install it over the old version. The Mac app is ad-hoc signed,
not signed with an Apple Developer ID: macOS would not let such an app replace itself safely, so it updates by Download
until it has one. For the same reason macOS asks for your password once after each update ("Host-Caster wants to use
your confidential information stored in 'Host-Caster Safe Storage'"): each build has its own ad-hoc identity, and the
keychain asks before a new one opens the key an older one saved. Choose **Always Allow**; nothing is lost either way.
**Later** hides that version for 3 days (a version that is no longer supported says **Not now**).

**Your data stays.** Updating never touches the data folder (your library, stations, hosts, music folders, settings,
sign-in; see below): Update now writes only into a temporary folder that only you can open
(`<temp>/host-caster-update/<version>`, removed once that version runs), the AppImage file itself (or Downloads), and one small marker file in the data folder
(`update-installed.json`, for the "Updated to" message, removed at the next start). Uninstalling is not needed and not
advised: the Windows installer and the .deb update in place, and even an uninstall keeps the data folder.

## Privacy and security

- The page runs sandboxed with context isolation: no Node.js, one fixed bridge (`window.hostcasterDesktop`).
  Navigation outside the app opens in your browser; only `http`, `https` and `mailto` links leave the app. Scripts
  load only from the app itself and the YouTube and Spotify players (Content-Security-Policy).
- The **local helper** listens on `127.0.0.1` only, on a random port, and answers only requests that carry a secret
  made at every launch, come from the app's own page (or no page) and name the exact `127.0.0.1:<port>` host (no DNS
  rebinding). It runs the ChatGPT plan and carries the app's own brain and voice calls; nothing else.
- Data folder: Windows `%APPDATA%\Host-Caster`, macOS `~/Library/Application Support/Host-Caster`, Linux
  `~/.config/Host-Caster`. It holds the app's database (your library, stations, account session), `chatgpt.json`
  (the ChatGPT registration and the keychain-sealed token set, mode 600), `chatgpt-host.json` (the agent host id),
  `desktop-settings.json` (also the tray switch) and `logs/desktop.log` (no tokens or personal data). Open at sign-in
  adds `~/.config/autostart/host-caster.desktop` on Linux and a startup entry on Windows and macOS.
- Songs from your other devices reach the player through `app://host-caster/_remote/<device>/<song>`, served only
  from bytes the app's own window supplies (requests from other sites are refused, only audio and video types are
  answered, nothing is written to disk).
- YouTube's player gets `Referer: https://com.hostcaster.app/`, the app's identity, as YouTube requires of desktop apps
  (YouTube API Services, Required Minimum Functionality, "API Client Identity").

## For developers

Layout: `desktop/main/` (Electron main process, `preload.cjs`, `helper/` = the local helper), `desktop/scripts/`,
`desktop/e2e/`, `desktop/test/`, `desktop/build/` (icons, macOS entitlements), `desktop/electron-builder.config.cjs`.
The web app's desktop hooks are in `app/src/core/native/desktop.ts` (bridge, `helperFetch`, `desktopFetch`),
`app/src/core/api/helper.ts`, `app/src/state/desktop.ts` and `app/src/ui/screens/settings/Desktop.tsx`.

```bash
cd app && npm ci && cd ../desktop && npm ci
node node_modules/electron/install.js     # npm 11 may skip Electron's download; this fetches it
scripts/build-app.sh                      # web app -> .build/app-dist, then .build/stage
npm start                                 # run it (HOSTCASTER_SERVER=http://127.0.0.1:8660 for a local server)
npm test                                  # helper, updates and Update now, remote stream, tray and autostart logic (node --test)
HC_E2E=e2e/remote-tray.e2e.mjs e2e/run-xvfb.sh   # real Electron: _remote/ ranges fed by the page, <audio> play and seek,
                                          # hide to the tray, second launch, --hidden, open at sign-in (no server)
npm run dist:linux                        # .build/out: AppImage + .deb
npm run dist:win                          # NSIS installer + portable zip (needs Windows, or Wine on Linux)
npm run dist:mac                          # universal .dmg (needs a Mac)
HC_EXE=.build/out/linux-unpacked/host-caster HC_E2E=e2e/smoke.mjs e2e/run-xvfb.sh   # launch smoke test (any packaged build)
npm run manifest -- --dir .build/out --base https://example.com/download/desktop --notes "What changed"
```

**Update tests** (what CI runs before a release is published; see CI below). `e2e/upgrade.mjs` checks that people's
data survives an update: `seed` starts the older version and writes a station (with a marker in its name), its host,
three library songs and a changed theme with the plain IndexedDB API in the page, plus a marker in localStorage and
"Keep running in the tray" off (desktop-settings.json); `verify` starts the newer version on the same data folder,
waits for its own database upgrade and checks the version, every seeded thing and the desktop setting; `update`
has version N find N+1 in a manifest it serves on 127.0.0.1, waits for N to download and check it by itself
(**Restart to update**), clicks it, follows the states, checks that the package was downloaded once, that N quits, N+1
starts by itself (its `desktop.log`), says "Updated to" once and has the data, then runs `verify` on a fresh start.
Each run fails with the list of what is missing.

```bash
# from the previous release: its AppImage, then this build's in the same place (Linux: under xvfb-run, or a free
# DISPLAY; APPIMAGE_EXTRACT_AND_RUN=1 without FUSE 2; HC_ARGS=--no-sandbox where the system wants it)
export APPIMAGE_EXTRACT_AND_RUN=1 HC_USER_DATA=/tmp/hc-up/data HC_STATE=/tmp/hc-up/state.json
mkdir -p /tmp/hc-up && cp Host-Caster-0.1.12-linux-x86_64.AppImage /tmp/hc-up/Host-Caster.AppImage
HC_EXE=/tmp/hc-up/Host-Caster.AppImage xvfb-run -a node e2e/upgrade.mjs seed
cp .build/out/Host-Caster-*-linux-x86_64.AppImage /tmp/hc-up/Host-Caster.AppImage
HC_EXE=/tmp/hc-up/Host-Caster.AppImage xvfb-run -a node e2e/upgrade.mjs verify
# Update now: package this build again as the next patch version (never published), then update a copy to it
next="$(node e2e/build-next.mjs)"
cp .build/out/Host-Caster-*-linux-x86_64.AppImage /tmp/hc-up/now.AppImage && export HC_EXE=/tmp/hc-up/now.AppImage
xvfb-run -a node e2e/upgrade.mjs seed && HC_UPDATE_FILE="$next" xvfb-run -a node e2e/upgrade.mjs update
```

Without `HC_USER_DATA` the app uses its own data folder, as people have it (CI does that on Windows and macOS; on
your own computer that is your real one, so set it there). `e2e/previous-release.mjs <windows-setup|mac-dmg|
linux-appimage|linux-deb> <folder>` downloads the file of the newest published release before this version with the
GitHub CLI. The server has its own: `cd server && node test/upgrade.mjs --from <checkout of the previous release>`
(`git worktree add /tmp/prev v0.1.12`, then `npm ci --omit=dev` in its `server/`) starts the previous release's
server, makes a local account, a synced station, host, key and theme and a library song through the API, stops it,
starts this server on the same `DATA_DIR` and checks the sign-in (password and the session from before), the data and
the backup it made before changing the database (docs/SELF-HOSTING.md, Updating).

`e2e/smoke.mjs` starts a packaged app (`HC_EXE`) against this repo's own server on 127.0.0.1 and checks the window,
the bridge, the helper guard, the sign-in screen, Settings > Desktop app and the update check; CI runs it on every
system (on Windows and macOS with plain `node e2e/smoke.mjs`, on Linux under `xvfb-run`). `e2e/run-xvfb.sh` gives it a
virtual screen and a private D-Bus so it never touches the keyring of the person logged in.

Build-time defaults for a fork (written into the app by `scripts/stage.mjs`): `HOSTCASTER_SERVER` (default
`https://app.host-caster.com`), `HOSTCASTER_SITE` (`https://host-caster.com`), `HOSTCASTER_UPDATE_URL`
(`<site>/download/desktop/latest.json`). The same names in the running app's environment win (tests use them, plus
`HOSTCASTER_USER_DATA`, `HOSTCASTER_NO_PROTOCOL=1`, `HOSTCASTER_PASSWORD_STORE=basic` and `HOSTCASTER_CHATGPT_ISSUER`,
`HOSTCASTER_CHATGPT_API_BASE`, `HOSTCASTER_CHATGPT_CALLBACK_PORT` for the fake OpenAI).

Update now in tests: `HOSTCASTER_XDG_OPEN` names the program that opens a .deb (instead of `xdg-open`) and
`HOSTCASTER_INSTALLED_FROM=deb` treats an unpacked .deb as installed (normally: `/opt/Host-Caster` and dpkg's
`/var/lib/dpkg/info/host-caster.list`).

**Release manifest** (`latest.json` at `<site>/download/desktop/latest.json`, what the update check reads):

```json
{ "version": "0.1.2", "versionCode": 10200, "released": "2026-11-01", "notes": ["..."], "minimumSupported": 10200,
  "page": "https://host-caster.com/download/#desktop",
  "files": { "windows-x64": { "url": "...", "sha256": "...", "size": 0, "name": "..." }, "windows-x64-zip": {},
             "mac-universal": {}, "linux-x64-appimage": {}, "linux-x64-deb": {} } }
```

`versionCode` uses the Android scheme (MAJOR*1e6 + MINOR*1e4 + PATCH*100 + BUILD) from `app/package.json`'s version.
Below `minimumSupported` the notice cannot be put off. The app picks its own file by key (`windows-x64`,
`mac-universal`, `linux-x64-appimage` when it runs as an AppImage, else `linux-x64-deb`); Download opens `page`.
**Update now needs `sha256` and `size` on that file** (without them it offers Download only) and an https URL whose
path ends in the file's type (`.exe`, `.AppImage`, `.deb`); redirects are followed only to https (GitHub release links
go to `objects.githubusercontent.com`), at most 600 MB. `scripts/manifest.mjs` writes this file from a folder of builds
(for your own download host), sizes and SHA-256 included.

How Update now works (`desktop/main/install.js`, `download.js`): Windows runs the downloaded Setup detached with
electron-builder's NSIS update arguments `--updated /S --force-run` (app-builder-lib 26.18 `templates/nsis`:
`--updated` waits for the app to quit and keeps its data, `/S` is silent, `--force-run` starts the app after a silent
install; the per-user installer reuses the registry's `InstallLocation`) and quits; a copy without `Uninstall
Host-Caster.exe` next to it (the zip) gets Download. The AppImage (`APPIMAGE` set) is copied next to the running one
under a temp name, synced, given the old file's permissions (at least 755), checked again and renamed over it; a small
shell (bash when there is one) closes every file it inherited from the app, waits for the app's pid to go and starts
the new AppImage with the same arguments and without the old AppImage's variables. The .deb is handed to `xdg-open`.

**CI** (`.github/workflows/desktop.yml`, a reusable workflow): the helper tests, then Linux, Windows and macOS builds on
their own runners, each followed by the launch smoke test of the packaged app (Windows: the installer run silently,
then the portable zip; macOS: the dmg mounted, signature and both architectures checked; Linux: the AppImage, then the
.deb installed with apt), then by the update tests: from the previous published release (Windows: its Setup, then this
one's over it, no uninstall; macOS: its app replaced by this one; Linux: its AppImage replaced by this one, and its
.deb then this one's with `apt install`), skipped with a notice while no earlier release has that file; and Update now
(Windows installer, Linux AppImage) to this build packaged once more as the next patch version (`e2e/build-next.mjs`,
only the installer or AppImage, never published). This adds about 5 to 8 minutes per system (the N+1 package is the
longest part). It runs on pull requests that touch `desktop/`, by hand, and from `release.yml` on a `v*` tag, which
also runs the server upgrade test and only then attaches the installers to that tag's GitHub Release next to the web
zip and APKs, with `SHA256SUMS.txt`.
Later, signed builds can move to `electron-updater` with GitHub Releases: add electron-builder's `publish` (github) and
run with `HOSTCASTER_AUTO_UPDATE=github` (hook in `desktop/main/updates.js`). A Mac build signed with a Developer ID and
notarized could then update itself too.

**Signing (owner, later):**

- Windows: a code signing certificate (OV or EV, or Azure Trusted Signing). Repository secrets `WIN_CSC_LINK`
  (base64 .pfx) and `WIN_CSC_KEY_PASSWORD`; SmartScreen warnings fade as the signed app gains reputation (EV at once).
- macOS: an Apple Developer Program membership (organization, after the LLC and D-U-N-S), a "Developer ID
  Application" certificate as `MAC_CSC_LINK` / `MAC_CSC_KEY_PASSWORD`, and notarization with `APPLE_ID`,
  `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`. With those the Gatekeeper steps above go away.
- Linux needs no signing; publish the SHA-256 from `latest.json` next to the downloads.
