// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { existsSync } from "node:fs";
import { resolve } from "node:path";

export interface EnvFileResult {
  /** Resolved path of the loaded file, when one was loaded. */
  loadedPath?: string;
  /** Error message when the file could not be loaded. */
  error?: string;
  /** True when the file was requested with --env-file (a failure is then fatal). */
  explicit: boolean;
}

/** Returns the value of --env-file from raw arguments (`--env-file x` or `--env-file=x`), if present. */
export function findEnvFileArg(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--env-file") {
      return args[i + 1];
    }
    if (arg.startsWith("--env-file=")) {
      return arg.slice("--env-file=".length);
    }
  }
  return undefined;
}

/**
 * Loads --env-file, otherwise ./.env if present. Variables already set in the environment are not overridden.
 * Must run before the logger module is imported so that LOG_LEVEL from the file takes effect.
 */
export function loadEnvFile(args: string[]): EnvFileResult {
  const explicitPath = findEnvFileArg(args);
  const explicit = explicitPath !== undefined;
  const path = explicitPath ?? ".env";
  if (!explicit && !existsSync(path)) {
    return { explicit };
  }
  try {
    process.loadEnvFile(path);
    return { loadedPath: resolve(path), explicit };
  } catch (error) {
    return { error: `Failed to load env file '${path}': ${(error as Error).message}`, explicit };
  }
}

export const envFileResult: EnvFileResult = loadEnvFile(process.argv.slice(2));
