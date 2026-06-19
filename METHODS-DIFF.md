# Method diff: our E2B backend vs Eve's `vercel()` backend

The honest comparison has **three layers**. Only Layer 1 is a contract; the rest
is implementation detail. (An earlier flat name-by-name table conflated them and
made it look like we diverged far more than we did.)

## Layer 1 — Eve-mandated contract (identical in both; we only swap the SDK call)

These names and shapes are dictated by Eve's `SandboxBackend` / `SandboxBackendHandle`
/ `SandboxSession` types. We added/removed/renamed **nothing** here — we adapted the
body to call `e2b` instead of `@vercel/sandbox`.

| Eve method (same in both)                                               | Vercel impl (`@vercel/sandbox`)       | Ours (`e2b`)                               |
| ----------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------ |
| `create()`                                                              | `Sandbox.get(name)` / create          | `Sandbox.connect(id)` / `Sandbox.create()` |
| `prewarm()`                                                             | `sandbox.snapshot()`                  | `sandbox.createSnapshot({ name })`         |
| `captureState()`                                                        | `{ sandboxName }`                     | `{ sandboxId }`                            |
| `dispose()`                                                             | no-op                                 | no-op                                      |
| `useSessionFn()`                                                        | `sandbox.update(opts)`                | `sandbox.updateNetwork(...)`               |
| `session.run()`                                                         | via `spawn`                           | via `spawn`                                |
| `session.spawn()`                                                       | `sandbox.runCommand({ detached })`    | `sandbox.commands.run({ background })`     |
| `session.readFile()`                                                    | `sandbox.readFile()`                  | `sandbox.files.read({ format: 'stream' })` |
| `session.writeFile()`                                                   | `sandbox.writeFiles()`                | `sandbox.files.write()`                    |
| `session.removePath()`                                                  | `sandbox.fs.rm({ force, recursive })` | `files.remove()` / `rm`                    |
| `session.setNetworkPolicy()`                                            | `sandbox.update({ networkPolicy })`   | `sandbox.updateNetwork()`                  |
| `session.resolvePath()`                                                 | anchor to `/workspace`                | anchor to `/workspace`                     |
| `session.id`                                                            | `sessionKey`                          | `sessionKey`                               |
| `readBinaryFile` / `readTextFile` / `writeBinaryFile` / `writeTextFile` | from `buildSandboxSession`            | from our `buildSandboxSession` copy        |

→ **100% same method set.** This is the whole "adapt the API to E2B, keep the methods" goal.

## Layer 2 — private helpers (names chosen freely by each backend; NOT a diff)

Each backend names its own internals. Different names here mean nothing — neither
is part of any contract. Rough correspondence:

| Vercel internal                                                                      | Ours                                                       | Note                             |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------- | -------------------------------- |
| `createVercelSandbox()`                                                              | `e2b()`                                                    | factory                          |
| `createHandle()`                                                                     | `makeHandle()`                                             |                                  |
| `createVercelInternalSandboxSession()`                                               | `createE2BInternalSession()`                               |                                  |
| `ensureVercelSandboxBaseRuntime()`                                                   | `ensureWorkspace()`                                        |                                  |
| `ensureSession()`                                                                    | `reconnect()`                                              |                                  |
| `ensureTemplate()`                                                                   | `ensureSnapshot()` + inline                                |                                  |
| `getNamedVercelSandbox()` / `readTemplate()`                                         | `findSnapshotByName()`                                     |                                  |
| `adaptVercelCommandToSandboxProcess()`                                               | `createSandboxProcess()`                                   |                                  |
| `runBootstrapCommand(WithSudo)` / `readBootstrapFailure`                             | `runForResult()` + inline                                  |                                  |
| `resolveVercelSandboxTags` / `ensureVercelSandboxTags` / `areVercelSandboxTagsEqual` | —                                                          | E2B metadata is create-time only |
| `ensureTemplateWithUnavailableRetry`                                                 | (mapped to `SandboxTemplateNotProvisionedError` at create) |                                  |

## Layer 3 — genuinely net-new code (forced by E2B; none is a public method)

| Ours                                                                                                | Why no Vercel counterpart                                                                                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `toE2BNetworkUpdate()` / `mapDomainRules()`                                                         | Vercel's policy _is_ the native shape; E2B needs translation                                                                                                                                                                                                                                       |
| `sanitizeSnapshotName()` / `snapshotBaseName()`                                                     | Vercel uses `templateKey` as the sandbox name directly; E2B snapshot names need sanitizing + a hash                                                                                                                                                                                                |
| `buildSandboxSession()` + its helpers (`collectStreamToString`, `applyLineRange`, `decodeBytes`, …) | Eve does **not** export this framework helper, so we reimplement it. Behaviorally identical (verified by a drift-sentinel test vs Eve's installed copy), though e.g. `readBinaryFile` returns a plain `Uint8Array` where Eve returns a `Buffer` — both satisfy the declared `Uint8Array` contract. |
| `shellQuote()`                                                                                      | safe-quoting for the `rm` fallback                                                                                                                                                                                                                                                                 |

## Net

- **Contract surface: unchanged.** Same backend + session methods, only the SDK
  body differs. That is exactly the intended "adapter" shape.
- **Net-new is a thin compat layer**, all platform-forced: a `NetworkPolicy`
  translator, snapshot-name hashing, and a copy of the un-exported
  `buildSandboxSession`.

## Fresh-framework hardening (after Codex discussion)

Eve is ~v0.11 preview, so the adapter is built to fail loud, not silent:

- **Snapshot key folds in backend identity** — `sanitizeSnapshotName` hashes the
  Eve `templateKey` _and_ our config (base template, baked envs, network policy).
  Eve's `templateKey` doesn't see our options, so without this, changing
  `e2b({ template })` would reuse a snapshot built on the wrong image.
- **Drift sentinel test** — compares our `buildSandboxSession` against Eve's
  installed (non-exported) helper; an upstream change that alters it fails CI.
- **Tight peers** — `eve >=0.11.1 <0.12.0`, `ai` pinned to Eve's exact peer, so
  an incompatible install is refused rather than mis-behaving at runtime.
- **Reconnect scoped by backend** — `Sandbox.list` query includes `eveBackend`.

The remaining structural risk is the `buildSandboxSession` copy / `InternalSandboxSession`
shape (framework internals we mirror, not import). Right long-term fix: get Eve
to **export** `buildSandboxSession` + `InternalSandboxSession` as a backend-author API.
