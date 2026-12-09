# Doorbell Recorder

Saves a video of every Ring doorbell press and motion event, and shows them on a simple page for phones, without a Ring subscription.

## First-time setup

1. On the **Configuration** tab, set **History page PIN** (recommended), then **Save**.
2. On the **Info** tab, select **Start** and turn on **Watchdog**.
3. On a phone or computer at home, open `http://<Home Assistant's IP address>:8099`.
4. Enter the PIN.
5. Sign in to Ring with your email, password and the code Ring sends. You only do this once. The recorder keeps Ring's sign-in token, never your password.

In the Ring app, keep these settings for the doorbell:

- **Video End-to-End Encryption** off (the default).
- **Motion detection** and **motion alerts** on.
- No Ring mode that turns off live view.

## Phones

1. Open `http://<Home Assistant's IP address>:8099` in Chrome.
2. Enter the PIN.
3. In Chrome's ⋮ menu, choose **Add to Home screen**.

The page lists every visitor by day. Tap one to watch it. **Keep** stops it being deleted automatically; there's also **Share** and **Delete**.

You can also open the page from the **Doorbell** item in Home Assistant's sidebar, which doesn't ask for the PIN.

To use the page away from home, install the Tailscale app here and on the phones. Don't open port 8099 on your router.

## Where the videos are

The videos are in `/media/doorbell/<date>/`, which is also **Media → My media → doorbell** in Home Assistant. Each event has:

- an `.mp4` video;
- a `.jpg` thumbnail;
- a `.json` file describing it.

## Options

- **History page PIN**: asked once per phone on the port 8099 page. Without one, anyone on your Wi-Fi can see the videos.
- **Record motion**: also save motion events, not only doorbell presses.
- **Motion video length / Doorbell press video length**: seconds to record. More activity extends the recording.
- **Longest single video**: caps one recording.
- **Record sound**: on by default, like Ring. UK guidance (ICO) is to switch sound off if the doorbell hears the street.
- **Keep videos for**: days before deletion. Videos marked Keep are never deleted automatically.
- **Storage limit**: the oldest videos are deleted first when it's reached. The recorder also always leaves 2 GB free.
- **Cameras to record**: Ring camera names. Leave empty for all.
- **Ring refresh token**: an alternative to signing in on the page. Create one with `npx -p ring-client-api ring-auth-cli`.
- **Detailed logging**: extra detail in the Log tab.

## Good to know

- **Each video starts a few seconds after the event.** Recording starts when Ring's alert arrives and live view connects. The page shows the delay for each video, and the **Log** tab shows where the time went.
- **It uses Ring's unofficial API** (the ring-client-api library), so a change at Ring could break it until the library is updated.
- **Nothing recording?** Check the **Log** tab for "doorbell pressed" or "motion detected" lines.
  - If those lines don't appear, Ring's alerts aren't arriving. Check motion alerts are on, and that outgoing port 5228 isn't blocked.
  - If they appear followed by errors, live view is probably blocked. The page shows a banner when that's the cause.
- **The picture breaks up into blocks for a moment?** Check the **Log** tab for a line saying video packets never arrived from Ring. Part of the video went missing on its way from the doorbell, usually because of weak Wi-Fi at the door. Ring's app shows the signal strength under **Device Health**.
- **The page says "Not signed in to Ring"**: open the page and sign in again.
