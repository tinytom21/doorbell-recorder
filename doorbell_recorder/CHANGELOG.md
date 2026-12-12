# Changelog

## 1.2.1

- New setting: **Sharper snapshots (uses more battery)**. Ring's own snapshots, which it gives out without a subscription, are small: 512×512. With this on, each snapshot is a full-size picture from a few seconds of live view instead, which wakes the battery doorbell each time. Off by default.
- With Detailed logging on, the "packet out of line" lines now describe only packets that are really dropped. Before, they also listed video packets that had only arrived early, ahead of a gap that then filled in, which nothing was wrong with.

## 1.2.0

- New: a **Timeline** like the Ring app's. Scroll sideways through the days. Doorbell presses (orange) and motion (blue) show as blocks, and a video plays when you stop on one. Between visitors you see the nearest snapshot. **Play** carries on through the snapshots and videos in order. The buttons jump to the previous or next visitor, pick a day, or go back to the latest. The old list is still there under **List**.
- New: **snapshots**. Ring's Snapshot Capture needs a subscription, so the recorder now takes its own picture every hour (setting: **Snapshot every**, 0 turns it off). It asks Ring for a fresh snapshot first. If Ring won't give one, it takes the picture from about 3 seconds of live view instead, and remembers that for next time. Each one wakes the battery doorbell briefly, about as much as opening live view in the Ring app for a few seconds. A doorbell press or motion always comes first: a snapshot in progress stops at once.
- Snapshots are kept as long as videos and are deleted with them. They may use up to a tenth of the storage limit (hourly is a few MB a day).
- The status sheet shows when the last snapshot was taken, and has a **Take a snapshot now** button.
- Demo mode starts with two days of made-up visits and snapshots, so there's something to scroll through.

## 1.1.1

- Fixed: the first few seconds of a doorbell video could break up or freeze. Just after a doorbell press, Ring has been seen to restart the numbering of its video packets and to send a scatter of stray packets with unrelated numbers. The recorder now drops the strays and follows the new numbering from its first packet. Before, the video writer threw that first packet away, and with it the picture settings, so nothing showed properly until the next full picture.
- Fixed: those stray packets were counted as lost, so the log blamed weak Wi-Fi at the door when the Wi-Fi was fine.
- Fixed: if Ring's video clock jumped at such a restart, the saved video could claim to be many minutes long. Timing now carries on smoothly.
- With Detailed logging on, the log describes the first few out-of-line packets in each video and any restart in Ring's numbering, to help track down where they come from.

## 1.1.0

- Fixed: the picture could break up into grey blocks for a second or two early in a video. While the recorder started up, it saved the first second or so of video and then handed it to the video writer in one burst, and part of the burst was dropped. Video now reaches the writer over a connection that can't drop anything.
- Fixed: video that Ring re-sends after a network hiccup is now used. Before, the re-sent copies usually arrived too late and were thrown away.
- If part of the video is lost for good, the recorder asks the doorbell for a fresh full picture straight away, so the damage clears quickly. The log says how much was lost.
- The log now shows where each video's start delay went: Ring's alert, starting the live view, and the first full picture.
- Live view is requested a little sooner after an alert, and ended as soon as the video is finished, which saves some battery.

## 1.0.1

- Fixed Ring alerts that arrived but could not be read ("Public key is not valid for specified curve"). Ring now sends extra details in its push message headers, which confused the decoder. They are now ignored, and if a message still can't be read it is skipped with a short warning instead of an error.

## 1.0.0

- First version: records Ring doorbell presses and motion to video, with a history page for phones.
