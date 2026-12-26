# Third-Party Notices

This repository is licensed under the MIT License (`Copyright (c) 2026 Marsmensch <928334+Marsmensch@users.noreply.github.com>`). It builds on and uses the third-party components listed below.

## Derived and Ported Source Components

| Component | Version / Commit | Author | License | Source URL |
| --- | --- | --- | --- | --- |
| `pi-gamelab` (original Pi Roam GameLab concept, robot/speech workspace architecture, gamepad bridge, and voice loop plumbing) | Upstream `main` (2026) | Mario Zechner (`@badlogic`) | Unspecified in upstream repo (no root `LICENSE` file as of 2026-12-26; verify upstream permission before public redistribution) | https://github.com/badlogic/pi-gamelab |

All UI icons in `assets/logo.svg` and `kid-view.tsx`, all synthetic UI screenshots in `assets/screenshots/`, the acoustic barge-in detector in `voice/barge-in.ts`, and all Pixel Forge C99 code and QAT-INT4 weights (`pixel-forge/`) are original works owned by Marsmensch (2026, MIT).

## Direct, Peer, and Development Dependencies

| Package | Version | Author / Organization | License | Source URL |
| --- | --- | --- | --- | --- |
| `@earendil-works/pi-roam` | `^1.12.0` | Earendil Inc. | MIT | https://github.com/earendil-works/pi-roam |
| `@earendil-works/elanor-react` | `>=0.1.0` (provided by Pi Roam) | Earendil Inc. | MIT | https://github.com/earendil-works/pi-roam |
| `react` | `>=19.0.0` (provided by Pi Roam) | Meta Platforms, Inc. | MIT | https://github.com/facebook/react |
| `@biomejs/biome` | `2.3.5` | Biome Contributors | MIT OR Apache-2.0 | https://github.com/biomejs/biome |
| `@types/node` | `22.19.19` | DefinitelyTyped Contributors | MIT | https://github.com/DefinitelyTyped/DefinitelyTyped |
| `typescript` | `7.1.1-rc` | Microsoft Corporation | Apache-2.0 | https://github.com/microsoft/TypeScript |

## MIT License Text (Applies to MIT-Licensed Components Above)

```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
