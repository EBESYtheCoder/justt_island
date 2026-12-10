#!/usr/bin/env python3
"""Justt Island offline voice helper.

Listens on D-Bus as org.justt.Voice. The island asks it to start listening; it
records 16 kHz mono audio with pw-record, recognises it with a local Vosk model
and emits the transcript back over D-Bus. Nothing is sent over the network.

A second, opt-in mode keeps the microphone open while the screen is unlocked and
waits for the wake phrase. That stream is local only and pauses on lock.
"""

import array
import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import gi

gi.require_version("GLib", "2.0")
gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib

BUS_NAME = "org.justt.Voice"
OBJECT_PATH = "/org/justt/Voice"
INTERFACE = "org.justt.Voice"
RATE = 16000
CHUNK = 4000  # 125 ms of 16-bit mono audio

# A restricted grammar makes short commands far more reliable than the full
# model alone, while the full recognizer still handles app names and free-form
# "play <something>" queries. Words outside the model's vocabulary are ignored
# by Vosk, so only common command words are listed here.
GRAMMAR = [
    "play", "pause", "resume", "next", "next track", "previous", "previous track",
    "stop", "stop the music", "volume up", "volume down", "mute", "louder", "quieter",
    "turn it up", "turn it down", "lock", "lock the screen", "lock my screen",
    "workout", "do not disturb", "do not disturb off", "help", "cancel",
    "initialize", "init", "start my day", "start my setup",
    "close", "quit", "exit",
]

# The brand is spelled Justt but spoken like "just". Only endpoint results whose
# whole transcript is the wake phrase count: "hey, just a second" ends up with
# an extra unknown token and is ignored, which kills the most common false hit.
WAKE_PHRASES = ["hey just", "[unk]"]
WAKE_TEXTS = {"hey just", "hey justt"}

XML = """
<node>
  <interface name="org.justt.Voice">
    <method name="Toggle">
      <arg name="listening" type="b" direction="out"/>
    </method>
    <method name="StartListening">
      <arg name="listening" type="b" direction="out"/>
    </method>
    <method name="StopListening"/>
    <method name="SetWake">
      <arg name="enabled" type="b" direction="in"/>
      <arg name="active" type="b" direction="out"/>
    </method>
    <method name="Configure">
      <arg name="max_seconds" type="i" direction="in"/>
    </method>
    <method name="ConfigureWake">
      <arg name="confidence" type="i" direction="in"/>
      <arg name="cooldown" type="i" direction="in"/>
    </method>
    <signal name="State">
      <arg name="state" type="s"/>
    </signal>
    <signal name="Partial">
      <arg name="text" type="s"/>
    </signal>
    <signal name="Final">
      <arg name="text" type="s"/>
      <arg name="confidence" type="d"/>
    </signal>
    <signal name="Level">
      <arg name="level" type="d"/>
    </signal>
    <signal name="Error">
      <arg name="message" type="s"/>
    </signal>
  </interface>
</node>
"""


def log(*args):
    print("justt-voice:", *args, file=sys.stderr, flush=True)


def model_dir():
    env = os.environ.get("JUSTT_VOICE_MODEL")
    if env:
        return Path(env).expanduser()
    data = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(data) / "justt-island" / "voice" / "model"


def resolve_model(path):
    """Accept either the model folder itself or a zip that still has its top folder."""
    if (path / "am").exists() or (path / "conf").exists():
        return path
    if path.is_dir():
        for child in sorted(path.iterdir()):
            if child.is_dir() and ((child / "am").exists() or (child / "conf").exists()):
                return child
    return path


def confidence(result):
    words = result.get("result") or []
    if not words:
        return 0.0
    return sum(float(word.get("conf", 0.0)) for word in words) / len(words)


def normalise(text):
    return " ".join("".join(c if c.isalnum() or c == "'" else " " for c in text.lower()).split())


GRAMMAR_SET = {normalise(phrase) for phrase in GRAMMAR}


def choose(grammar_text, full_text, grammar_result, full_result):
    """Pick the better of the two recognisers.

    The grammar pass nails short commands but sometimes turns "open firefox"
    into a stray grammar word; the full pass is best for names and free-form
    "play <something>" queries but can hallucinate whole sentences on a short
    command. Keep a grammar match only when it is a real phrase from the list,
    and let the full result win when it extends that phrase with a query.
    """
    grammar = normalise(grammar_text)
    full = normalise(full_text)
    if grammar not in GRAMMAR_SET:
        return full_text, confidence(full_result)
    if full.startswith(grammar) and len(full) > len(grammar):
        return full_text, confidence(full_result)
    return grammar_text, 1.0


