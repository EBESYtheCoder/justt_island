# Dynamic iceLand

A Dynamic Island for GNOME Shell 49–51. It sits at the top centre of the screen and springs open when you hover it.

Current version: **1.5**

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

### Look and controls
- Floating pill, or a notch with curved corners; one-click presets for both
- Glass behind the expanded island when Blur my Shell is running
- Idle island empty, or with a clock or the date
- Spring animations with adjustable speed and bounciness
- Scroll for volume or tracks, swipe sideways with two fingers for tracks
- Choose what left, double, middle and right click do
- Over 90 settings

## Privacy

With online lyrics on (the default), the title, artist and album of the song are sent to lrclib.net. This can be turned
off in the settings.

## Install from source

    git clone https://github.com/icesys/dynamic_iceland.git
    cp -r dynamic_iceland/dynamic-iceland ~/.local/share/gnome-shell/extensions/dynamic-iceland@ice
    glib-compile-schemas ~/.local/share/gnome-shell/extensions/dynamic-iceland@ice/schemas
    # log out and back in (Wayland), then:
    gnome-extensions enable dynamic-iceland@ice

Optional: install `cava` for the real audio visualizer.

## Hevy integration

Optional, needs Hevy Pro. In Hevy, go to Settings → Developer → API key, then paste it into
the extension's Preferences → Hevy page, press the check button, and hit Test.

- **Fitness tab**: today's planned routine, this week's sessions, sets and volume, body weight
  (with a 30-day change), body fat and your two most recent workouts.
- **Weekly plan**: assign a Hevy routine to each weekday; the island uses it to say what's on today.
- **Read-only**: only `GET` requests. Data is cached in `~/.cache/dynamic-iceland/hevy.json` and
  refreshed every 10 minutes by default (well under Hevy's 1,000 requests / 5 minutes limit).
- **Units**: kilograms or pounds; the API always returns kilograms.

## Build the upload zip for extensions.gnome.org

From the `dynamic-iceland` folder:

    gnome-extensions pack --force --extra-source=lib --extra-source=ui --extra-source=services --extra-source=LICENSE .

## Changelog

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
