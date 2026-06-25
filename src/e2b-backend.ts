import { Sandbox, SandboxError, SandboxNotFoundError } from "e2b";
import type { SandboxOpts } from "e2b";
import {
  SandboxTemplateNotProvisionedError,
  type SandboxBackend,
  type SandboxBackendCreateInput,
  type SandboxBackendHandle,
  type SandboxBackendPrewarmInput,
  type SandboxNetworkPolicy,
} from "eve/sandbox";
import { buildSandboxSession } from "./build-sandbox-session";
import { createE2BInternalSession, ensureWorkspace } from "./internal-session";
import { toE2BNetworkUpdate } from "./network-policy";
import {
  ensureSnapshot,
  findSnapshotByName,
  sanitizeSnapshotName,
  type ConnectionOptions,
} from "./snapshot";

const BACKEND_NAME = "e2b";

/** 30 minutes — agent turns run long; E2B's 5-minute default expires mid-session. */
const DEFAULT_SANDBOX_TIMEOUT_MS = 30 * 60 * 1_000;

/** Bump when the snapshot's framework-managed setup changes, to invalidate caches. */
const SNAPSHOT_SCHEMA_VERSION = 1;

const METADATA_BACKEND_KEY = "eveBackend";
const METADATA_SESSION_KEY = "eveSessionKey";

/** Options applied per-session/bootstrap via the `use()` call in Eve hooks. */
export interface E2BSandboxUseOptions {
  /** Apply a firewall network policy when opening the session. */
  networkPolicy?: SandboxNetworkPolicy;
}

/** Options for {@link e2b}. E2B `SandboxOpts` pass through via `createOptions`. */
export interface E2BSandboxBackendOptions {
  /** E2B template id/alias the base sandbox is created from. */
  template?: string;
  /** Sandbox auto-pause timeout in ms. Defaults to 30 minutes. */
  timeoutMs?: number;
  /** Environment variables baked into every sandbox. */
  envs?: Record<string, string>;
  /** Extra E2B metadata stamped on every sandbox (create-time only). */
  metadata?: Record<string, string>;
  /** Diagnostic tags merged into sandbox metadata (E2B has no separate tags). */
  tags?: Record<string, string>;
  /** E2B API key. Falls back to `E2B_API_KEY`. */
  apiKey?: string;
  /** E2B API domain (for self-hosted/region endpoints). */
  domain?: string;
  /** Initial firewall policy applied to each live session after create. */
  networkPolicy?: SandboxNetworkPolicy;
  /**
   * Whether the sandbox pauses (resumable) instead of being killed on timeout.
   * Defaults to `true` so Eve can reconnect to a session after a cold start —
   * a killed sandbox would lose state and Eve would NOT rerun `onSession()`.
   */
  autoPause?: boolean;
  /** Raw E2B `SandboxOpts` merged into every create call (escape hatch). */
  createOptions?: SandboxOpts;
}

/**
 * Constructs the E2B sandbox backend: ephemeral cloud sandboxes via
 * [e2b](https://www.npmjs.com/package/e2b), with snapshot-backed templates and a
 * firewall capable of domain-level network policies and credential brokering.
 *
 * Requires `E2B_API_KEY` (or pass `apiKey`). Configuring this backend pins it
 * unconditionally — when you want fallback behavior, use `defaultBackend()`.
 *
 * ```ts
 * // agent/sandbox.ts
 * import { defineSandbox } from 'eve/sandbox';
 * import { e2b } from '@e2b/eve-sandbox';
 * export default defineSandbox({ backend: e2b({ template: 'base' }) });
 * ```
 *
 * Two-phase lifecycle:
 * - `prewarm()` captures a reusable E2B snapshot (bootstrap + seed files), keyed
 *   by Eve's `templateKey` plus this backend's config. Reused across deploys.
 * - `create()` reconnects to an existing sandbox (by persisted `sandboxId`, or
 *   by `sessionKey` metadata), else forks a fresh one from the snapshot (or the
 *   base template when there is no template).
 */
