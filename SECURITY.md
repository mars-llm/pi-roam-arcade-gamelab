# Security Policy

Arcade GameLab serves children and families who self-host Pi Roam. Security and privacy controls apply to every game and export path.

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.1.x` | Yes |

## Defense Layers

1. **Opaque-origin game sandbox**: Games run inside `sandbox="allow-scripts allow-pointer-lock"` iframes with `default-src 'none'` and `connect-src 'none'`. An ephemeral in-memory storage shim blocks cookie and storage persistence.
2. **Pre-flight script validator**: Every `saveGame`, `editGame`, and `proposeUpgrade` runs V8 syntax checking, unclosed-`<script>` detection, and an O(N) Temporal Dead Zone (TDZ) analyzer. It rejects `eval`, `fetch`, `XMLHttpRequest`, `WebSocket`, `localStorage`, `<meta http-equiv="refresh">`, embedded frames, `ctx.filter` blur traps, and tight intervals.
3. **Privacy-vetted offline export**: The exporter merges lab child and robot names with parent blocklist terms. It strips HTML comments, metadata, and stale CSP tags, scans decoded SVG and text payloads, rejects private hosts and leaks with HTTP 422, and places `<meta charset="utf-8">` and strict CSP before all scripts.
4. **Cross-lab authorization and SSRF controls**: Every `RobotKind` and `StudioKind` method enforces explicit role ticks (`Viewer`, `Participant`, `Editor`, `Admin`). Speech tokens stay in Pi Roam `Secrets`. Outbound HTTP requests enforce socket-level DNS IP validation against cloud metadata, link-local, unspecified, and NAT64/IPv4-mapped ranges with redirects disabled.

## Reporting a Vulnerability

Report security vulnerabilities privately through GitHub Security Advisories at https://github.com/Marsmensch/pi-roam-arcade-gamelab/security/advisories/new. Do not open public issues for security bugs. Include reproduction steps and affected versions.
