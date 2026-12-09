# Changelog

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
