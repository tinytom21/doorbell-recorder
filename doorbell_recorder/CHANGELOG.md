# Changelog

## 1.0.1

- Fixed Ring alerts that arrived but could not be read ("Public key is not valid for specified curve"). Ring now sends extra details in its push message headers, which confused the decoder. They are now ignored, and if a message still can't be read it is skipped with a short warning instead of an error.

## 1.0.0

- First version: records Ring doorbell presses and motion to video, with a history page for phones.
