/**
 * Exit-code and mode-flag helpers for the CLI.
 *
 * They live in their own module because `src/cli.ts` runs `main()` at import
 * time and therefore cannot be imported from a test. Keeping the decision
 * logic here makes it directly assertable:
 *
 *   - a failed trade must exit non-zero (watchdogs and schedulers read the
 *     exit code, "FAILED" on stdout with exit 0 is a trap);
 *   - an *intentional* refusal (duplicate, policy, dry run) is not a failure
 *     of the run and keeps exit code 0;
 *   - `--live` and `--dry-run` are mutually exclusive, so asking for both is a
 *     usage error instead of a silent pick.
 */
import type { ExecutionResult } from '../types.js';

export type Mode = 'live' | 'dry-run';

/** The part of an execution result the exit code depends on. */
export type ResultLike = Pick<ExecutionResult, 'ok' | 'skipped'>;

/**
 * Flags that never take a value. Without this list `--live 0.01` would parse
 * "0.01" as the value of `--live` and silently drop the trade amount.
 */
export interface ModeResolution {
  /** The mode the user asked for explicitly, if any. */
  mode?: Mode;
  /** A usage error. When set, the CLI must print it and exit with code 1. */
  error?: string;
}

/**
 * Decide which mode the user asked for on the command line.
 *
 * `--live` and `--dry-run` together are an error: silently preferring one of
 * them hides a mistake in a cron line and can turn a dry run into a real
 * trade (or the other way round).
 */
export function resolveModeFlags(flags: Record<string, string | boolean>): ModeResolution {
  const live = isPresent(flags['live']);
  const dryRun = isPresent(flags['dry-run']);
  if (live && dryRun) {
    return {
      error: 'usage: --live and --dry-run are mutually exclusive; pass at most one of them',
    };
  }
  if (live) return { mode: 'live' };
  if (dryRun) return { mode: 'dry-run' };
  return {};
}

function isPresent(value: string | boolean | undefined): boolean {
  return value !== undefined && value !== false;
}

/**
 * Exit code for a single execution result.
 *
 * 0 - the trade worked, or it was intentionally not executed (duplicate,
 *     policy block, dry run).
 * 1 - the trade was attempted and failed.
 */
export function exitCodeForResult(result: ResultLike): number {
  if (result.skipped) return 0;
  return result.ok ? 0 : 1;
}

/** Exit code for a batch of results: non-zero as soon as one of them failed. */
export function exitCodeForResults(results: readonly ResultLike[]): number {
  return results.some((r) => exitCodeForResult(r) !== 0) ? 1 : 0;
}
