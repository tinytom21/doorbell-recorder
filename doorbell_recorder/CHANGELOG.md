# Changelog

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
