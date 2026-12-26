# Changelog

## 0.2.0 — public source preparation

- SurfCore-centred overlay: `qq-private@0.2.0` thin transport shell, shared `local-companion`, shared `local-voice`, optional pet bridge.
- One canonical conversation for QQ and optional desktop shell; voice replies persisted as tagged text (`modality:"voice"`) in append-only long-term memory.
- QQ voice delivery acknowledged by SnowLuma receipt before long-term memory write; failure falls back to text without a voice tag.
- Voice-intent recognizer covers natural phrasing: clauses after context, bare “用语音”, audio/sound synonyms, conversational fillers, “能不能” questions; negations and capability questions excluded. Regression tests added.
- Source metadata is kept only in system prompt metadata, never inline in assistant content, to prevent the model echoing provenance tags.
- Public repository prepared without binaries, runtime data, tokens, personal settings, character models, voice recordings or weights.
- Optional deploy scripts in `deploy/windows/` require a local `shutiao-deploy.json`; personal icon and model assets are not included.

### Historical internal milestones (not upstream SurfCore releases)

- 0.1.x explored a QQ-only adapter with independent history and TTS before consolidating on the shared core. Those implementations and private data are intentionally not part of this public snapshot.
