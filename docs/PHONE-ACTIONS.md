# Android phone requests

These actions run on the listener's Android device, **not** on a Host-Caster
server. They require a native build with the HostCasterPhone plugin, a host
with a brain, and a foreground, unlocked app. They are available in listener
calls, chat and on-air call-ins. They are not available to background work,
AI-app inbox messages, the website or older native builds.

In **Settings → Connections → What your hosts can do → Android phone**, each
action can be **Ask me first** (default) or **Off**. There is no automatic
mode. Ask for one action at a time, then review its details and tap **Send
request** or **Cancel** on the phone. A spoken yes alone does not authorize
dispatch. The dialog expires after 30 seconds or when Host-Caster pauses.

| Request | Behavior |
| --- | --- |
| “Wake me up at 6:30 AM tomorrow.” | Requests a single alarm in the clock app. Use AM/PM or a 24-hour time. Android can only request the next occurrence of a local clock time. Later dates, repeats and times that do not exist are refused. |
| “Start a timer for 8 minutes and 30 seconds.” | Requests a countdown of 1 second to 24 hours in the clock app. |
| “Navigate to 12 River Road in Waze.” | Opens the specified navigation app. Without an explicit app, uses the selected navigation default (Google Maps if unset). Missing apps are reported, not silently replaced. |
| “Give me directions to my next appointment.” | Looks up the next upcoming timed, non-declined event in connected calendars, including Outlook. Requires calendar lookups. Stale or failed sources, ties, missing places and links are refused. Review the actual destination before sharing it. |

The hosts report **a handoff, not a verified alarm, timer or route**. Check
the destination app for the result, sound, notification settings, route,
cancellation or changes. In particular, Waze may display search results for a
place name rather than immediately navigating. There is no cloud action receipt
or one-tap Undo for phone requests.

## Data flow

- The model selects a tool. Neither the time nor destination comes from model
  arguments. English command parsing uses this turn's listener words; ambiguous
  requests should be restated plainly. The calendar exception above is resolved
  from the selected sources, not from summaries, free-form email or lookup text.
- The native plugin holds one immutable choice of Android intent until the
  listener taps. The app checks permissions again and can launch only that
  choice, once, within five seconds of approval. No arbitrary intents or
  browser redirects. No retry after an uncertain response.
- Clock actions use Android's [alarm and timer intents](https://developer.android.com/guide/components/intents-common#Clock)
  and the normal SET_ALARM permission. Host-Caster does not schedule exact
  alarms itself. Navigation targets [Google Maps](https://developers.google.com/maps/documentation/urls/android-intents)
  or [Waze](https://developers.google.com/waze/deeplinks) with the encoded
  destination, without a Host-Caster GPS permission. The receiving app may
  request its own permissions.
- Existing chat, call, brain and calendar data handling still applies. The
  handoff returns a status to the host, not the calendar address.

## Release checks

From app/ run:

    ./node_modules/.bin/vitest run src/core/native/phone.test.ts src/core/agent/kit/sources/phone.test.ts
    npm run typecheck

Rebuild the native Android app; a web bundle alone cannot add the plugin.
Use an isolated debug install on a disposable emulator with an installed
clock, no personal accounts, and no production signing keys.

1. Check each example, then cancel or background the dialog. Nothing should
   open. A duplicate tap must not launch twice. Rerun with the action off.
2. Approve an alarm and timer, and verify their values in the receiving clock
   app, not just in the transcript. Check an invalid time and a timer over
   24 hours. Check device lock, timeout and back-button cancellation.
3. Test with Google Maps and Waze both absent and installed. Confirm only the
   requested app receives a place name containing accents, spaces and an
   ampersand. Check the default app and explicit overrides. Check simultaneous
   appointments, virtual-only events and unavailable calendars.
4. Confirm the hosts do not claim the action succeeded when no app accepted it,
   and never claim the clock will ring or navigation started solely because
   Android accepted a request.
