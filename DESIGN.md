# E2B Sandbox Backend for Eve — Design

Goal: ship an `e2b()` sandbox backend for Vercel's **Eve** agent framework, the
E2B counterpart to Eve's built-in `vercel()` / `docker()` / `microsandbox()` /
`justbash()` backends. Reuse as much as possible from our existing
`@e2b/ai-sdk-sandbox` package (AI SDK v7 harness provider).

## 1. The contract we must implement (`eve/sandbox`, eve@0.11.1)

A backend is a `SandboxBackend` — a **two-phase lifecycle** object:

```ts
interface SandboxBackend<BO = {}, SO = {}> {
  readonly name: string; // "e2b" — stable; participates in cache key + reconnect state
  prewarm(input: SandboxBackendPrewarmInput<BO>): Promise<SandboxBackendPrewarmResult>; // build-time
  create(input: SandboxBackendCreateInput): Promise<SandboxBackendHandle<SO>>; // runtime
}

interface SandboxBackendPrewarmInput<BO> {
  templateKey: string; // name the captured template under
  bootstrap?: (ctx: { use: (o?: BO) => Promise<SandboxSession> }) => void | Promise<void>;
  seedFiles: ReadonlyArray<{ path: string; content: string | Buffer }>;
  log?: (msg: string) => void;
  runtimeContext: { appRoot: string };
}
interface SandboxBackendPrewarmResult {
  reused: boolean;
} // true = reused prior template, false = fresh capture

interface SandboxBackendCreateInput {
  templateKey: string | null; // null = no bootstrap/seeds → fresh from base runtime
  sessionKey: string;
  existingMetadata?: Record<string, unknown>; // what a prior captureState() persisted → reconnect
  tags?: Readonly<Record<string, string>>; // forward to provider tagging if supported
  runtimeContext: { appRoot: string };
}

interface SandboxBackendHandle<SO> {
  session: SandboxSession;
  useSessionFn: (o?: SO) => Promise<SandboxSession>; // onSession use(); applies per-session opts
  captureState(): Promise<{
    backendName: string;
    metadata: Record<string, unknown>;
    sessionKey: string;
  }>;
  dispose(): Promise<void>;
}
```

**Key simplification — we do NOT implement the full session surface.** Eve ships
`buildSandboxSession(internal, networkPolicySetter)` which synthesizes `run`,
`readBinaryFile`, `readTextFile` (line ranges/encoding), `writeBinaryFile`,
`writeTextFile`, and `setNetworkPolicy`. A backend only provides an
`InternalSandboxSession`:

```ts
interface InternalSandboxSession {
  readonly id: string;
  resolvePath(path: string): string; // anchor relative → /workspace
  spawn(opts): Promise<SandboxProcess>; // { stdout, stderr, wait(), kill() }
  readFile({ path, abortSignal }): Promise<ReadableStream<Uint8Array> | null>;
  writeFile({ path, content: ReadableStream, abortSignal }): Promise<void>;
  removePath({ path, force, recursive, abortSignal }): Promise<void>;
}
```

`buildSandboxSession` is NOT exported on the public surface, so we replicate its
~60 lines (it's trivial: `run` = spawn + collect streams + wait; text/binary =
encode/decode + stream<->buffer; all paths via `resolvePath`).

`WORKSPACE_ROOT` is `/workspace` for every Eve backend. E2B's default home is
`/home/user`, so `resolvePath` anchors relative paths to `/workspace` and we
must ensure `/workspace` exists (mkdir during prewarm/base setup).

## 2. E2B SDK mapping (e2b@2.30.1) — confirmed present

| Eve internal primitive     | E2B SDK call                                                                             |
| -------------------------- | ---------------------------------------------------------------------------------------- |
| `spawn`                    | `sandbox.commands.run(cmd, { background: true, onStdout, onStderr, timeoutMs: 0, cwd })` |
| `readFile` (stream)        | `sandbox.files.read(path, { format: 'stream' })` (→ `null` on `FileNotFoundError`)       |
| `writeFile`                | `sandbox.files.write(path, content)`                                                     |
| `removePath`               | `sandbox.files.remove(path, { signal })` (force/recursive: emulate)                      |
| `setNetworkPolicy`         | `sandbox.updateNetwork(...)`                                                             |
| `getPortUrl` (n/a for Eve) | `sandbox.getHost(port)`                                                                  |
| create fresh               | `Sandbox.create({ template, timeoutMs, metadata, ... })`                                 |
| capture template           | `sandbox.createSnapshot({ name: templateKey })`                                          |
| find template              | `Sandbox.listSnapshots()` (match by name)                                                |
| create from template       | `Sandbox.create(snapshotRef, ...)`                                                       |
| reconnect (resume)         | `Sandbox.connect(sandboxId)` (auto-resumes paused)                                       |
| dispose                    | `sandbox.pause()` (resumable) or `sandbox.kill()`                                        |

## 3. Lifecycle mapping

- **prewarm(templateKey, bootstrap, seedFiles)**: if a snapshot named
  `templateKey` already exists → `{ reused: true }`. Else create fresh sandbox,
  `mkdir -p /workspace`, build internal session, run `bootstrap({ use })` (where
  `use(o)` applies BO opts and returns the session), write `seedFiles`,
  `createSnapshot({ name: templateKey })`, kill the builder, `{ reused: false }`.
  In-process dedup of concurrent builds keyed by templateKey (we already do this
  in `@e2b/ai-sdk-sandbox` via a global Map).
- **create({templateKey, sessionKey, existingMetadata, tags})**:
  1. `existingMetadata.sandboxId` present → `Sandbox.connect(sandboxId)` (reattach).
  2. else `templateKey !== null` → `Sandbox.create(snapshotName(templateKey))`.
  3. else → `Sandbox.create({ base })`.
     Tag `sessionKey` + Eve `tags` into sandbox metadata. Return handle.
