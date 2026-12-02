"""Run Beat This! locally and summarize its beat grid for Drum Card Library."""
import contextlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

import certifi
import numpy as np
import torch
from beat_this.inference import LogMelSpect, Postprocessor, Spect2Frames

SAMPLE_RATE = 22050
os.environ.setdefault("SSL_CERT_FILE", certifi.where())
os.environ.setdefault("TORCH_FORCE_WEIGHTS_ONLY_LOAD", "1")
torch.hub.set_dir(str(Path(__file__).resolve().parents[1] / ".audio-tools" / "beat-model"))
torch.set_num_threads(4)


def refine_attacks(beats, signal):
    """Move a beat only when there is a clear nearby attack in the audio."""
    hop = round(SAMPLE_RATE / 1000)
    window = 26 * hop
    refined = beats.copy()
    for i, beat in enumerate(beats):
        center = round(beat * SAMPLE_RATE)
        lo, hi = center - window, center + window
        if lo < 0 or hi > len(signal):
            continue
        audio = signal[lo:hi].reshape(-1, hop)
        energy = np.sqrt(np.mean(audio * audio, axis=1))
        brightness = np.sqrt(np.mean(np.diff(audio, axis=1) ** 2, axis=1))
        envelope = np.log1p(100 * energy) + np.log1p(80 * brightness)
        # A centered change score places a peak near the beginning of an attack.
        smoothed = np.convolve(envelope, np.ones(4) / 4, mode="valid")
        attack = smoothed[4:] - smoothed[:-4]
        zeros = 4
        candidates = attack[4:-4].copy()
        if not len(candidates):
            continue
        index = int(np.argmax(candidates))
        strength = float(candidates[index])
        if strength < 0.22 or strength < np.median(np.abs(candidates)) * 4:
            continue
        frame = int(index + 4 + zeros)
        refined[i] = (lo + frame * hop) / SAMPLE_RATE
    return refined


def stable_period(gaps):
    if len(gaps) < 4:
        return None
    center = float(np.median(gaps))
    if not 0.18 <= center <= 2.2:
        return None
    if np.count_nonzero(np.abs(gaps - center) <= center * 0.09) < len(gaps) * 0.8:
        return None
    return center


def stabilize_beats(beats, signal):
    """Repair short tracking glitches only when both sides agree on pulse and phase."""
    if len(beats) < 11:
        return beats, 0
    gaps = np.diff(beats)
    fixed = [float(beats[0])]
    repairs = 0
    i = 0
    neighborhood = 5
    while i < len(gaps):
        left = stable_period(gaps[max(0, i - neighborhood):i])
        replacement = None
        if left and abs(gaps[i] - left) > left * 0.24:
            for end in range(i + 1, min(i + 9, len(gaps))):
                right = stable_period(gaps[end:end + neighborhood])
                if right is None or abs(right - left) > left * 0.07:
                    continue
                period = (left + right) / 2
                span = beats[end] - beats[i]
                steps = round(span / period)
                if not 1 <= steps <= 6 or abs(span - steps * period) > period * 0.14:
                    continue
                if np.all(np.abs(gaps[i:end] - period) <= period * 0.24):
                    continue
                # Leave a long break alone if the audio really goes quiet.
                if steps >= 2:
                    lo = max(0, round(beats[i] * SAMPLE_RATE))
                    hi = min(len(signal), round(beats[end] * SAMPLE_RATE))
                    window = signal[lo:hi]
                    if not len(window) or np.sqrt(np.mean(window * window)) < 0.001:
                        continue
                replacement = (end, steps)
                break
        if replacement is None:
            fixed.append(float(beats[i + 1]))
            i += 1
            continue
        end, steps = replacement
        fixed.extend(np.linspace(beats[i], beats[end], steps + 1)[1:].tolist())
        repairs += 1
        i = end
    return np.asarray(fixed), repairs


def grid_summary(beats, downbeats, signal):
    if len(beats) < 8:
        return None
    gaps = np.diff(beats)
    valid = gaps[(gaps >= 0.2) & (gaps <= 2.0)]
    if len(valid) < 6:
        return None
    period = float(np.median(valid))
    close = np.abs(gaps - period) <= max(0.04, period * 0.12)

    # Tempo summarizes the grid for naming. It does not schedule the clicks.
    for width in (16, 8, 4):
        if len(gaps) < width:
            continue
        windows = np.convolve(close, np.ones(width, dtype=int), mode="valid") == width
        if np.count_nonzero(windows) >= 3:
            spans = (beats[width:] - beats[:-width]) / width
            period = float(np.median(spans[windows]))
            break

    # Remove nearly coincident predictions at inference block seams.
    beats = beats[np.r_[True, np.diff(beats) > 0.14]]
    beats, repairs = stabilize_beats(beats, signal)
    bpm = round(60 / period, 1)
    if bpm > 140:
        bpm /= 2
        # Skip alternating beats, retaining parity across a missed prediction.
        spans = np.maximum(1, np.rint(np.diff(beats) / period)).astype(int)
        beat_index = np.r_[0, np.cumsum(spans)]
        anchor = 0
        if len(downbeats):
            anchor = beat_index[int(np.argmin(np.abs(beats - downbeats[0])))]
        beats = beats[beat_index % 2 == anchor % 2]
        beats, half_repairs = stabilize_beats(beats, signal)
        repairs += half_repairs
    refined = refine_attacks(beats, signal)
    return {"bpm": bpm, "offset": round(float(refined[0]), 3),
            "beats": np.round(refined, 6).tolist(), "repairedSections": repairs}


