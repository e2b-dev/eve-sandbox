# @e2b/eve-sandbox

_Experimental._ An [E2B](https://e2b.dev) sandbox backend for Vercel's
[Eve](https://vercel.com/docs/eve) agent framework — the E2B counterpart to
Eve's built-in `vercel()` / `docker()` / `microsandbox()` / `justbash()`
backends. It implements the public `SandboxBackend` interface from `eve/sandbox`,
so no changes to Eve itself are required.

## Install

```bash
npm i @e2b/eve-sandbox e2b
# eve and ai are peer deps provided by your Eve project
```

Set `E2B_API_KEY` (or pass `apiKey` in options).

## Usage

```ts
// agent/sandbox.ts
import { defineSandbox } from "eve/sandbox";
import { e2b } from "@e2b/eve-sandbox";

export default defineSandbox({
  backend: () => e2b({ template: "base" }),
  async bootstrap({ use }) {
    const sandbox = await use();
    await sandbox.run({ command: "sudo apt-get install -y jq" });
  },
});
```

## How it maps to Eve

Eve's `SandboxBackend` is a two-phase lifecycle. This package implements both
over the E2B SDK:

| Eve                                                     | E2B                                                                                                   |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `prewarm(templateKey, bootstrap, seedFiles)`            | build a sandbox, run bootstrap, write seeds, `createSnapshot({ name })`                               |
| `create({ templateKey, sessionKey, existingMetadata })` | reconnect via `Sandbox.connect(sandboxId)`, else fork the snapshot, else `Sandbox.create()` from base |
| `captureState()`                                        | persist `{ sandboxId }`                                                                               |
| `dispose()`                                             | no-op (rely on `autoPause` + reconnect, matching `vercel()`)                                          |
| session `run`/`spawn`/file I/O                          | `commands.run` / `files.read                                                                          | write`(Eve's`buildSandboxSession` builds the public surface from these primitives) |
| `setNetworkPolicy`                                      | `updateNetwork` (Vercel `NetworkPolicy` → E2B rules)                                                  |

## Testing

```bash
npm test          # unit tests (no credentials needed)
npm run type-check
```

The unit suite covers the network-policy mapping, snapshot naming/dedup, the
`buildSandboxSession` replica, and the background-process adapter. A live
integration test in `test/` boots a real E2B sandbox and **auto-skips unless
`E2B_API_KEY` is set**:

```bash
E2B_API_KEY=... npm test   # also runs the live sandbox round-trip
```

### Notes & limitations

- Sessions root at `/workspace` (Eve's convention); created in base setup.
- Sandboxes default to `autoPause: true` so Eve can reconnect after a cold start.
  A killed sandbox loses state and Eve will not rerun `onSession()`.
- Network policy: domain allow-lists and header `transform`s map to E2B rules.
  Per-rule `match` conditions and `forwardURL` proxying have no E2B equivalent
  and throw (rather than silently dropping a security directive).
