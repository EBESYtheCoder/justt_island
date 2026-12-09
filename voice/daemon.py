#!/usr/bin/env python3
"""Justt Island offline voice helper.

Listens on D-Bus as org.justt.Voice. The island asks it to start listening; it
records 16 kHz mono audio with pw-record, recognises it with a local Vosk model
and emits the transcript back over D-Bus. Nothing is sent over the network.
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
]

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
    <method name="Configure">
      <arg name="max_seconds" type="i" direction="in"/>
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
        log("connected to the session bus")

    def _on_name(self, _connection, _name):
        log("ready on", BUS_NAME)

    def _on_name_lost(self, _connection, _name):
        log("could not own", BUS_NAME)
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
            elif method == "Configure":
                (seconds,) = params.unpack()
                self.max_seconds = max(3, min(30, int(seconds)))
                invocation.return_value(None)
            else:
                invocation.return_dbus_error("org.justt.Voice.UnknownMethod", method)
        except Exception as error:  # noqa: BLE001 - report instead of dropping the call
            log("method", method, "failed:", error)
            try:
                invocation.return_dbus_error("org.justt.Voice.Failed", str(error))
            except Exception:  # noqa: BLE001
                pass

    # ---- listening -------------------------------------------------------

    def start(self):
        if self.listening:
            return
        self.listening = True
        self.stop_event.clear()
        self.emit("State", GLib.Variant("(s)", ("listening",)))
        self.thread = threading.Thread(target=self._listen, name="justt-voice-listen", daemon=True)
        self.thread.start()

    def stop(self):
        self.stop_event.set()
        proc = self.proc
        if proc and proc.poll() is None:
            try:
                proc.terminate()
            except Exception:  # noqa: BLE001
                pass

    def _level(self, chunk):
        samples = array.array("h")
        samples.frombytes(chunk[: len(chunk) // 2 * 2])
        if sys.byteorder == "big":
            samples.byteswap()
        if not samples:
            return
        rms = (sum(sample * sample for sample in samples) / len(samples)) ** 0.5 / 32768.0
        self.emit("Level", GLib.Variant("(d)", (min(1.0, rms ** 0.5 * 3.2),)))

    def _listen(self):
        proc = None
        try:
            from vosk import KaldiRecognizer, Model, SetLogLevel

            SetLogLevel(-1)
            if self.model is None:
                path = resolve_model(model_dir())
                if not (path / "am").exists():
                    raise RuntimeError(f"voice model not found at {path}")
                log("loading model", path)
                self.model = Model(str(path))

            grammar = KaldiRecognizer(self.model, RATE, json.dumps(GRAMMAR))
            grammar.SetWords(True)
            full = KaldiRecognizer(self.model, RATE)
            full.SetWords(True)

            command = [
                "pw-record",
                "--raw",
                "--rate", str(RATE),
                "--channels", "1",
                "--format", "s16",
                "-",
            ]
            proc = subprocess.Popen(
                command,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                bufsize=0,
            )
            self.proc = proc
            log("listening")
            started = time.monotonic()
            partial = ""

            while not self.stop_event.is_set():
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

            if text:
                log("final:", text, f"({score:.2f})")
                self.emit("Final", GLib.Variant("(sd)", (text, score)))
            elif not self.stop_event.is_set():
                # A manual stop with nothing said is a cancel, not an error
                self.emit("Error", GLib.Variant("(s)", ("I did not catch that",)))
        except Exception as error:  # noqa: BLE001 - keep the service alive
            log("error:", error)
            self.emit("Error", GLib.Variant("(s)", (str(error),)))
        finally:
            self.proc = None
            if proc and proc.poll() is None:
                try:
                    proc.terminate()
                except Exception:  # noqa: BLE001
                    pass
            if proc:
                try:
                    proc.wait(timeout=1)
                except Exception:  # noqa: BLE001
                    try:
                        proc.kill()
                    except Exception:  # noqa: BLE001
                        pass
            self.listening = False
            self.emit("State", GLib.Variant("(s)", ("idle",)))
            log("idle")


def main():
    daemon = VoiceDaemon()
    try:
        daemon.run()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
