# E2B backend vs. Eve's built-in `vercel()` backend

Source compared: `vercel/eve@main`
`packages/eve/src/execution/sandbox/bindings/vercel.ts` (+ `vercel-base-runtime.ts`,
`vercel-sandbox.ts`, `session.ts`) against our `src/*.ts`.

## Same shape (both implement the public `SandboxBackend` contract)

| Aspect                    | Vercel                                                                 | E2B (ours)                                         |
| ------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------- |
| Factory                   | `vercel(opts)` → `{ name, create, prewarm }`                           | `e2b(opts)` → `{ name, create, prewarm }`          |
| `name`                    | `"vercel"`                                                             | `"e2b"`                                            |
| Public session            | `buildSandboxSession(internal, setter)`                                | same (we replicate the non-exported helper)        |
| Internal primitives       | `id`, `resolvePath`, `spawn`, `readFile`, `writeFile`, `removePath`    | identical set                                      |
| `prewarm`                 | build template sandbox → base setup → bootstrap → seed files → capture | same flow → E2B `createSnapshot`                   |
| `dispose()`               | **no-op**                                                              | **no-op** (matches)                                |
| In-process template cache | `prewarmedTemplates: Map<templateKey, record>`                         | `buildCache` dedup + named snapshot lookup         |
| Path root                 | `/workspace` (`WORKSPACE_ROOT`)                                        | `/workspace`                                       |
| `spawn`                   | `runCommand({ cmd: "bash", args: ["-lc", cmd], detached, cwd: ws })`   | `commands.run(cmd, { background: true, cwd: ws })` |

So the two are structurally the same backend; the differences below are all
**driven by platform capability**, not by design drift.

## Justified divergences (platform-driven)

| #   | Concern                     | Vercel                                                                                                                                  | E2B (ours)                                                                                                                                                                                                    | Why different                                                                                     |
| --- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 1   | **Reconnect**               | Sandboxes have a create-time **name** (= sessionKey/metadata). `ensureSession` does get-by-name, else create persistent with that name. | E2B sandbox ids are **server-assigned** (no create-time name). We persist `{ sandboxId }` in `captureState()` and `Sandbox.connect(sandboxId)`, with a `Sandbox.list({ metadata: { sessionKey } })` fallback. | E2B has no deterministic name; metadata is the equivalent handle.                                 |
| 2   | **`removePath`**            | `sandbox.fs.rm({ force, recursive, signal })` — native flags.                                                                           | `files.remove` has no flags → we emulate with a background `rm -rf` (abort-killable).                                                                                                                         | E2B SDK lacks force/recursive on remove.                                                          |
| 3   | **Tags / live update**      | `sandbox.update({ tags })` — can update tags/network on a **live** sandbox, incl. on reconnect.                                         | E2B metadata is **create-time only**; we stamp tags at create and cannot refresh them on reconnect.                                                                                                           | E2B has no live-metadata update.                                                                  |
| 4   | **`use()` options**         | `SandboxUpdateParams` applied via `sandbox.update(opts)` (network, etc.).                                                               | We accept `{ networkPolicy }` and apply via `updateNetwork`.                                                                                                                                                  | E2B's live updates are limited (network via `updateNetwork`; timeout via `setTimeout`).           |
| 4b  | **Network policy coverage** | Full Vercel `NetworkPolicy`: domain allow-lists, header `transform`s, per-rule `match`, `forwardURL` proxying.                          | Allow-lists + header `transform`s map; **`match`, `forwardURL`, catch-all transforms, and `*`+`subnets.deny` are rejected** (throw, not silently dropped).                                                    | E2B's firewall has no `match`/`forwardURL`/global-transform equivalent and uses allow-precedence. |
| 5   | **Base setup**              | Runs a base-setup script, trying `bash -lc` then **falling back to `sudo`**.                                                            | `ensureWorkspace` now **tries non-sudo `mkdir`, then sudo + chown** (matches Vercel).                                                                                                                         | Same goal (ensure `/workspace`), same try-then-sudo shape.                                        |
| 6   | **Network policy timing**   | base setup → **apply policy → bootstrap** (so framework setup is unrestricted, authored bootstrap runs under the configured policy).    | Now matches: `ensureWorkspace` → `applyInitialNetworkPolicy` → bootstrap, in **both** prewarm and create.                                                                                                     | Matched after Codex feedback (was a gap).                                                         |
| 7   | **`captureState` metadata** | `{ sandboxName }`                                                                                                                       | `{ sandboxId }`                                                                                                                                                                                               | Mirrors the reconnect key in #1.                                                                  |
| 8   | **Snapshot lookup**         | named template sandbox via SDK; `currentSnapshotId`.                                                                                    | `Sandbox.listSnapshots()` matched by name → `snapshotId`.                                                                                                                                                     | E2B's snapshot model.                                                                             |

## Applied after Codex review

1. ✅ **Collision-resistant snapshot names** — `sanitizeSnapshotName` now appends a
   sha256 hash of the _full_ `templateKey`, so truncated slugs can't collide and
   reuse the wrong snapshot.
2. ✅ **Prewarm network-policy ordering** — the configured policy is applied after
   base setup and before authored bootstrap, in both prewarm and create (matches Vercel).
3. ✅ **Stale-snapshot handling** — a missing snapshot at create maps to
   `SandboxTemplateNotProvisionedError` so Eve re-runs prewarm instead of bubbling a raw error.
4. ✅ **`ensureWorkspace` try-then-sudo** — non-sudo `mkdir` first, sudo fallback.
5. ✅ **Documented** the network-policy subset (#4b) and the create-time-only
   tag/metadata limitation (#3).

### Still open / optional

- Support live timeout updates in `use()` via `sandbox.setTimeout()` (low value).
- The `sessionKey`-metadata reconnect fallback assumes Eve issues unique session
  keys (it does); noted as slightly weaker than Vercel's named-sandbox identity.

No correctness drift remains relative to the reference; remaining divergences are
forced by E2B's API surface and are documented above.