class Analyzer:
    def __init__(self):
        self.mel = LogMelSpect(device="cpu")
        self.decode_beats = Postprocessor(type="minimal")
        self.device = "mps" if torch.backends.mps.is_available() else "cpu"
        self.model = Spect2Frames(checkpoint_path="final0", device="cpu")
        if self.device == "mps":
            try:
                self.model.model.to("mps")
                self.model.device = torch.device("mps")
            except RuntimeError:
                self.use_cpu()

    def use_cpu(self):
        self.device = "cpu"
        self.model.model.to("cpu")
        self.model.device = torch.device("cpu")

    def predict(self, signal):
        with torch.inference_mode():
            mel = self.mel(torch.tensor(signal, dtype=torch.float32))
            try:
                logits = self.model(mel.to(self.device))
            except (RuntimeError, NotImplementedError):
                if self.device == "cpu":
                    raise
                self.use_cpu()
                logits = self.model(mel)
            return self.decode_beats(*(logit.cpu() for logit in logits))

    def detect(self, path, ffmpeg):
        with tempfile.TemporaryFile() as decoded:
            subprocess.run(
                [ffmpeg, "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe",
                 "-i", path, "-map", "0:a:0", "-t", "3600", "-ac", "1", "-ar",
                 str(SAMPLE_RATE), "-f", "f32le", "pipe:1"],
                stdout=decoded, stderr=subprocess.PIPE, timeout=90, check=True,
            )
            if decoded.tell() < SAMPLE_RATE * 4 * 4:
                return None
            signal = np.memmap(decoded, dtype="<f4", mode="r")
            beats, downbeats = [], []
            block_frames = 90 * SAMPLE_RATE
            context = 6 * SAMPLE_RATE
            for begin in range(0, len(signal), block_frames):
                end = min(begin + block_frames, len(signal))
                lo = max(0, begin - context)
                hi = min(len(signal), end + context)
                chunk = signal[lo:hi]
                if np.max(np.abs(chunk)) < 1e-5:
                    continue
                for times, target in zip(self.predict(chunk), (beats, downbeats)):
                    frames = np.rint(times * SAMPLE_RATE).astype(int) + lo
                    target.extend((frames[(frames >= begin) & (frames < end)] / SAMPLE_RATE).tolist())
            return grid_summary(np.asarray(beats), np.asarray(downbeats), signal)


def reference_alignment(reference, backing, ffmpeg, duration):
    """Find a shared waveform offset across several sections of the same mix."""
    rate = 2000
    margin = 2
    length = min(10, duration - 2 * margin)
    if length < 3:
        raise ValueError("The audio is too short to verify alignment.")

    def window(path, start, seconds):
        data = subprocess.check_output(
            [ffmpeg, "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe",
             "-ss", str(start), "-i", path, "-t", str(seconds), "-ac", "1", "-ar",
             str(rate), "-f", "f32le", "pipe:1"], timeout=30,
        )
        return np.frombuffer(data, dtype="<f4").astype(np.float64)

    offsets = []
    for fraction in (0.1, 0.45, 0.8):
        start = margin + max(0, duration - length - 2 * margin) * fraction
        original = window(reference, start, length)
        candidate = window(backing, start - margin, length + 2 * margin)
        if len(original) < 3 * rate or len(candidate) < len(original):
            continue
        original -= original.mean()
        candidate -= candidate.mean()
        power = np.linalg.norm(original)
        if power < 0.05:
            continue
        count = 1 + len(candidate) - len(original)
        nfft = 1 << (len(candidate) + len(original) - 1).bit_length()
        corr = np.fft.irfft(np.conj(np.fft.rfft(original, nfft)) * np.fft.rfft(candidate, nfft), nfft)[:count]
        energies = np.r_[0, np.cumsum(candidate * candidate)]
        denominators = power * np.sqrt(np.maximum(0, energies[len(original):] - energies[:-len(original)]))
        scores = corr / np.maximum(denominators, 1e-10)
        peak = int(np.argmax(scores))
        if scores[peak] >= 0.25:
            offsets.append(peak / rate - margin)

    for offset in offsets:
        agreeing = [other for other in offsets if abs(other - offset) <= 0.02]
        if len(agreeing) >= 2:
            return float(np.median(agreeing))
    raise ValueError("The original could not be aligned reliably. Choose the same recording and edit as the song on the card.")


def main():
    model = None
    if len(sys.argv) == 6 and sys.argv[1] == "--align":
        ref, backing, ffmpeg, seconds = sys.argv[2:]
        try:
            print(json.dumps({"offset": reference_alignment(ref, backing, ffmpeg, float(seconds))}))
        except Exception as error:
            print(json.dumps({"error": str(error)}))
        return
    if sys.argv[1:] == ["--warmup"]:
        model = Analyzer()
        print(f"Beat This! is ready ({model.device}).")
        return

    for line in sys.stdin:
        try:
            request = json.loads(line)
            with contextlib.redirect_stdout(sys.stderr):
                if model is None:
                    model = Analyzer()
                tempo = model.detect(request["path"], request["ffmpeg"])
            result = {"tempo": tempo, "device": model.device}
        except Exception as error:
            result = {"error": str(error)}
        print(json.dumps(result), flush=True)


if __name__ == "__main__":
    main()
