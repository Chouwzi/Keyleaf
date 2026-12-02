# Deterministic E2E Audio Fixtures

All audio fixtures in this directory are deterministic `16 kHz` mono recordings used for opaque-box testing of `:audio-capture`, `:ai-pipeline`, `:audio-playback`, and `http://127.0.0.1:8045/v1` `input_audio` integration.

## Inventory

| File | Format | Duration | Transcript / Signal | Target Features |
|---|---|---:|---|---|
| `binary_search_clean.ogg` | Ogg Opus (`16 kHz` input, mono, `22 kbps` VBR, `20 ms` frames) | ~6.9s | *"Today we will study binary search. Binary search runs in O of log n time on a sorted array."* (Windows SAPI) | `F4`, `F5`, `F6`, `F8`, `@contract` |
| `silence_room.ogg` | Ogg Opus (`16 kHz` input, mono, `22 kbps` VBR, `20 ms` frames) | 5.0s | Digital room silence (`anullsrc`) | `F3`, `F5` (`no_lecture_content: true`), `@contract` |
| `backtrack_correction.ogg` | Ogg Opus (`16 kHz` input, mono, `22 kbps` VBR, `20 ms` frames) | ~6.4s | *"Wait, I misspoke, the complexity is O of n log n, not O of n squared."* (Windows SAPI) | `F5`, `F6`, `F7`, `F9` (`update_block`/`retract_block`), `@contract` |
| `cs_lecture_noisy_80hz.wav` | WAV PCM (`pcm_s16le`, `16000 Hz`, mono) | ~5.8s | SAPI CS speech mixed with `80 Hz` (`0.18`) and `60 Hz` (`0.12`) HVAC hum | `F2` (`80 Hz` Butterworth HPF + RMS normalizer) |
| `long_continuous_25s.wav` | WAV PCM (`pcm_s16le`, `16000 Hz`, mono) | 25.0s | Pause-free continuous CS lecture (`silenceremove` + `atrim=0:25`) | `F3` (`20.0s` hard-cap cut + `500 ms` overlap) |
| `vi_en_lecture.ogg` | Ogg Opus (`16 kHz` input, mono, `22 kbps` VBR, `20 ms` frames) | ~6.4s | *"Hôm nay chúng ta học về Binary Search và cây nhị phân tìm kiếm, độ phức tạp O of log n."* (`edge-tts` `vi-VN-HoaiMyNeural`) | `F5`, `F13` (`đ -> d` & bilingual recall) |

## Regeneration

Run from repo root (uses `scripts/env-setup.ps1` and cleans `E:\AI_Hub\temp\voicenote_audio_gen` automatically):

```powershell
pwsh -NoProfile -File "tests/e2e/fixtures/audio/generate-fixtures.ps1"
```

If offline without `edge-tts` access, pass `-AllowOfflineFallback`.
