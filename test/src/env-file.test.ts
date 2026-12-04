// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { findEnvFileArg, loadEnvFile } from "../../src/env-file";

describe("env-file", () => {
  let dir: string;
  const originalCwd = process.cwd();
  let loadSpy: jest.SpyInstance;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ado-mcp-env-"));
    // Jest sandboxes process.env, so assert on the call instead of on the loaded variables
    loadSpy = jest.spyOn(process, "loadEnvFile").mockImplementation(() => undefined);
  });

  afterEach(() => {
    loadSpy.mockRestore();
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  describe("findEnvFileArg", () => {
    it("reads both '--env-file x' and '--env-file=x'", () => {
      expect(findEnvFileArg(["org", "--env-file", "a.env"])).toBe("a.env");
      expect(findEnvFileArg(["org", "--env-file=b.env"])).toBe("b.env");
      expect(findEnvFileArg(["org"])).toBeUndefined();
    });

    it("accepts the camelCase spelling --envFile", () => {
      expect(findEnvFileArg(["org", "--envFile", "c.env"])).toBe("c.env");
      expect(findEnvFileArg(["org", "--envFile=d.env"])).toBe("d.env");
    });

    it("ignores tokens after '--'", () => {
      expect(findEnvFileArg(["org", "--", "--env-file", "missing.env"])).toBeUndefined();
    });
  });

  describe("loadEnvFile", () => {
    it("loads ./.env when it exists", () => {
      writeFileSync(join(dir, ".env"), "A=1\n");
      process.chdir(dir);

      const result = loadEnvFile(["org"]);

      expect(loadSpy).toHaveBeenCalledWith(".env");
      expect(result).toEqual({ loadedPath: resolve(".env"), explicit: false });
    });

    it("does nothing when there is no .env and no --env-file", () => {
      process.chdir(dir);

      expect(loadEnvFile(["org"])).toEqual({ explicit: false });
      expect(loadSpy).not.toHaveBeenCalled();
    });

    it("loads the file given by --env-file", () => {
      const file = join(dir, "custom.env");

      const result = loadEnvFile(["org", "--env-file", file]);

      expect(loadSpy).toHaveBeenCalledWith(file);
      expect(result).toEqual({ loadedPath: file, explicit: true });
    });

    it("reports an error for a failing explicit --env-file", () => {
      loadSpy.mockImplementation(() => {
        throw new Error("ENOENT");
      });

      const result = loadEnvFile(["org", "--env-file", "missing.env"]);

      expect(result.explicit).toBe(true);
      expect(result.error).toContain("Failed to load env file 'missing.env': ENOENT");
    });
  });
});
