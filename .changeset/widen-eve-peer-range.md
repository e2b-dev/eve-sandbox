---
"@e2b/eve-sandbox": patch
---

Support eve 0.13–0.17. The public `SandboxBackend` interface is unchanged across
these releases, so no code changes were needed — the peer range is widened to
`>=0.13.0 <0.18.0`. The `ai` peer is relaxed from the exact `7.0.0-beta.178` pin
to `^7.0.0` to match eve 0.17's move to the stable `ai` v7 line.