- **captureState()**: `{ backendName: 'e2b', metadata: { sandboxId }, sessionKey }`.
  Pair with `dispose()` = `pause()` so the next `create` with this metadata
  resumes the same VM. (Open question — see §5.)
- **dispose()**: pause (default) or kill, depending on persistence choice.

## 4. Reuse from `@e2b/ai-sdk-sandbox`

Same E2B SDK calls, same hard-won logic — but a DIFFERENT outer shape (AI SDK
`HarnessV1SandboxProvider` vs Eve `SandboxBackend`) and Eve wants only the
_internal_ primitives, not the full `Experimental_SandboxSession`. So we port,
not import:

Directly portable (copy/adapt):

- Background-process → stream adapter (`createSandboxProcess`): onStdout/onStderr
  → `ReadableStream`, `wait()` swallowing `CommandExitError`, abort→kill.
- `files.read` stream + `FileNotFoundError` → null.
- Snapshot build + in-process dedup + `listSnapshots` lookup (`getOrCreateSnapshot`).
- Reconnect-by-metadata, `updateNetwork` policy mapping, `timeoutMs: 0` (disable
  E2B's 60s default), 30-min default sandbox timeout.

Not reused: the `run`/`readTextFile`/`writeTextFile`/etc. method bodies — Eve's
`buildSandboxSession` supplies those, so we only expose the internal primitives.

Decision: **port** the shared E2B logic into this repo (small, and the two
target different host contracts). Optionally later extract a tiny
`@e2b/sandbox-core` both depend on. Not worth coupling now.

## 5. Decisions (resolved with Codex alignment review)

1. **dispose() = NO-OP** (match Vercel's cadence; lets background work continue).
   Do NOT pause/kill on dispose. Instead set the E2B sandbox lifecycle default to
   `onTimeout: "pause"` + `autoResume: true` with `timeoutMs` ~30 min. `kill()`
   only on explicit cleanup.
2. **Reconnect by sandboxId + metadata fallback.** `captureState()` returns
   `{ backendName: 'e2b', metadata: { sandboxId }, sessionKey }`; `create`
   reconnects via `Sandbox.connect(sandboxId)`. Also stamp create-time metadata
   `{ 'eve.backend': 'e2b', 'eve.sessionKey': sessionKey }` and use
   `Sandbox.list({ query: { metadata } })` as a fallback when `sandboxId` is
   missing/stale. (E2B has no create-time _name_ like Vercel, so this is the
   equivalent of Vercel's `getNamedVercelSandbox`.) Try existing-metadata reconnect
   FIRST, regardless of `templateKey`.
3. **⚠ Lost-session risk.** Eve persists an `initialized` flag and will NOT rerun
   `onSession()` if we silently create a fresh sandbox after one is lost. So E2B's
   default `onTimeout: "kill"` is dangerous → use pause/auto-resume. If a session
   is truly unrecoverable, prefer throwing over silently re-creating.
4. **templateKey === null** → skip snapshots, create from configured base E2B
   template; still run base setup (`mkdir -p /workspace`, verify `bash`).
5. **Use `snapshot.snapshotId`, not the raw `templateKey`,** for create-from-template.
   `createSnapshot` returns the id to fork from. `listSnapshots()` is paginated and
   names live in `names[]` → robust paginated name matching for cache lookup.
6. **Session `id` = Eve's `sessionKey`/`templateKey`, NOT E2B's `sandboxId`.**
   (Eve uses `id` as a stable cache key across reconnects; sandboxId changes.)
7. **Network policy.** E2B supports domain allow-lists + header transforms via
   `network.rules`, so basic Eve `allow`/`transform` map. `match`/`forwardURL`
   have NO E2B equivalent → throw or document hard (don't silently drop). Document
   allow/deny + subnet precedence differences.
8. **Workspace root `/workspace`** (confirmed `WORKSPACE_ROOT = "/workspace"`):
   create it in prewarm builders and template-less fresh sessions; default command
   `cwd` there. E2B home is `/home/user`, so this is explicit setup.
9. **E2B API gotchas (Codex-confirmed against source):**
   - Command env option is **`envs`**, not `env`.
   - `commands.run` already wraps in `/bin/bash -l -c`; pass the command string as-is.
   - `commands.run(...).wait()` throws `CommandExitError` on nonzero exit → adapter
     MUST catch and return `{ exitCode, stdout, stderr }` (Eve's `run` never throws on exit).
   - `files.remove(path, opts)` has **no** `force`/`recursive` → emulate (shell `rm -rf`
     with quoting + abort handling, honoring Eve's `force`/`recursive`).
   - E2B metadata is **create-time only** — cannot update tags on a live sandbox like Vercel.
10. **createOptions / factory.** Expose `e2b({ template, timeoutMs, envs, metadata,
apiKey, domain, networkPolicy, tags, createOptions })`, factory-form friendly
    (`backend: () => e2b({...})`).

## 6. Proposed file layout

```
src/
  index.ts                  // export { e2b }, types
  e2b-backend.ts            // SandboxBackend: name/create/prewarm + handle (captureState/dispose)
  e2b-internal-session.ts   // InternalSandboxSession over E2B (spawn/readFile/writeFile/removePath/resolvePath)
  build-sandbox-session.ts  // local replica of Eve's buildSandboxSession
  e2b-process.ts            // background command → SandboxProcess stream adapter (ported)
  snapshot.ts               // template snapshot build + dedup + lookup (ported)
  network-policy.ts         // Eve SandboxNetworkPolicy → E2B updateNetwork
examples/agent/sandbox.ts   // defineSandbox({ backend: e2b({ template: 'base' }) })
```
