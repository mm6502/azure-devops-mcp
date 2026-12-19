// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// Mock logger to avoid @azure/logger transitive dependency resolution issues in Jest
jest.mock("../../src/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

import http from "http";
import type { AddressInfo } from "net";
import { gzipSync } from "zlib";
import * as winSso from "win-sso";
import { SspiRequestHandler, createSspiFetch, createSspiHandler } from "../../src/sspi-handler";

// Mock win-sso module
jest.mock("win-sso", () => ({
  WinSso: jest.fn().mockImplementation(() => ({
    createAuthRequestHeader: jest.fn().mockReturnValue("Negotiate TlRMTVNTUAABAAAA"),
    createAuthResponseHeader: jest.fn().mockReturnValue("Negotiate TlRMTVNTUAADAAAA"),
    freeAuthContext: jest.fn(),
  })),
  osSupported: jest.fn().mockReturnValue(true),
}));

describe("SspiRequestHandler", () => {
  let handler: SspiRequestHandler;

  beforeEach(() => {
    handler = new SspiRequestHandler("https://dev-tfs/tfs/internal_projects");
  });

  describe("prepareRequest", () => {
    it("should set Connection: keep-alive header", () => {
      const options = { headers: {} as Record<string, string> };
      handler.prepareRequest(options as any);
      expect(options.headers["Connection"]).toBe("keep-alive");
    });
  });

  describe("canHandleAuthentication", () => {
    it("should return true for 401 with WWW-Authenticate: Negotiate", () => {
      const response = {
        message: {
          statusCode: 401,
          headers: { "www-authenticate": "Negotiate" },
        },
      };
      expect(handler.canHandleAuthentication(response as any)).toBe(true);
    });

    it("should return true for 401 with WWW-Authenticate: NTLM", () => {
      const response = {
        message: {
          statusCode: 401,
          headers: { "www-authenticate": "NTLM" },
        },
      };
      expect(handler.canHandleAuthentication(response as any)).toBe(true);
    });

    it("should return false for 200 response", () => {
      const response = {
        message: {
          statusCode: 200,
          headers: {},
        },
      };
      expect(handler.canHandleAuthentication(response as any)).toBe(false);
    });

    it("should return false for 401 without WWW-Authenticate", () => {
      const response = {
        message: {
          statusCode: 401,
          headers: {},
        },
      };
      expect(handler.canHandleAuthentication(response as any)).toBe(false);
    });

    it("should return false for 401 with Basic auth only", () => {
      const response = {
        message: {
          statusCode: 401,
          headers: { "www-authenticate": 'Basic realm="server"' },
        },
      };
      expect(handler.canHandleAuthentication(response as any)).toBe(false);
    });
  });

  describe("handleAuthentication", () => {
    // The handshake is performed via the private rawRequest method (raw http/https over a
    // keep-alive socket), so we spy on it instead of the typed-rest-client httpClient.
    const mockRequestInfo = {
      options: { method: "GET", headers: {} },
      parsedUrl: { href: "https://dev-tfs/tfs/internal_projects/_apis/connectionData" },
    };

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it("should perform Negotiate handshake and return response on success", async () => {
      // Probe returns a 401 Negotiate challenge, the Type1 token then succeeds.
      const rawSpy = jest
        .spyOn(SspiRequestHandler.prototype as any, "rawRequest")
        .mockResolvedValueOnce({ statusCode: 401, headers: { "www-authenticate": "Negotiate" }, body: "" })
        .mockResolvedValueOnce({ statusCode: 200, headers: {}, body: "OK" });

      const result = await handler.handleAuthentication({} as any, mockRequestInfo as any, "");

      expect(result.message.statusCode).toBe(200);
      await expect(result.readBody()).resolves.toBe("OK");
      expect(rawSpy).toHaveBeenCalledTimes(2);
    });

    it("should handle multi-round-trip NTLM handshake", async () => {
      // Probe -> 401, Type1 -> 401 (server continues), next round -> 200.
      const challenge = { statusCode: 401, headers: { "www-authenticate": "Negotiate TlRMTVNTUAACAAAA" }, body: "" };
      const rawSpy = jest
        .spyOn(SspiRequestHandler.prototype as any, "rawRequest")
        .mockResolvedValueOnce(challenge)
        .mockResolvedValueOnce(challenge)
        .mockResolvedValueOnce({ statusCode: 200, headers: {}, body: "OK" });

      const result = await handler.handleAuthentication({} as any, mockRequestInfo as any, "");

      expect(result.message.statusCode).toBe(200);
      expect(rawSpy).toHaveBeenCalledTimes(3);
    });

    // Runs the handshake against a real local HTTP server so the body goes through the real rawRequest.
    async function handshakeWithLocalServer(respond: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
      const server = http.createServer(respond);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const requestInfo = { options: { method: "GET", headers: {} }, parsedUrl: { href: `${baseUrl}/_apis/wit/attachments/1` } };
        return await new SspiRequestHandler(baseUrl).handleAuthentication({} as any, requestInfo as any, "");
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    }

    // Challenges the unauthenticated probe with Negotiate, then answers the authenticated request.
    const challengeThen = (respond: (res: http.ServerResponse) => void) => (req: http.IncomingMessage, res: http.ServerResponse) => {
      if (!req.headers.authorization) {
        res.writeHead(401, { "WWW-Authenticate": "Negotiate" }).end();
        return;
      }
      respond(res);
    };

    async function readMessage(message: http.IncomingMessage): Promise<Buffer> {
      const chunks: Buffer[] = [];
      for await (const chunk of message) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks);
    }

    // Bytes >= 0x80 (PNG signature, 0xFF, 0xFE) are not valid UTF-8 and must not be decoded as text.
    const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x80, 0x00]);
    const text = JSON.stringify({ title: "Pracovná neschopnosť ľščťžýáíé" });

    it("should deliver binary response bodies byte-for-byte after the handshake", async () => {
      const result = await handshakeWithLocalServer(challengeThen((res) => res.writeHead(200, { "Content-Type": "image/png" }).end(binary)));

      expect((await readMessage(result.message)).equals(binary)).toBe(true);
    });

    it("should deliver binary response bodies byte-for-byte when the server does not challenge", async () => {
      const result = await handshakeWithLocalServer((_req, res) => res.writeHead(200, { "Content-Type": "image/png" }).end(binary));

      expect((await readMessage(result.message)).equals(binary)).toBe(true);
    });

    it("should return UTF-8 text from readBody()", async () => {
      const result = await handshakeWithLocalServer(challengeThen((res) => res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }).end(Buffer.from(text, "utf8"))));

      await expect(result.readBody()).resolves.toBe(text);
    });

    it("should decompress gzip-encoded bodies in readBody()", async () => {
      const result = await handshakeWithLocalServer(
        challengeThen((res) => res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" }).end(gzipSync(Buffer.from(text, "utf8"))))
      );

      await expect(result.readBody()).resolves.toBe(text);
    });
    it("should throw when server rejects auth after max rounds", async () => {
      // Server keeps returning 401 with a Negotiate challenge on every round.
      jest.spyOn(SspiRequestHandler.prototype as any, "rawRequest").mockResolvedValue({ statusCode: 401, headers: { "www-authenticate": "Negotiate blob" }, body: "" });

      await expect(handler.handleAuthentication({} as any, mockRequestInfo as any, "")).rejects.toThrow("SSPI authentication failed after multiple rounds");
    });
  });
});

