# Music sources for self-hosters

Host-Caster plays music from many places and mixes them in one station. This page is for people who run their own
server: what each source needs on the server side. How to use each one in the app is in
[PROVIDERS.md](PROVIDERS.md#6-music-sources).

| Source | Server needed? | What you set up |
| --- | --- | --- |
| [Your files](#your-files) | no | nothing |
| [Music on the device](#music-on-the-device) | no | nothing |
| [Server library](#server-library) | yes | `MUSIC_DIR` (Docker: `MUSIC_PATH`) |
| [Subsonic and Navidrome](#subsonic-and-navidrome) | no (your music server) | a Subsonic-compatible server |
| [Internet radio](#internet-radio) | no | nothing |
| [YouTube](#youtube) | yes | your own Google OAuth client |
| [Spotify](#spotify) | no | your own Spotify developer app (optional `SPOTIFY_CLIENT_ID`) |
| [Any music app](#any-music-app-android) | no | the Android app and notification access |

## Your files

Songs added in the app (Library, Add music) are stored inside the app on that device and never uploaded, also when
you are signed in. Every device keeps its own files. Playlists sync between your devices; a file that is only on
another device keeps its place in the list and the playlist says how many songs are elsewhere.

## Music on the device

An option, off until you turn it on: the app finds the songs already on the device and adds them where they are, with
no copy and no extra storage.

- **Android:** Library, Add music, **Find music on this device**. Android asks to allow music and audio. The app reads
  the phone's media library (songs marked as music; ringtones, alarms, notification sounds, podcasts, recordings, voice
  notes and files under 30 seconds are left out), shows what it found per folder with a switch for each, and adds the
  songs with their tags and covers. They play from where they are, with seeking. Memory cards count too.
- **Desktop app:** Library, Add music, **Add a music folder**. The system Music folder is suggested; any other folder
  works too (also a network folder), and you can add several. Each folder in the list says how many song files it has
  and how many are in your library, what was left out and why (shorter than 30 seconds, a song you already have),
  places in it that could not be read, and music files of a kind no browser plays (.wma, .ape and similar): a folder
  that shows no songs says why. MP3, M4A/AAC, FLAC, Ogg/Opus, WAV, AIFF and WebM play. The same line per folder goes
  to the app's log (desktop.log) after every look.
- **Web:** the same, in Chrome and Edge on a computer only (they can keep access to a folder; the browser may ask again
  after a restart unless you choose "Allow on every visit"). Other browsers and phone browsers do not show the option.

**Keep my music up to date** (on by default) looks again when the app opens or comes back: new songs are added,
deleted ones are taken out of the library, nothing else changes. Songs already in your library (an imported copy or the
same song from another source) are not added twice. Like your files, these songs stay on that device and do not sync
to your other devices (with Your devices sharing on, your other devices can play them from here); a playlist keeps
their place on the others. **Remove from library** in the same place takes them
all out again (the files stay).

## Your other devices

Signed in, **Settings, Your devices** connects your own computers and phones: each one that shares (the desktop app
all day, also from the tray; the Android app while it is open or playing) lists its files and music folders, and your
other devices play them from there, with seeking, as if they were here. The website plays them too (it does not share
its own). The songs are streamed device to device, end-to-end encrypted, and never uploaded or stored on the server;
the first device makes a key, you approve each new device (or use your recovery key). They show in Library under
**Your devices** and with the other songs (filter: Your devices), stations play them, and a song on a device that is
offline is left out until it is back (a station takes it back by itself; one that stopped only because that device
went offline starts again). A song that is on this device and on another one shows once ("Also on ..."), and this
device's copy plays. A song you like or play on another device's music keeps its like and play count here, also when
that device stops sharing for a while; the like stays on the device where you gave it. Moving or renaming a file in a
music folder keeps it the same song everywhere (likes, plays, playlists); turning device music off and on again can
make it a new song on your other devices. Details: docs/SELF-HOSTING.md (Your devices) and docs/PRIVACY.md (2a).

When the connection to the other device stops answering (a network change, a router dropping the path), the next song
notices within about 8 seconds, a new connection opens and the song plays; the start of the next song is fetched while
one plays, so songs follow each other without a wait. A song that still cannot play says why: the device is offline,
it could not be reached, it is busy, the song is no longer there, or its music folder (a slow network drive) took too
long; each one is also a line in the log (desktop.log on the desktop app). The sharing device's automatic look at its
music folders waits while it is sending songs, so the next song does not wait behind it.

## Server library

Point the server at a music folder and every signed-in device can stream it, with seeking and covers.

- Docker: set `MUSIC_PATH=/path/to/your/music` in `.env`. It is mounted read-only.
- Without Docker: set `MUSIC_DIR=/path/to/your/music`.

The server scans the folder at start (new and changed files only; `LIBRARY_SCAN_ON_START=false` turns that off). To
pick up new songs without a restart, call `POST /api/library/rescan` from a signed-in session. Every account on the
server shares this library. Details:
[SELF-HOSTING.md](SELF-HOSTING.md#9-music-library-on-the-server).

## Subsonic and Navidrome

Already running [Navidrome](https://www.navidrome.org), Airsonic-Advanced, Gonic or another Subsonic-compatible
server? Connect it in the app (Settings, Music services, Your music server). Songs stream straight from that server
to the device; Host-Caster keeps only the song list and covers, and a salted token instead of your password.

Starting fresh, Navidrome next to Host-Caster in the same `docker-compose.yml`:

```yaml
  navidrome:
    image: deluan/navidrome:latest
    restart: unless-stopped
    ports:
      - "4533:4533"
    volumes:
      - navidrome-data:/data
      - /path/to/your/music:/music:ro
```

(add `navidrome-data:` under `volumes:` at the end). Open port 4533, create the first user, then connect it in
Host-Caster with that address. For the web app over https, give Navidrome an https address too (the same reverse
proxy works); the phone apps connect to plain http on your network as well.

## Internet radio

Nothing to set up: the app searches the free [radio-browser.info](https://www.radio-browser.info) directory directly,
and any stream address works. Live streams have no song ends, so the hosts break in on a timer.

## YouTube

Needs your server with your own Google OAuth client and the YouTube Data API v3. Step by step:
[YOUTUBE.md](YOUTUBE.md). Music plays in YouTube's own player, which stays visible while it plays.

## Spotify

Spotify only plays for **Premium** accounts and needs a free Spotify developer app of your own (about five minutes):
[PROVIDERS.md](PROVIDERS.md#7-spotify-step-by-step). Put its Client ID in the server's `.env` as `SPOTIFY_CLIENT_ID`
so the people on your server do not have to paste it. Add each listener under User management in the Spotify
dashboard (new apps allow up to 5 people).

## Any music app (Android)

The Android app can let your hosts talk between the songs of another music app (YouTube Music, Apple Music, a podcast
player). Nothing to set up on the server: [PROVIDERS.md](PROVIDERS.md#8-any-music-app-mode-android).

## Not possible

Apple Music, Amazon Music, Tidal, Deezer, SoundCloud, Pandora and Qobuz have no open way for other apps to play their
music. On Android, Any music app mode is the way to use them with your hosts.
