# Doorbell Recorder

Saves a video of every Ring doorbell press and motion event on your own Home Assistant, without a Ring subscription. Your phones get a simple page, with a timeline like the Ring app's and no Home Assistant screens.

| | Ring with subscription | Ring without subscription | With Doorbell Recorder |
|---|---|---|---|
| Alerts and live view in the Ring app | ✓ | ✓ | ✓ (unchanged) |
| Video of each doorbell press | ✓ | ✗ | ✓ |
| Video of each motion event | ✓ | ✗ | ✓ |
| History you can scroll back through | ✓ | ✗ | ✓ |
| Timeline with hourly snapshots | ✓ (Snapshot Capture) | ✗ | ✓ |
| Download / share a clip | ✓ | ✗ | ✓ |
| Video starts at the moment of the event | ✓ | – | A few seconds later (see [Limits](#limits)) |
| Where videos are kept | Ring's cloud | – | Your Home Assistant |
| Cost | about £5 a month | free | free |

## How it works

1. When someone presses the bell or walks past, Ring sends its usual alert. The recorder receives it the same way the Ring app does.
2. The recorder immediately opens the doorbell's live view and saves it as an MP4 video with a thumbnail. If more motion or another press happens while recording, the same video carries on and the moment is marked.
3. Every hour it also takes a snapshot, as Ring's Snapshot Capture does with a subscription. It asks Ring for a fresh picture, or takes one from a few seconds of live view if Ring won't give one.
4. A phone-friendly page shows it all on a **Timeline** like the Ring app's, or as a **List** by day with **Doorbell**, **Motion** and **Kept** filters. Watch any visitor, keep it forever, share it or delete it.

Videos are saved in Home Assistant's **Media** folder (`/media/doorbell/<date>/`, snapshots in `/media/doorbell/snapshots/<date>/`), so they're also in Home Assistant's media browser and in its backups if you include media.

## Before you start

In the **Ring app**, for the doorbell:

- **Video End-to-End Encryption** must be **off** (it is off unless you turned it on). With it on, nothing outside the Ring app can see the video.
- **Motion detection** and **motion alerts** must be **on**. The alerts are what tell the recorder something's happening.
- If you use Ring **Modes**, don't let any mode switch off **live view**: the recorder records through live view.

You need Home Assistant OS (or Supervised), which can install apps (formerly add-ons). If your Home Assistant can't install apps, use [Docker Compose](#without-home-assistant-docker-compose) instead.

Space: expect roughly 5–15 MB per minute of video. The default limit is 20 GB. The oldest videos are deleted first once the limit is reached, and after 30 days.

## Install the Home Assistant app

1. **Add this repository.** In Home Assistant, go to **Settings → Apps → Install app**. Open the menu at the top right, choose **Repositories**, paste `https://github.com/tinytom21/doorbell-recorder`, select **Add**, then close the dialog.
2. **Find it in the app store.** **Doorbell Recorder** now appears in the store. If it doesn't, open the top-right menu again and choose **Check for updates**.
3. **Install it.** Select **Install**. Home Assistant builds it, which takes a few minutes, longer on a Raspberry Pi.
4. **Set a PIN** (recommended). On the app's **Configuration** tab, set **History page PIN** to something like `482916`, then **Save**. Without a PIN, anyone on your Wi-Fi, guests included, can watch and delete the videos.
5. **Start it.** On the **Info** tab, select **Start**, and turn on **Watchdog** so it restarts itself if anything goes wrong.
6. **Sign in to Ring, once.** On a phone or computer at home, open `http://<your Home Assistant's IP address>:8099`, for example `http://192.168.1.50:8099`. Enter the PIN, then your Ring email and password, then the code Ring sends you. Your password goes straight to Ring and isn't stored: the recorder keeps only Ring's sign-in token, in the app's private storage.

That's it. The next doorbell press or motion appears on the page within a minute or so.

**Updates:** when a new version is published here, Home Assistant offers it like any other app update.

**Without GitHub:** you can instead copy the `doorbell_recorder` folder into Home Assistant's `local_apps` folder (called `addons` on older versions), using the **Samba share** or **Terminal & SSH** app. Then choose **Check for updates** in the app store menu, and it appears under **Local apps**. In the Ring app, the recorder shows up under **Control Center** as an authorised device called **Doorbell Recorder**. Removing it there signs the recorder out.

You can also open the page from Home Assistant's sidebar (**Doorbell**). That route skips the PIN, because Home Assistant has already signed you in.

## Put it on your partner's phone

1. On the phone, connected to your home Wi-Fi, open Chrome and go to `http://192.168.1.50:8099` (your Home Assistant's address).
2. Enter the PIN. The phone remembers it.
3. In Chrome's menu (⋮), choose **Add to Home screen** and call it **Doorbell**.

The phone now has a **Doorbell** icon that opens straight to the history page. It shows:

- **The Timeline**, like the Ring app's. Scroll sideways to go back through the days. Doorbell presses (orange) and motion (blue) are blocks, and stopping on one plays its video. Between visitors you see the nearest hourly snapshot. **Play** carries on through the snapshots and videos in order, **|◀ ▶|** jump to the previous or next visitor, the calendar picks a day, and **Latest** comes back to now. **Keep, share or delete** under a video opens it with those buttons.
- **List** (the tab next to Timeline): **every visitor, newest first**, grouped by day. Doorbell presses are in amber and motion is in grey, each with a thumbnail and the video's length. A **Recording** tile with a red dot appears while someone is at the door.
- **Tap one to watch it.** The chips under the video (for example `0:02 Doorbell pressed`) jump to that moment. **Newer** and **Older** step through the day. The phone's back button returns to the list.
- **Keep** stops a video being deleted automatically. **Share** sends it on WhatsApp and similar apps. **Delete** asks first.
- **The status line** at the top: **Ready**, **Recording now**, the doorbell's battery %, or a plain message if something needs attention.

Tip: give Home Assistant a fixed address in your router (often called a DHCP reservation), so the icon keeps working. `http://homeassistant.local:8099` also works on many phones, but not all Android phones.

## When you're away from home (optional)

The page only works on your home network. To use it from anywhere, install the **Tailscale** app in Home Assistant and the Tailscale app on each phone, signed in to the same Tailscale account. The page is then reachable from anywhere at `http://<Home Assistant's Tailscale address>:8099`. Turn on Tailscale's "always on" option on the phone and it works in the background without anyone needing to think about it.

**Don't** open port 8099 on your router to the internet. The page has a PIN but no encryption.

## Run it alongside Ring for a couple of weeks first

Keep paying for Ring for a week or two while the recorder runs, and compare.

- **Check it catches what Ring catches.** For the same visitors, compare the recorder's videos with Ring's.
- **Look at the gap.** Each video's page says how many seconds after the alert it starts ("Video starts 4.1 s after the first alert").
- **Check the battery.** Watch the battery % on the page (and in the Ring app). Each recording keeps the doorbell's radio busy like a live view does. Your doorbell is trickle-charged from the house wiring, which should cover it, but check that the battery holds steady.
- **Before cancelling, download** any Ring videos you want to keep. They may not be available once the plan ends.

## Settings

All on the app's **Configuration** tab:

| Setting | Default | What it does |
|---|---|---|
| History page PIN | (none) | Asks for this PIN on the phone page (port 8099). Each phone only needs it once. **Recommended.** |
| Record motion | on | Saves motion events, not only doorbell presses. |
| Motion video length | 45 s | Recording carries on if more motion or a press follows. |
| Doorbell press video length | 90 s | |
| Longest single video | 300 s | Caps one video if the doorstep stays busy. |
| Record sound | on | Same as Ring. See [Privacy and the law](#privacy-and-the-law-uk). |
| Snapshot every | 60 min | A picture for the timeline this often. 0 turns them off. |
| Sharper snapshots | off | Off: Ring's own snapshot, small (512×512) but barely touches the battery. On: a full-size picture from a few seconds of live view, which wakes the doorbell each time. |
| Keep videos for | 30 days | Older videos are deleted automatically, except ones marked **Keep**. |
| Storage limit | 20 GB | The oldest videos go first when it's reached (never ones marked Keep). It also always leaves 2 GB of disk free for Home Assistant itself. |
| Cameras to record | all | Ring camera names, if you have more than one and want only some. |
| Ring refresh token | (none) | Only if you'd rather not sign in on the page. Make one with `npx -p ring-client-api ring-auth-cli` and paste it here. |
| Detailed logging | off | Extra detail in the **Log** tab, for troubleshooting. |

After changing settings, restart the app (Home Assistant offers to). A recording in progress is finished and saved first.

## Limits

Please read these before cancelling Ring.

- **The first few seconds of an event aren't recorded.** Ring's own recording starts at the moment of the event. The recorder starts when Ring's alert arrives and the live view connects, typically a few seconds later. With a real Ring battery doorbell it's been 1.5–3 seconds, usually about 2. People who ring the bell are still on camera, because they wait at the door. Someone walking quickly past may be gone by the time recording starts. Each video says exactly how late it started, and the **Log** tab shows where the time went (Ring's alert, starting the live view, and the first full picture).
- **Only lightly tested with a real Ring doorbell.** It was built and tested against a simulated doorbell, which runs real H.264 video and Opus audio through the same Ring streaming code that a real doorbell uses. Its first recordings from a real Ring battery doorbell worked, but that's a small test. That's why the [side-by-side fortnight](#run-it-alongside-ring-for-a-couple-of-weeks-first) matters.
- **It uses Ring's unofficial API**, through the open-source [ring-client-api](https://github.com/dgreif/ring) library (also used by Homebridge Ring, ring-mqtt and Scrypted). Ring could change things and break it until the library is updated.
- **Snapshots are small unless you ask for sharper ones.** Ring hands out its own snapshots without a subscription, but only at 512×512. **Sharper snapshots** takes them from about 3 seconds of live view instead: 24 short wake-ups a day at the hourly setting, so watch the battery %. If Ring ever stops handing out snapshots, the recorder switches to live view by itself.
- **One recording at a time per doorbell.** New alerts during a recording extend it rather than starting a second video. A doorbell press during a motion recording turns it into a doorbell video, with the press marked.
- **End-to-end encryption must stay off** in the Ring app (it's off by default).
- If Ring signs the recorder out (for example after a password change, or if you remove it from Control Center), the page shows **Not signed in to Ring**. Open the page and sign in again.

## Privacy and the law (UK)

If your doorbell sees past your property boundary (the street, the pavement, a neighbour's front), UK data protection law applies to the recordings. The ICO's [guidance for home CCTV](https://ico.org.uk/for-the-public/home-cctv-systems/) asks you to:

- have a clear reason for recording, and not capture more than you need;
- let people know, for example with a small sign;
- keep the footage secure (set the PIN) and don't keep it longer than you need (**Keep videos for**);
- give people their footage if they ask, and stop recording someone who objects unless you have a good reason not to.

**Sound:** the ICO says recording conversations between members of the public is highly intrusive and rarely justified, and advises sound off by default. The recorder records sound by default to match what Ring does. If your doorbell hears the street, consider turning **Record sound** off.

## Troubleshooting

- **The page says "Not signed in to Ring"**: sign in again on the page (step 6 above).
- **Nothing gets recorded**: check the app's **Log** tab for "doorbell pressed" or "motion detected" lines.
  - No lines at all means the alerts aren't arriving. Check that motion alerts are on in the Ring app, and that your router allows outgoing connections on port 5228 (used for alerts).
  - Lines followed by errors usually mean live view is blocked: end-to-end encryption, or a Ring mode with live view switched off. The page shows a yellow banner for both.
- **The picture breaks up into blocks for a moment**: check the **Log** tab for a line saying video packets never arrived from Ring. Part of the video went missing on its way from the doorbell, usually because of weak Wi-Fi at the door. Ring's app shows the signal strength under the doorbell's **Device Health**. The recorder asks the doorbell for a fresh picture straight away, so it clears within about a second.
- **A video says "No video was received from the camera"**: the doorbell didn't start its live view in time, often because of weak Wi-Fi at the door. Ring's app shows the signal strength under the doorbell's **Device Health**.
- **"Can't reach the recorder"** on the phone: the phone isn't on your home network (or Tailscale), or Home Assistant's address has changed.
- **Change the PIN**: change it on the Configuration tab. Every phone will be asked for the new one.

## Without Home Assistant (Docker Compose)

On any always-on Linux machine, NAS or Raspberry Pi with Docker:

```sh
docker compose up -d --build
```

Then open `http://<that machine's IP>:8099` and sign in. Settings are environment variables in `docker-compose.yml`: the same names as above, in capitals, for example `PAGE_PIN`, `RETENTION_DAYS` and `RECORD_AUDIO`. Videos go in `./recordings` and the Ring sign-in token in `./data`, which you should keep private.

## Try it without Ring

Demo mode uses a simulated doorbell that has a visitor every minute or two, and has **Ring the bell** and **Motion** buttons on the page:

```sh
cd doorbell_recorder
npm install
npm run demo        # then open http://localhost:8099 (needs Node 22 and ffmpeg)
```

Or with Docker: add `DEMO: "1"` to the environment in `docker-compose.yml`.

## For tinkerers

- `doorbell_recorder/src/`
  - `recorder.js`: turns alerts into videos.
  - `rtp-recorder.js`: writes the live stream to disk with ffmpeg.
  - `ring.js`: Ring sign-in and connection.
  - `store.js`: event history and clean-up.
  - `snapshots.js`: the hourly snapshots.
  - `web.js`: the page's server, with its PIN and protections.
- `doorbell_recorder/public/`: the phone page (plain HTML, CSS and JavaScript, no build step). `timeline.js` is the timeline.
- `npm test` runs 57 tests in about two and a half minutes: real recordings through Ring's streaming code, packets arriving late, out of order, not at all or with stray numbering, Ring alerts in the newer message format, snapshots (from Ring, from live view, and giving way to a doorbell press), the timeline's layout, crash recovery, clean-up, the web server and the PIN. `npm run check` type-checks the code.
- Each event is saved as `<date>/<time>-<camera>.mp4` with a `.jpg` thumbnail and a `.json` file describing it. The recording is written as MPEG-TS first, so a power cut loses at most the last second, then converted to MP4 when it finishes. Anything interrupted is finished off at the next start.