describe("createSspiFetch", () => {
  const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x80, 0x00]);
  const text = JSON.stringify({ title: "Pracovná neschopnosť ľščťžýáíé" });

  // Starts a local server that challenges unauthenticated requests with `challenge` (if set) and
  // hands authenticated ones to `respond`; resolves the interceptor's fetch and server base URL.
  async function withServer(
    respond: (req: http.IncomingMessage, res: http.ServerResponse) => void,
    run: (sspiFetch: typeof fetch, baseUrl: string, baseFetch: jest.Mock) => Promise<void>,
    challenge: string | undefined = "Negotiate"
  ) {
    const server = http.createServer((req, res) => {
      if (challenge && !req.headers.authorization) {
        res.writeHead(401, { "WWW-Authenticate": challenge }).end("denied");
        return;
      }
      respond(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const baseFetch = jest.fn();
      await run(createSspiFetch(baseUrl, baseFetch as unknown as typeof fetch), baseUrl, baseFetch);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it("should deliver binary response bodies byte-for-byte after the handshake", async () => {
    await withServer(
      (_req, res) => res.writeHead(200, { "Content-Type": "image/png" }).end(binary),
      async (sspiFetch, baseUrl) => {
        const response = await sspiFetch(`${baseUrl}/_apis/wit/attachments/1`);

        expect(response.status).toBe(200);
        expect(Buffer.from(await response.arrayBuffer()).equals(binary)).toBe(true);
      }
    );
  });

  it("should deliver binary response bodies byte-for-byte when the server does not challenge", async () => {
    const authorizationHeaders: (string | undefined)[] = [];
    await withServer(
      (req, res) => {
        authorizationHeaders.push(req.headers.authorization);
        res.writeHead(200, { "Content-Type": "image/png" }).end(binary);
      },
      async (sspiFetch, baseUrl) => {
        const response = await sspiFetch(`${baseUrl}/_apis/wit/attachments/1`);

        expect(Buffer.from(await response.arrayBuffer()).equals(binary)).toBe(true);
      },
      ""
    );

    // A single unauthenticated request means the handshake was never started
    expect(authorizationHeaders).toEqual([undefined]);
  });

  it("should return UTF-8 text through response.text()", async () => {
    await withServer(
      (_req, res) => res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }).end(Buffer.from(text, "utf8")),
      async (sspiFetch, baseUrl) => {
        const response = await sspiFetch(`${baseUrl}/_apis/connectionData`);

        await expect(response.text()).resolves.toBe(text);
      }
    );
  });

  it("should return a non-Negotiate 401 as-is without running the handshake", async () => {
    await withServer(
      (_req, res) => res.writeHead(200).end("unreachable"),
      async (sspiFetch, baseUrl) => {
        const response = await sspiFetch(`${baseUrl}/_apis/connectionData`);

        expect(response.status).toBe(401);
        await expect(response.text()).resolves.toBe("denied");
      },
      'Basic realm="server"'
    );
  });

  it("should delegate requests to other origins to the original fetch", async () => {
    await withServer(
      (_req, res) => res.writeHead(200).end(),
      async (sspiFetch, _baseUrl, baseFetch) => {
        const upstream = new Response("upstream");
        baseFetch.mockResolvedValue(upstream);

        await expect(sspiFetch("https://example.com/other")).resolves.toBe(upstream);
        expect(baseFetch).toHaveBeenCalledWith("https://example.com/other", undefined);
      }
    );
  });
});

