# Changelog

## 0.1.0

First release.

- `plotweaver.STT`: real-time transcription over Plotweaver's WebSocket in Yoruba, Hausa, Igbo, Nigerian Pidgin and Nigerian English, with interim and final transcripts, the languages heard, word lists with pronunciation hints, the medical domain and smart or verbatim formatting. Reconnects when Plotweaver ends a stream, resends unfinished audio after a dropped connection, and waits for `retry_after_s` when Plotweaver is busy.
- `plotweaver.STT.recognize()`: batch transcription, including the 20 beta languages.
- `plotweaver.TTS`: streamed speech in the five Nigerian languages and whole-file speech, resampled to 24 kHz, in the other languages, with voice, model, mode and number reading options.
