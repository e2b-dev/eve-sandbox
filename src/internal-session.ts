import { FileNotFoundError, CommandExitError } from "e2b";
import type { Sandbox, CommandStartOpts } from "e2b";
import type { SandboxSpawnOptions } from "eve/sandbox";
import { createSandboxProcess } from "./e2b-process.js";
import type { E2BSessionPrimitives } from "./build-sandbox-session.js";

/**
 * Eve roots every sandbox at `/workspace`. E2B's default working directory is
 * the user home (`/home/user`), so relative paths are anchored to `/workspace`
 * here and the workspace dir is created during base setup (see `ensureWorkspace`).
 */
export const WORKSPACE_ROOT = "/workspace";

/** Single-quote a path for safe use in a `bash -lc` command. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Drain a byte stream to a UTF-8 string (used for `rm` stderr). */
async function collectStreamToString(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) out += decoder.decode(value, { stream: true });
  }
  return out + decoder.decode();
}

function resolveWorkspacePath(path: string): string {
  return path.startsWith("/") ? path : `${WORKSPACE_ROOT}/${path}`;
}

/**
 * Build the byte-oriented primitives over a live E2B {@link Sandbox}; our
 * {@link buildSandboxSession} turns these into the full public session surface.
 *
 * `id` is Eve's session/template key (NOT the E2B `sandboxId`): Eve uses it as a
 * stable cache key that must survive reconnects, and the E2B sandbox id changes
 * across pause/resume.
 */
export function createE2BInternalSession(sandbox: Sandbox, id: string): E2BSessionPrimitives {
  return {
    id,
    resolvePath: resolveWorkspacePath,

    async spawn(options: SandboxSpawnOptions) {
      const { command, workingDirectory, env, abortSignal } = options;
      abortSignal?.throwIfAborted();
      return createSandboxProcess(abortSignal, ({ onStdout, onStderr }) => {
        const opts: CommandStartOpts & { background: true } = {
          background: true,
          envs: env, // NOTE: E2B's option is `envs`, not `env`.
          timeoutMs: 0, // disable E2B's 60s default; spawned processes are long-lived.
          onStdout,
          onStderr,
          signal: abortSignal,
          cwd: workingDirectory ?? WORKSPACE_ROOT,
        };
        return sandbox.commands.run(command, opts);
      });
    },

    async readFile({ path, abortSignal }) {
      abortSignal?.throwIfAborted();
      try {
        return await sandbox.files.read(path, {
          format: "stream",
          ...(abortSignal ? { signal: abortSignal } : {}),
        });
      } catch (error) {
        if (error instanceof FileNotFoundError) return null;
        throw error;
      }
    },

    async writeFile({ path, content, abortSignal }) {
      abortSignal?.throwIfAborted();
      await sandbox.files.write(path, content, abortSignal ? { signal: abortSignal } : undefined);
    },

    async removePath({ path, force, recursive, abortSignal }) {
      abortSignal?.throwIfAborted();

      // Simple case: an API-level remove. No remote process to leak on abort,
      // and (without `force`) a missing path errors — matching Eve's contract.
      if (!force && !recursive) {
        await sandbox.files.remove(path, abortSignal ? { signal: abortSignal } : undefined);
        return;
      }

      // E2B's `files.remove` has no force/recursive flags, so emulate Eve's
      // semantics with `rm`: `-f` ignores missing paths, `-r` removes non-empty
      // dirs. Run it in the background so an abort actually kills the remote
      // `rm` (a foreground request abort only cancels the client wait).
      const flags = `-${recursive ? "r" : ""}${force ? "f" : ""}`;
      const command = `rm ${flags} -- ${shellQuote(path)}`;
      const process = await createSandboxProcess(abortSignal, ({ onStdout, onStderr }) =>
        sandbox.commands.run(command, {
          background: true,
          timeoutMs: 0,
          onStdout,
          onStderr,
          signal: abortSignal,
        }),
      );
      const stderr = collectStreamToString(process.stderr);
      const { exitCode } = await process.wait();
      if (exitCode !== 0) {
        throw new Error(`Failed to remove "${path}" (exit ${exitCode}): ${await stderr}`);
      }
    },
  };
}

/**
 * Ensure `/workspace` exists in a freshly created (template-less) sandbox.
 * Snapshot-backed sessions inherit it from the prewarm builder.
 */
export async function ensureWorkspace(sandbox: Sandbox): Promise<void> {
  const quoted = shellQuote(WORKSPACE_ROOT);
  // Try without sudo first (a template may already grant write at the root or
  // not ship sudo), then fall back to sudo + chown — mirrors how Eve's Vercel
  // backend runs its base-setup step. E2B's base template needs the sudo path.
  const plain = await runForResult(sandbox, `mkdir -p ${quoted}`);
  if (plain.exitCode === 0) return;

  const elevated = await runForResult(
    sandbox,
    `sudo mkdir -p ${quoted} && sudo chown -R "$(id -u):$(id -g)" ${quoted}`,
  );
  if (elevated.exitCode !== 0) {
    throw new Error(
      `Failed to create ${WORKSPACE_ROOT} (exit ${elevated.exitCode}): ` +
        `${elevated.stderr || plain.stderr}`,
    );
  }
}

/**
 * Run a command and return its result, normalizing E2B's `CommandExitError`
 * (thrown on non-zero exit) into a plain result so callers can branch on the
 * exit code instead of catching.
 */
async function runForResult(
  sandbox: Sandbox,
  command: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const r = await sandbox.commands.run(command, {
      background: false,
      timeoutMs: 0,
    });
    return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  } catch (error) {
    if (error instanceof CommandExitError) {
      return { exitCode: error.exitCode, stdout: error.stdout, stderr: error.stderr };
    }
    throw error;
  }
}
