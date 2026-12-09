# /// script
# requires-python = ">=3.13"
# ///
"""Озвучивает сценарий для тестов.

Результат в .cache/audio/<id>/ (в git не попадает):
- turns/tNN_000.wav — каждая реплика отдельно;
- <speaker>.wav — дорожка одного говорящего (rep.wav, lead.wav);
- mix.wav — обе дорожки вместе;
- timeline.json — когда начинается и заканчивается каждая реплика, и что от неё ожидается.

Запуск из apps/chrome-extension:
  uv run tools/build-scenario-audio.py test/scenarios/s01-optimove-price-integration.json
"""

import array
import json
import shutil
import subprocess
import sys
import wave
from pathlib import Path

MLX = Path.home() / ".local/bin/mlx_audio.tts.generate"
MODEL = "mlx-community/Kokoro-82M-bf16"
GAP_S = 0.8  # пауза между репликами
LEAD_IN_S = 0.5  # тишина в начале
ROOT = Path(__file__).resolve().parents[1]  # apps/chrome-extension


def synth(text: str, voice: str, work: Path, name: str) -> Path:
    res = subprocess.run(
        [str(MLX), "--model", MODEL, "--voice", voice, "--text", text,
         "--output_path", str(work), "--file_prefix", name, "--audio_format", "wav"],
        capture_output=True, text=True,
    )
    if res.returncode != 0:
        raise RuntimeError(f"{name}: mlx-audio упал:\n{res.stderr[-800:]}")
    files = sorted(work.glob(f"{name}_*.wav"))
    if len(files) != 1:
        raise RuntimeError(f"{name}: ожидался один файл, найдено {len(files)}")
    return files[0]


def read_wav(path: Path):
    with wave.open(str(path), "rb") as w:
        fmt = (w.getframerate(), w.getnchannels(), w.getsampwidth())
        return fmt, w.readframes(w.getnframes())


def write_wav(path: Path, data: bytes, fmt) -> None:
    rate, channels, width = fmt
    with wave.open(str(path), "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(width)
        w.setframerate(rate)
        w.writeframes(bytes(data))


def main() -> None:
    scenario = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    out = ROOT / ".cache" / "audio" / scenario["id"]
    turns_dir = out / "turns"
    if out.exists():
        shutil.rmtree(out)
    turns_dir.mkdir(parents=True)

    # 1. Озвучка каждой реплики отдельно
    fmt = None
    clips = []
    for i, turn in enumerate(scenario["turns"], start=1):
        name = f"t{i:02d}"
        src = synth(turn["text"], scenario["voices"][turn["speaker"]], turns_dir, name)
        clip_fmt, frames = read_wav(src)
        if fmt is None:
            fmt = clip_fmt
        elif clip_fmt != fmt:
            raise RuntimeError(f"{name}: формат {clip_fmt} отличается от {fmt}")
        clips.append((turn, frames))
    rate, channels, width = fmt
    frame_size = channels * width

    # 2. Таймлайн: реплики идут по очереди, между ними пауза
    timeline = []
    t = LEAD_IN_S
    for i, (turn, frames) in enumerate(clips, start=1):
        dur = len(frames) / (rate * frame_size)
        timeline.append({
            "id": f"t{i:02d}",
            "speaker": turn["speaker"],
            "text": turn["text"],
            "start": round(t, 3),
            "end": round(t + dur, 3),
            "expect": turn.get("expect", []),
            "must_not_fire": turn.get("must_not_fire", []),
        })
        t += dur + GAP_S
    end_frames = int(round(t * rate))

    # 3. Дорожки: у каждого говорящего своя, тишина там, где говорит другой
    tracks: dict[str, bytearray] = {}
    for entry, (turn, frames) in zip(timeline, clips):
        track = tracks.setdefault(entry["speaker"], bytearray())
        start_frame = int(round(entry["start"] * rate))
        track += b"\x00" * (start_frame * frame_size - len(track))
        track += frames
    for track in tracks.values():
        track += b"\x00" * (end_frames * frame_size - len(track))
    for speaker, track in tracks.items():
        write_wav(out / f"{speaker}.wav", track, fmt)

    # 4. Микс обеих дорожек (16-бит, с ограничением по уровню)
    if width == 2:
        mixed = array.array("h")
        mixed.frombytes(bytes(end_frames * frame_size))
        for track in tracks.values():
            samples = array.array("h")
            samples.frombytes(bytes(track))
            for i, s in enumerate(samples):
                mixed[i] = max(-32768, min(32767, mixed[i] + s))
        write_wav(out / "mix.wav", mixed.tobytes(), fmt)
    else:
        print(f"mix.wav пропущен: {width * 8}-битный звук, а микс написан для 16 бит")

    (out / "timeline.json").write_text(
        json.dumps(timeline, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(f"Готово: {out}")
    print(f"Реплик: {len(clips)}, длительность: {end_frames / rate:.1f} с, формат: {rate} Гц, {channels} кан., {width * 8} бит")


if __name__ == "__main__":
    main()
