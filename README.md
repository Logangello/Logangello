# Ringtone maker

A web app for iPhone that turns a screen recording or video into a ringtone.
Choose a video, trim it, change the speed or volume, and save up to 29 seconds as an MP3. Everything runs on the phone; nothing is uploaded.

iOS doesn't let any app set the ringtone itself, so the last step is by hand:
save to Files, touch and hold the file, then Share > Use as Ringtone (iOS 26 or later).

## Run it

    python3 -m http.server 8000

Then open http://localhost:8000. There is no build step.
To use it on a phone, serve the folder over HTTPS (GitHub Pages works), open it in Safari, and choose Share > Add to Home Screen.

## Libraries

In `vendor/`, unmodified:
[Mediabunny](https://mediabunny.dev) 1.66.8 (MPL-2.0) reads the video, and
[@breezystack/lamejs](https://www.npmjs.com/package/@breezystack/lamejs) 1.2.7 (LGPL-3.0, based on [LAME](https://lame.sourceforge.io)) makes the MP3.
