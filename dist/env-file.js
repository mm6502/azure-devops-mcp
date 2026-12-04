// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
/** Returns the value of --env-file from raw arguments (`--env-file x` or `--env-file=x`), if present. */
export function findEnvFileArg(args) {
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
export function loadEnvFile(args) {
    const explicitPath = findEnvFileArg(args);
    const explicit = explicitPath !== undefined;
    const path = explicitPath ?? ".env";
    if (!explicit && !existsSync(path)) {
        return { explicit };
    }
    try {
        process.loadEnvFile(path);
        return { loadedPath: resolve(path), explicit };
    }
    catch (error) {
        return { error: `Failed to load env file '${path}': ${error.message}`, explicit };
    }
}
export const envFileResult = loadEnvFile(process.argv.slice(2));