class VoiceDaemon:
    def __init__(self):
        self.connection = None
        self.loop = None
        self.node = Gio.DBusNodeInfo.new_for_xml(XML)
        self.model = None
        self.max_seconds = 12
        self.listening = False
        self.stop_event = threading.Event()
        self.thread = None
        self.proc = None

        self.wake_enabled = False
        self.wake_threshold = 0.85
        self.wake_cooldown = 2.0
        self._wake_thread = None
        self._wake_proc = None
        self._wake_stop = threading.Event()
        self._last_wake = 0.0
        self._screen_locked = False
        self._screen_signal = 0
        self._model_lock = threading.Lock()
        self._mode_lock = threading.Lock()

    # ---- D-Bus -----------------------------------------------------------

    def run(self):
        self.loop = GLib.MainLoop()
        Gio.bus_own_name(
            Gio.BusType.SESSION,
            BUS_NAME,
            Gio.BusNameOwnerFlags.ALLOW_REPLACEMENT | Gio.BusNameOwnerFlags.REPLACE,
            self._on_bus,
            self._on_name,
            self._on_name_lost,
        )
        self.loop.run()

    def _on_bus(self, connection, _name):
        self.connection = connection
        connection.register_object(OBJECT_PATH, self.node.interfaces[0], self._handle, None, None)
        self._watch_screen_lock()
        log("connected to the session bus")

    def _on_name(self, _connection, _name):
        log("ready on", BUS_NAME)

    def _on_name_lost(self, _connection, _name):
        log("could not own", BUS_NAME)
        self._wake_stop.set()
        self._stop_wake_capture()
        self.stop()
        if self.loop:
            self.loop.quit()

    def emit(self, name, variant):
        if not self.connection:
            return

        def send():
            try:
                self.connection.emit_signal(None, OBJECT_PATH, INTERFACE, name, variant)
            except Exception as error:  # noqa: BLE001 - a failed signal must not kill the helper
                log("could not emit", name, error)
            return GLib.SOURCE_REMOVE

        GLib.idle_add(send)

    def _handle(self, _connection, _sender, _path, _iface, method, params, invocation):
        try:
            if method == "Toggle":
                if self.listening:
                    self.stop()
                    on = False
                else:
                    self.start()
                    on = True
                invocation.return_value(GLib.Variant("(b)", (on,)))
            elif method == "StartListening":
                self.start()
                invocation.return_value(GLib.Variant("(b)", (True,)))
            elif method == "StopListening":
                self.stop()
                invocation.return_value(None)
            elif method == "SetWake":
                (enabled,) = params.unpack()
                self.set_wake(bool(enabled))
                invocation.return_value(GLib.Variant("(b)", (self.wake_enabled,)))
            elif method == "Configure":
                (seconds,) = params.unpack()
                self.max_seconds = max(3, min(30, int(seconds)))
                invocation.return_value(None)
            elif method == "ConfigureWake":
                (threshold, cooldown) = params.unpack()
                self.wake_threshold = max(0.5, min(1.0, int(threshold) / 100))
                self.wake_cooldown = max(1, min(10, int(cooldown)))
                invocation.return_value(None)
            else:
                invocation.return_dbus_error("org.justt.Voice.UnknownMethod", method)
        except Exception as error:  # noqa: BLE001 - report instead of dropping the call
            log("method", method, "failed:", error)
            try:
                invocation.return_dbus_error("org.justt.Voice.Failed", str(error))
            except Exception:  # noqa: BLE001
                pass

    # ---- screen lock -----------------------------------------------------

    def _watch_screen_lock(self):
        try:
            self._screen_signal = self.connection.signal_subscribe(
                "org.gnome.ScreenSaver", "org.gnome.ScreenSaver", "ActiveChanged",
                "/org/gnome/ScreenSaver", None, Gio.DBusSignalFlags.NONE,
                self._on_screen_active)
        except Exception as error:  # noqa: BLE001 - wake still works without the lock hint
            log("could not watch the screen lock:", error)
        self._screen_locked = self._screen_is_locked()

    def _screen_is_locked(self):
        try:
            value = self.connection.call_sync(
                "org.gnome.ScreenSaver", "/org/gnome/ScreenSaver", "org.gnome.ScreenSaver",
                "GetActive", None, GLib.VariantType("(b)"), Gio.DBusCallFlags.NONE, 1000, None)
            return bool(value.unpack()[0])
        except Exception:  # noqa: BLE001 - treat an unavailable daemon as unlocked
            return False

    def _on_screen_active(self, _conn, _sender, _path, _iface, _signal, params):
        try:
            locked = bool(params.unpack()[0])
        except Exception:  # noqa: BLE001
            return
        if locked == self._screen_locked:
            return
        self._screen_locked = locked
        log("screen", "locked" if locked else "unlocked")
        if locked:
            self.stop()
            self._stop_wake_capture()

    # ---- model and recorder ---------------------------------------------

    def _ensure_model(self):
        if self.model is not None:
            return self.model
        with self._model_lock:
            if self.model is not None:
                return self.model
            from vosk import Model, SetLogLevel

            SetLogLevel(-1)
            path = resolve_model(model_dir())
            if not (path / "am").exists():
                raise RuntimeError(f"voice model not found at {path}")
            log("loading model", path)
            self.model = Model(str(path))
        return self.model

    def _spawn_record(self):
        return subprocess.Popen(
            [
                "pw-record",
                "--raw",
                "--rate", str(RATE),
                "--channels", "1",
                "--format", "s16",
                "-",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            bufsize=0,
        )

    @staticmethod
    def _terminate(proc):
        if proc and proc.poll() is None:
            try:
                proc.terminate()
            except Exception:  # noqa: BLE001
                pass

    @staticmethod
    def _reap(proc):
        if not proc:
            return
        try:
            proc.wait(timeout=1)
        except Exception:  # noqa: BLE001
            try:
                proc.kill()
                proc.wait(timeout=1)
            except Exception:  # noqa: BLE001
                pass

    @staticmethod
    def _rms(chunk):
        samples = array.array("h")
        samples.frombytes(chunk[: len(chunk) // 2 * 2])
        if sys.byteorder == "big":
            samples.byteswap()
        if not samples:
            return 0.0
        return (sum(sample * sample for sample in samples) / len(samples)) ** 0.5 / 32768.0

    def _level(self, chunk):
        rms = self._rms(chunk)
        if rms:
            self.emit("Level", GLib.Variant("(d)", (min(1.0, rms ** 0.5 * 3.2),)))

    # ---- listening -------------------------------------------------------

    def start(self):
        with self._mode_lock:
            if self.listening:
                return
            self.listening = True
        self.stop_event.clear()
        self._stop_wake_capture()
        self.emit("State", GLib.Variant("(s)", ("listening",)))
        self.thread = threading.Thread(target=self._listen, name="justt-voice-listen", daemon=True)
        self.thread.start()

    def stop(self):
        self.stop_event.set()
        self._terminate(self.proc)

    def _listen(self):
        self._listen_session("listening")

    def _listen_session(self, reason, quiet_empty=False, proc=None):
        reuse = proc is not None
        try:
            self._ensure_model()
            from vosk import KaldiRecognizer

            if proc is None:
                proc = self._spawn_record()
            self.proc = proc
            log(reason)
            self._command_loop(proc, quiet_empty)
        except Exception as error:  # noqa: BLE001 - keep the service alive
            log("error:", error)
            self.emit("Error", GLib.Variant("(s)", (str(error),)))
        finally:
            self.proc = None
            if proc is not None and not reuse:
                self._terminate(proc)
                self._reap(proc)
            self.listening = False
            self.emit("State", GLib.Variant("(s)", ("idle",)))
            log("idle")

    def _command_loop(self, proc, quiet_empty):
        from vosk import KaldiRecognizer

        grammar = KaldiRecognizer(self.model, RATE, json.dumps(GRAMMAR))
        grammar.SetWords(True)
        full = KaldiRecognizer(self.model, RATE)
        full.SetWords(True)

        started = time.monotonic()
        partial = ""
        while not self.stop_event.is_set() and not self._screen_locked:
            chunk = proc.stdout.read(CHUNK)
            if not chunk:
                break
            self._level(chunk)
            grammar_done = grammar.AcceptWaveform(chunk)
            full_done = full.AcceptWaveform(chunk)
            if grammar_done or full_done:
                break
            if time.monotonic() - started > self.max_seconds:
                log("reached", self.max_seconds, "seconds")
                break
            current = json.loads(full.PartialResult()).get("partial", "").strip()
            if not current:
                current = json.loads(grammar.PartialResult()).get("partial", "").strip()
            if current and current != partial:
                partial = current
                self.emit("Partial", GLib.Variant("(s)", (current,)))

        grammar_result = json.loads(grammar.Result())
        full_result = json.loads(full.Result())
        text, score = choose(
            grammar_result.get("text", "").strip(),
            full_result.get("text", "").strip(),
            grammar_result,
            full_result,
        )

        if text and not self._screen_locked:
            log("final:", text, f"({score:.2f})")
            self.emit("Final", GLib.Variant("(sd)", (text, score)))
        elif not self.stop_event.is_set() and not self._screen_locked and not quiet_empty:
            # A manual stop with nothing said is a cancel, not an error
            self.emit("Error", GLib.Variant("(s)", ("I did not catch that",)))

    # ---- wake word -------------------------------------------------------

    def set_wake(self, enabled):
        if enabled == self.wake_enabled:
            if enabled:
                self._ensure_wake_thread()
            return
        self.wake_enabled = enabled
        log("wake", "on" if enabled else "off")
        if enabled:
            self._ensure_wake_thread()
        else:
            self._stop_wake_capture()

    def _ensure_wake_thread(self):
        if self._wake_thread and self._wake_thread.is_alive():
            return
        self._wake_thread = threading.Thread(target=self._wake_loop, name="justt-voice-wake", daemon=True)
        self._wake_thread.start()

    def _stop_wake_capture(self):
        self._terminate(self._wake_proc)

    def _wake_loop(self):
        from vosk import KaldiRecognizer

        backoff = 1.0
        while not self._wake_stop.is_set():
            if not self.wake_enabled or self._screen_locked or self.listening:
                time.sleep(0.2)
                continue

            proc = None
            hit = None
            try:
                model = self._ensure_model()
                wake = KaldiRecognizer(model, RATE, json.dumps(WAKE_PHRASES))
                wake.SetWords(True)
                proc = self._spawn_record()
                self._wake_proc = proc
                log("wake listening")
                backoff = 1.0

                while (not self._wake_stop.is_set() and self.wake_enabled
                       and not self._screen_locked and not self.listening):
                    chunk = proc.stdout.read(CHUNK)
                    if not chunk:
                        log("wake capture ended")
                        break
                    if not wake.AcceptWaveform(chunk):
                        continue
                    result = json.loads(wake.Result())
                    text = normalise(result.get("text", ""))
                    score = confidence(result)
                    if text:
                        log("wake heard:", repr(text), f"({score:.2f})")
                    if text in WAKE_TEXTS and score >= self.wake_threshold:
                        hit = (text, score)
                        break

                if hit:
                    now = time.monotonic()
                    if now - self._last_wake < self.wake_cooldown:
                        log("wake ignored (cooldown)")
                        hit = None
                    else:
                        self._last_wake = now
                        log("wake:", hit[0], f"({hit[1]:.2f})")
            except Exception as error:  # noqa: BLE001 - retry the capture instead of dying
                log("wake error:", error)
            finally:
                self._wake_proc = None
                # On a hit the open stream is handed to the command recogniser
                if not hit:
                    self._terminate(proc)

            if hit:
                with self._mode_lock:
                    if self.listening or self._screen_locked or not self.wake_enabled:
                        hit = None
                    else:
                        # Reuse the open stream: after the endpoint the user is
                        # about to speak the command, so no audio is lost.
                        self.listening = True
                if hit:
                    self.stop_event.clear()
                    self.emit("State", GLib.Variant("(s)", ("listening",)))
                    try:
                        self._listen_session("listening after wake", quiet_empty=True, proc=proc)
                    finally:
                        self._terminate(proc)
                        self._reap(proc)
                    proc = None
            else:
                time.sleep(backoff)
                backoff = min(10.0, backoff * 1.5)

            if proc:
                self._terminate(proc)
                self._reap(proc)


def main():
    daemon = VoiceDaemon()
    try:
        daemon.run()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
