# Justt Island

A Dynamic Island for GNOME Shell 49–51. It sits at the top centre of the screen and springs open when you hover it.

Justt Island is a fork of [dynamic iceLand](https://github.com/icesys/dynamic_iceland) by icesys, with a floating HIG
layout, a live clock in the idle pill and a Hevy fitness integration.

Current version: **1.12.1**

## Features

### Music
- Any MPRIS player (Spotify, browsers, Rhythmbox…): cover art, scrolling titles, seek bar you can click or drag, shuffle
  and repeat
- Real-time audio visualizer with `cava`, or a simulated one
- Accent colour, and optionally the background, taken from the album art
- Synced lyrics from your `.lrc` files or lrclib.net
- Sneak peek of the cover and title when the song changes

### Pages in the expanded island
- **Home**: date, week and your next calendar events
- **Timer**: countdown and stopwatch, kept running as a live activity
- **Controls**: Focus, Dark, Night Light and Stay Awake switches, with CPU, memory and battery gauges

### Live activities and notices
- Volume and brightness pop-ups in place of GNOME's
- Screen recording timer (click to stop), download progress, and file copy, move, compress and extract progress, in a
  side bubble while music plays
- Orange and green dots while the microphone or camera is in use
- Charger, low battery, Bluetooth devices, Caps Lock, Do Not Disturb, network changes, USB drives and unlocking
- Calendar event reminders
- Notifications as a small card, optionally replacing GNOME's banners

### Voice
- Offline push-to-talk with <kbd>Super</kbd>+<kbd>I</kbd>: local Vosk recognition, nothing uploaded
- Media (play, pause, next, previous), volume, timers, Do Not Disturb, lock and the fitness page
- Open any app in the app grid by name or keyword, close or quit it, and launch URLs, files and folders
- “initialize” starts Zen Browser, Telegram and OpenCode, focusing anything already running
- “search YouTube for …” opens results in the YouTube app, falling back to the browser
- Live transcript and a small level meter in the island; a confidence gate repeats anything it is unsure about
- Lowers the current player's volume while listening, then restores it (falls back to system volume for players without one)
- Optional wake word: say “hey justt” while the screen is unlocked, then your command; it pauses on lock
- Install the helper once with `./voice/install.sh`; it runs as `justt-voice.service`

### Look and controls
- Floating pill, or a notch with curved corners; one-click presets for both
- Glass behind the expanded island when Blur my Shell is running
- Idle island empty, or with a clock or the date
- A separate clock island beside the media pill, so the time stays visible while music plays
- Spring animations with adjustable speed and bounciness
- Scroll for volume or tracks, swipe sideways with two fingers for tracks
- Choose what left, double, middle and right click do
- Over 90 settings

## Privacy

With online lyrics on (the default), the title, artist and album of the song are sent to lrclib.net. This can be turned
off in the settings.

Voice control is offline: audio is recorded locally and recognised by a Vosk model on this computer. Only the resulting
text is passed to the extension; it never leaves the machine. The wake word is opt-in and keeps the microphone open only
while the screen is unlocked, so GNOME's microphone dot stays lit during that time. It stops on lock and uses more battery
than push-to-talk.

## Install from source

    git clone https://github.com/EBESYtheCoder/justt_island.git
    rsync -a --exclude .git justt_island/ ~/.local/share/gnome-shell/extensions/justt_island@justt/
    glib-compile-schemas ~/.local/share/gnome-shell/extensions/justt_island@justt/schemas
    # log out and back in (Wayland), then:
    gnome-extensions enable justt_island@justt

Optional: install `cava` for the real audio visualizer.

Optional: install the offline voice helper (Python, Vosk, ~40 MB model) with:

    ./voice/install.sh

Then enable **Preferences → Voice → Enable voice control** and press <kbd>Super</kbd>+<kbd>I</kbd>.
Enable **Wake word: “hey justt”** there if you want hands-free listening; it is off by default.

## Hevy integration

Optional, needs Hevy Pro. In Hevy, go to Settings → Developer → API key, then paste it into
the extension's Preferences → Hevy page, press the check button, and hit Test.

- **Fitness tab**: today's planned routine, this week's sessions, sets and volume, body weight
  (with a 30-day change), body fat and your two most recent workouts.
- **Weekly plan**: assign a Hevy routine to each weekday; the island uses it to say what's on today.
- **Read-only**: only `GET` requests. Data is cached in `~/.cache/justt-island/hevy.json` and
  refreshed every 10 minutes by default (well under Hevy's 1,000 requests / 5 minutes limit).
- **Units**: kilograms or pounds; the API always returns kilograms.

## Build the upload zip for extensions.gnome.org

From the repo root:

    gnome-extensions pack --force --extra-source=lib --extra-source=ui --extra-source=services --extra-source=voice --extra-source=LICENSE .

## Changelog

### 1.12.1
- The clock island tears out from under the media pill's left edge, stretching as it separates, while the pill gives a small squeeze
- When playback stops it slides back in and compresses into the pill as it rejoins

### 1.12.0
- Show a separate clock island beside the media pill while music plays, so the time stays visible even though the island covers GNOME's top-bar clock
- Toggle it under Music → Resting island, on by default

### 1.11.1
- Fix opening, closing and focusing apps on GNOME 49, where the shell's app list returns Gio.AppInfo entries

### 1.11
- Open any installed desktop app by name, keyword, executable or desktop ID, including snaps and Flatpaks
- Close or quit apps; quitting a Chromium PWA closes only its own window, not the whole browser
- Launch URLs, files and folders, and open web addresses in the default browser
- “initialize” opens Zen Browser, Telegram and OpenCode, focusing ones already running
- Search YouTube from the island, using the installed YouTube app when present

### 1.10
- Duck the active music player while the island listens, then restore its volume
- Ducking changes only the player, so “volume up” and “volume down” still work as spoken
- Players without an MPRIS volume fall back to ducking the system sink, keeping any spoken volume change

### 1.9
- Optional “hey justt” wake word: listens only while the screen is unlocked and pauses on lock
- Wake word confidence and cooldown settings; wake listening stops when voice control is off
- Wake → command uses the same audio stream, so the first word is not lost

### 1.8
- Offline voice control: Super+I push-to-talk, Vosk helper over D-Bus, live transcript and level meter
- Commands for media, volume, apps, timers, Do Not Disturb, lock and the fitness page
- Voice preferences page with helper status and a one-click listen test
- `voice/install.sh` sets up the model, virtualenv and systemd user service

### 1.7
- Renamed the project to Justt Island (repo, UUID, schema and settings path)
- Flattened the repository so it is the extension itself
- Floating HIG layout: 10 px gap, fully rounded, no notch ears
- Live clock in the idle pill with the Inter typeface
- Hevy fitness tab: today's plan, weekly volume, body measurements and recent workouts
- Strict-black background and simplified preferences

### 1.6
- Floating layout and Hevy integration (initial release)

### 1.5
- Home, timer and controls pages in the expanded island
- Microphone and camera dots
- Do Not Disturb, network, USB drive and unlock notices, and calendar reminders
- Sneak peek on song change, two-finger swipe for tracks
- Curved notch corners, notch and floating pill presets, Blur my Shell glass
- File copy, move, compress and extract progress (from 1.4)
- Fixed one scroll notch counting twice
- Clicking or scrolling on the resting island no longer expands it (when it opens on hover)

## License

Copyright (C) 2026 ice

This program is free software: you can redistribute it and/or modify it under the terms of the GNU General Public
License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later
version. See LICENSE.

Thanks to the Dynamic Island and Dynamic Music Pill extensions for the inspiration.
