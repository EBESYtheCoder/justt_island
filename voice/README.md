# Justt Island voice helper

Offline push-to-talk and an optional wake word for the island. Audio is recorded
locally, recognised with [Vosk](https://alphacephei.com/vosk/) and only the
resulting text crosses D-Bus to the extension. Nothing is uploaded.

While the island is listening, the extension lowers the current MPRIS player's
own volume to 20% and restores it when listening ends. System volume is left
alone, so spoken volume commands still behave normally. Players that do not
expose a volume fall back to lowering the system sink, and a spoken volume
change made while listening is preserved.

## Install

```bash
./voice/install.sh
```

The script creates a small virtualenv in `~/.local/share/justt-island/voice`,
installs Vosk, downloads the ~40 MB English model once, and enables the
`justt-voice.service` systemd user unit.

Then enable **Preferences → Voice → Enable voice control** and press
<kbd>Super</kbd>+<kbd>I</kbd>. Press it again to stop before the silence timeout.

For hands-free use, enable **Wake word: “hey justt”** on the same page. The
helper then keeps the microphone open while the screen is unlocked, waits for
the exact phrase, and switches to a command recogniser. It pauses on lock, stops
when voice control is disabled, and is off by default. GNOME's microphone dot
stays lit while it is listening, and it costs more battery than push-to-talk.

The wake word is matched only at the end of an utterance and must be the whole
transcript, so “hey, just a second” is ignored. Confidence and cooldown are
adjustable in Preferences.

## Commands

| What | Examples |
| --- | --- |
| Music | `play`, `pause`, `next`, `previous`, `play some jazz` |
| Volume | `volume up`, `volume down`, `volume 40`, `mute` |
| Apps | `open zen`, `open vs code`, `open browser`, `close telegram`, `quit telegram` |
| Web | `open youtube.com`, `open ~/Documents/report.pdf`, `search youtube for lo-fi beats` |
| Setup | `initialize` |
| Desktop | `focus Spotify`, `timer 10 minutes`, `do not disturb` |
| Island | `workout`, `settings`, `lock`, `help` |

Speech is matched against explicit phrases in `lib/voice-intents.js`; an
unrecognised sentence only makes the island repeat what it heard.

App names are matched against every visible `.desktop` entry, including snaps
and Flatpaks, by name, generic name, keywords, executable and desktop ID, so
`open zen`, `open vscode` and `open browser` all resolve. `open` also accepts
URLs, files and folders. `close` closes the app's windows; `quit` also uses the
app's own Quit action, which exits tray apps such as Telegram. Chromium PWAs
such as YouTube and Instagram are only closed, never quit, so the rest of
Chromium is left alone.

`initialize` starts Zen Browser, Telegram and OpenCode, focusing ones that are
already running. `search youtube for …` opens the results in the installed
YouTube app when it is a Chromium PWA, otherwise in the default browser.

## Service

```bash
systemctl --user status justt-voice
journalctl --user -u justt-voice -f
gdbus call --session --dest org.justt.Voice --object-path /org/justt/Voice --method org.justt.Voice.Toggle
```

The model lives in `~/.local/share/justt-island/voice/model`. Override it with
`JUSTT_VOICE_MODEL` in the unit if you want another language.
