# Third-party notices

This repository contains original integration source code and documentation. It intentionally does not bundle the full SurfCore distribution, Electron, SurfPet assets, GPT-SoVITS or any model/vocal data.

## SurfCore

- Upstream: `Mieksido/surfcore` (as identified by the upstream package metadata); target of this overlay: **0.8.11-pre-release.1**.
- License: **SurfCore 非商业使用许可证**. The exact upstream notice is included at `third_party/surfcore/LICENSE`.
- The license permits non-commercial use, copying, modification and redistribution with the notice and original copyright/license statements retained; commercial use is prohibited. Third-party components remain under their own licenses.
- This project is an independent overlay/add-on. Install SurfCore separately from its legitimate source; this repository does not redistribute the upstream binary, UI art, full `client.js`, or other upstream bundles. The small compatibility patch in `patches/` contains the context needed to apply against that version and is subject to the upstream license.
- The root MIT `LICENSE` applies only to the original code of this integration project. It does not relicense SurfCore or any third-party material.

## GPT-SoVITS

- <https://github.com/RVC-Boss/GPT-SoVITS>
- Used as an optional, separately installed local TTS service over HTTP. Not bundled.
- Refer to the upstream project's license and model-card terms before downloading weights. Voice/reference audio and fine-tuned weights are user-supplied and must respect their own licenses.

## SnowLuma / QQ / OneBot

- SnowLuma and the QQ client are separate local installations used for transport. Not bundled.
- The QQ adapter speaks a small subset of OneBot v11 HTTP/WebSocket concepts. Product names are used only for interoperability description.

## Pet shells and models

- The optional desktop shell is a separate Electron/Live2D process, not part of this repository.
- **BanG Dream! related pet models, character skins, voice samples, art, personas and reference audio are not included, shown, or redistributed here.** See `NOTICE_PET_MODELS.md`. Users must obtain and configure their own lawfully usable model and assets.

## Electron

- Not bundled. If a user separately distributes an Electron app/runtime, they must include Electron's own LICENSE and `LICENSES.chromium.html` or other notices as required by their distribution.