describe("createSspiHandler", () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform });
  });

  it("should reject on non-Windows platforms", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    await expect(createSspiHandler("https://server/tfs/col")).rejects.toThrow("SSPI authentication is only available on Windows");
  });

  it("should create handler on Windows", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    const handler = await createSspiHandler("https://server/tfs/col");
    expect(handler).toBeInstanceOf(SspiRequestHandler);
  });

  it("should fail early with an SSPI error when the win-sso native module did not load", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    (winSso.WinSso as unknown as jest.Mock).mockImplementationOnce(() => {
      throw new TypeError("Cannot read properties of undefined (reading 'createAuthContext')");
    });
    await expect(createSspiHandler("https://server/tfs/col")).rejects.toThrow(/SSPI authentication unavailable.*native module/);
  });
});

describe("ELECTRON_RUN_AS_NODE handling", () => {
  const original = process.env.ELECTRON_RUN_AS_NODE;
  const originalElectronVersion = process.versions.electron;

  afterEach(() => {
    if (original === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
    else process.env.ELECTRON_RUN_AS_NODE = original;
    Object.defineProperty(process.versions, "electron", { value: originalElectronVersion, configurable: true });
  });

  // node-gyp-build treats ELECTRON_RUN_AS_NODE as "running in Electron" and then cannot find the win-sso prebuild
  it("should clear ELECTRON_RUN_AS_NODE when not running inside Electron", async () => {
    process.env.ELECTRON_RUN_AS_NODE = "1";
    await jest.isolateModulesAsync(async () => {
      await import("../../src/sspi-handler");
    });
    expect(process.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });

  it("should keep ELECTRON_RUN_AS_NODE when running inside Electron", async () => {
    process.env.ELECTRON_RUN_AS_NODE = "1";
    Object.defineProperty(process.versions, "electron", { value: "30.0.0", configurable: true });
    await jest.isolateModulesAsync(async () => {
      await import("../../src/sspi-handler");
    });
    expect(process.env.ELECTRON_RUN_AS_NODE).toBe("1");
  });
});