export function e2b(
  options: E2BSandboxBackendOptions = {},
): SandboxBackend<E2BSandboxUseOptions, E2BSandboxUseOptions> {
  const connection: ConnectionOptions = {
    apiKey: options.apiKey,
    domain: options.domain,
  };
  // Reconnects must carry the same timeout, else E2B resumes a paused sandbox
  // with its 5-minute default and it expires mid-session.
  const connectOptions = {
    ...connection,
    timeoutMs: options.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS,
  };

  function baseCreateOptions(
    sessionKey: string,
    runtimeTags?: Readonly<Record<string, string>>,
  ): SandboxOpts {
    return {
      ...options.createOptions,
      apiKey: options.apiKey,
      domain: options.domain,
      timeoutMs: options.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS,
      // Pause (resumable) on timeout instead of killing, so Eve can reconnect
      // after a cold start. A killed sandbox loses state and Eve would NOT
      // rerun onSession(). Caller can opt out with `autoPause: false`.
      lifecycle:
        options.createOptions?.lifecycle ??
        (options.autoPause === false
          ? { onTimeout: "kill" }
          : { onTimeout: "pause", autoResume: true }),
      envs: { ...options.createOptions?.envs, ...options.envs },
      metadata: {
        ...options.createOptions?.metadata,
        ...options.metadata,
        ...options.tags,
        ...runtimeTags, // Eve-supplied diagnostic tags (agent/channel/session)
        [METADATA_BACKEND_KEY]: BACKEND_NAME,
        [METADATA_SESSION_KEY]: sessionKey,
      },
    };
  }

  // Identity of the snapshot's *contents/config* — folded (hashed) into the
  // snapshot name so changing the base image, baked envs, or the policy that
  // bootstrap runs under forces a fresh snapshot. Eve's `templateKey` covers
  // authored source + seeds but NOT our backend options, so this closes the
  // "reuse a snapshot built on the wrong base image" gap. Excludes
  // session/connection/lifecycle fields (apiKey, domain, timeout, metadata,
  // tags, sessionKey) which don't affect snapshot contents.
  const snapshotIdentity = JSON.stringify({
    schema: SNAPSHOT_SCHEMA_VERSION,
    template: options.template ?? options.createOptions?.template ?? null,
    envs: { ...options.createOptions?.envs, ...options.envs },
    network: options.createOptions?.network ?? null,
    allowInternetAccess: options.createOptions?.allowInternetAccess ?? null,
    networkPolicy: options.networkPolicy ?? null,
  });

  async function applyInitialNetworkPolicy(
    sandbox: Sandbox,
    policy: SandboxNetworkPolicy | undefined,
  ): Promise<void> {
    if (!policy || policy === "allow-all") return;
    await sandbox.updateNetwork(toE2BNetworkUpdate(policy));
  }

  /** Create a sandbox from the configured base template (or E2B's default). */
  function createConfiguredSandbox(createOptions: SandboxOpts): Promise<Sandbox> {
    return options.template
      ? Sandbox.create(options.template, createOptions)
      : Sandbox.create(createOptions);
  }

  function makeHandle(
    sandbox: Sandbox,
    sessionKey: string,
  ): SandboxBackendHandle<E2BSandboxUseOptions> {
    const internal = createE2BInternalSession(sandbox, sessionKey);
    const setNetworkPolicy = (policy: SandboxNetworkPolicy) =>
      sandbox.updateNetwork(toE2BNetworkUpdate(policy));
    const session = buildSandboxSession(internal, setNetworkPolicy);
    return {
      session,
      useSessionFn: async (useOptions?: E2BSandboxUseOptions) => {
        if (useOptions?.networkPolicy) {
          await setNetworkPolicy(useOptions.networkPolicy);
        }
        return session;
      },
      async captureState() {
        return {
          backendName: BACKEND_NAME,
          metadata: { sandboxId: sandbox.sandboxId },
          sessionKey,
        };
      },
      // No-op: rely on `autoPause` + Eve's reconnect, matching the upstream
      // reference backend (whose dispose() is also a no-op). Killing here would
      // drop background work and force Eve to re-create without rerunning onSession().
      async dispose() {},
    };
  }

  /** Reattach to a sandbox persisted by a prior {@link captureState}. */
  async function reconnect(input: SandboxBackendCreateInput): Promise<Sandbox | null> {
    const persistedId = input.existingMetadata?.["sandboxId"];
    if (typeof persistedId === "string") {
      try {
        return await Sandbox.connect(persistedId, connectOptions);
      } catch (error) {
        // Only a genuinely-gone sandbox should fall through to a fresh create.
        // Auth/transient/provider errors must surface, not silently recreate
        // (which would lose state and skip Eve's onSession()).
        if (!(error instanceof SandboxNotFoundError)) throw error;
      }
    }
    // Fallback: find a still-live sandbox tagged with this session key.
    const [info] = await Sandbox.list({
      ...connection,
      query: {
        // Scope by backend too, so a sessionKey can only ever match a sandbox
        // this backend created (defense-in-depth alongside unique sessionKeys).
        metadata: {
          [METADATA_BACKEND_KEY]: BACKEND_NAME,
          [METADATA_SESSION_KEY]: input.sessionKey,
        },
        state: ["running", "paused"],
      },
      limit: 1,
    }).nextItems(connection);
    if (info) {
      try {
        return await Sandbox.connect(info.sandboxId, connectOptions);
      } catch (error) {
        if (!(error instanceof SandboxNotFoundError)) throw error;
      }
    }
    return null;
  }

  return {
    name: BACKEND_NAME,

    async create(
      input: SandboxBackendCreateInput,
    ): Promise<SandboxBackendHandle<E2BSandboxUseOptions>> {
      // Try existing-session reconnect first, regardless of templateKey.
      const existing = await reconnect(input);
      if (existing) return makeHandle(existing, input.sessionKey);

      const createOptions = baseCreateOptions(input.sessionKey, input.tags);

      // templateKey === null → no bootstrap/seeds: create from the base template.
      if (input.templateKey === null) {
        const sandbox = await createConfiguredSandbox(createOptions);
        try {
          await ensureWorkspace(sandbox);
          await applyInitialNetworkPolicy(sandbox, options.networkPolicy);
          return makeHandle(sandbox, input.sessionKey);
        } catch (error) {
          await sandbox.kill().catch(() => {});
          throw error;
        }
      }

      // Fork from the prewarmed snapshot (includes /workspace + bootstrap state).
      const name = sanitizeSnapshotName(input.templateKey, snapshotIdentity);
      const snapshot = await findSnapshotByName(name, connection);
      if (!snapshot) {
        throw new SandboxTemplateNotProvisionedError({
          backendName: BACKEND_NAME,
          templateKey: input.templateKey,
        });
      }
      let sandbox: Sandbox;
      try {
        sandbox = await Sandbox.create(snapshot.snapshotId, createOptions);
      } catch (error) {
        // The named snapshot existed at lookup but is gone/unusable now (deleted
        // between deploys, GC'd, etc.). E2B reports this as a 404 `SandboxError`
        // ("template '<id>' not found"), not a typed not-found error — so match
        // on that and surface a provisioning error, letting Eve re-run prewarm
        // instead of bubbling a raw provider error.
        const isMissing =
          error instanceof SandboxNotFoundError ||
          (error instanceof SandboxError && /not found|\b404\b/i.test(error.message));
        if (isMissing) {
          throw new SandboxTemplateNotProvisionedError({
            backendName: BACKEND_NAME,
            templateKey: input.templateKey,
          });
        }
        throw error;
      }
      try {
        await applyInitialNetworkPolicy(sandbox, options.networkPolicy);
        return makeHandle(sandbox, input.sessionKey);
      } catch (error) {
        await sandbox.kill().catch(() => {});
        throw error;
      }
    },

    async prewarm(input: SandboxBackendPrewarmInput<E2BSandboxUseOptions>) {
      const name = sanitizeSnapshotName(input.templateKey, snapshotIdentity);

      const build = async (): Promise<string> => {
        input.log?.(`creating E2B template sandbox for "${input.templateKey}"`);
        const createOptions = baseCreateOptions(`template:${input.templateKey}`);
        const sandbox = await createConfiguredSandbox(createOptions);
        try {
          await ensureWorkspace(sandbox);
          // Match the upstream reference backend: framework base setup runs
          // unrestricted, then the configured policy applies, then authored
          // bootstrap runs under it. (No-op for the default "allow-all".)
          await applyInitialNetworkPolicy(sandbox, options.networkPolicy);
          const internal = createE2BInternalSession(sandbox, input.templateKey);
          const setNetworkPolicy = (policy: SandboxNetworkPolicy) =>
            sandbox.updateNetwork(toE2BNetworkUpdate(policy));
          const session = buildSandboxSession(internal, setNetworkPolicy);

          if (input.bootstrap) {
            input.log?.("running sandbox bootstrap");
            await input.bootstrap({
              use: async (useOptions?: E2BSandboxUseOptions) => {
                if (useOptions?.networkPolicy) {
                  await setNetworkPolicy(useOptions.networkPolicy);
                }
                return session;
              },
            });
          }

          for (const file of input.seedFiles) {
            if (typeof file.content === "string") {
              await session.writeTextFile({
                path: file.path,
                content: file.content,
              });
            } else {
              await session.writeBinaryFile({
                path: file.path,
                content: new Uint8Array(file.content),
              });
            }
          }

          input.log?.(`capturing snapshot "${name}"`);
          const snapshot = await sandbox.createSnapshot({
            name,
            ...connection,
          });
          return snapshot.snapshotId;
        } finally {
          await sandbox.kill().catch(() => {});
        }
      };

      const { reused } = await ensureSnapshot(name, connection, build);
      return { reused };
    },
  };
}
