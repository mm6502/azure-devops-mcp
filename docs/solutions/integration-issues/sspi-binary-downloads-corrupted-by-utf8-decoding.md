---
title: SSPI responses were decoded as UTF-8, corrupting binary downloads (and the limits that remain)
date: 2026-12-19
category: integration-issues
module: authentication
problem_type: integration_issue
component: authentication
severity: high
symptoms:
  - "Work item attachments (PNG) saved via wit_work_item_attachment over --authentication sspi are invalid images, yet the tool reports success"
  - "Build artifacts downloaded via pipelines_artifact are invalid ZIPs (Offset to Central Directory cannot be held in an Int64)"
  - "Saved file is larger than the real one and starts with EF BF BD (U+FFFD) instead of the real first byte"
  - "Text and JSON responses over SSPI look fine, so only binary payloads reveal the problem"
root_cause: logic_error
resolution_type: code_fix
tags: [sspi, negotiate, ntlm, binary, utf-8, attachments, artifacts, typed-rest-client, on-prem, limits]
---

# SSPI responses were decoded as UTF-8, corrupting binary downloads (and the limits that remain)

## Problem

With `--authentication sspi` (on-prem TFS), every response goes through the hand-rolled NTLM/Negotiate path in `src/sspi-handler.ts` instead of typed-rest-client's own HTTP stack. That path decoded the response body as a UTF-8 string, so every byte >= 0x80 was replaced by U+FFFD. Attachments and build artifacts were silently saved corrupted.

## Symptoms

- Saved PNG is 33218 B instead of 18190 B and starts `EF BF BD 50 4E 47` instead of `89 50 4E 47` (one real attachment, as observed in this session).
- Saved ZIP is 2038 B instead of 1289 B with hundreds of `EF BF BD` sequences and cannot be opened.
- The tools write the file and report success; nothing throws.
- JSON/text calls work, because ASCII and valid UTF-8 survive a decode/encode round trip.

## What Didn't Work

- **Suspecting the server or the Content-Type.** A control download of the same URL with `Invoke-WebRequest -UseDefaultCredentials` returned the correct bytes and size, so the server and its encoding were fine. The loss happens inside this process.
- **Detecting "binary vs text" by content.** Not needed and fragile (servers send `application/octet-stream` or wrong types). The transport layer should not decide; it should carry bytes and let the consumer decide.
- **Passing a `Buffer` straight to `new Response(...)`** in the fetch interceptor failed type checking (`Buffer<ArrayBufferLike>` is not a `BodyInit`); returning a `Uint8Array<ArrayBuffer>` from the raw request helper fixed it in one place.
- **Only changing `rawRequest` to return a `Buffer`** fixed the corruption but still called `.toString("utf8")` eagerly for `readBody()`. That still throws for very large bodies and ignores `Content-Encoding`/charset, so it was replaced (see Solution).

## Solution

1. `rawRequest` returns the body as a `Buffer` ([src/sspi-handler.ts:83](../../../src/sspi-handler.ts), `body: Buffer.concat(chunks)` at line 102).
2. `toClientResponse` wraps the bytes in an `IncomingMessage` and returns typed-rest-client's own `HttpClientResponse` ([src/sspi-handler.ts:119-125](../../../src/sspi-handler.ts)). The body stays raw bytes in `message`; `readBody()` is lazy and decodes by `Content-Type` charset and `Content-Encoding` (gzip), like the non-SSPI path.
3. The raw-fetch interceptor was moved out of `index.ts` into `createSspiFetch(orgUrl, baseFetch)` ([src/sspi-handler.ts:276](../../../src/sspi-handler.ts)); its helper `rawFetchRequest` returns `Uint8Array<ArrayBuffer>` ([src/sspi-handler.ts:236-242](../../../src/sspi-handler.ts)). `index.ts` only installs it ([src/index.ts:232](../../../src/index.ts)). Moving it made it unit-testable and keeps the fork-only block in `index.ts` tiny for upstream rebases.
4. `typed-rest-client` became a direct dependency in `package.json` because it is now imported at runtime (it was previously only a transitive dependency of `azure-devops-node-api`, so a runtime import would have relied on hoisting).

## Why This Works

typed-rest-client hands raw `IncomingMessage` streams to callers (`getAttachmentContent` and `getArtifactContentZip` return `.message`), so binary consumers read bytes straight off the stream. The SSPI path has to re-create that object after its own handshake. Pushing a `Buffer` into it reproduces the normal behavior; pushing a decoded string does not, because Node re-encodes the string to UTF-8 on `push`, which is exactly how one corrupted byte became three (`EF BF BD`).

## Limits and constraints (read before relying on large downloads)

| Limit                                             | Detail                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Whole body is buffered in memory                  | `rawRequest` collects all chunks and `Buffer.concat`s them ([src/sspi-handler.ts:96-102](../../../src/sspi-handler.ts)); the fetch helper does the same ([src/sspi-handler.ts:254-255](../../../src/sspi-handler.ts)). Measured in this session: ~196 MB zip peaked at ~479 MB RSS, a synthetic 700 MB body at ~1.5 GB RSS. True streaming would need the keep-alive agent to outlive `handleAuthentication` (`agent.destroy()` runs in `finally`, [src/sspi-handler.ts:227](../../../src/sspi-handler.ts)); not done. |
| No string conversion for binary downloads         | Before the fix, a body over V8's string limit (~512 MB) threw `ERR_STRING_TOO_LONG` regardless of corruption (observed with a 700 MB body on Node 26). The `Buffer` path delivered all 734 003 200 bytes with a matching hash.                                                                                                                                                                                                                                                                                         |
| Base64 tool mode has its own ceiling              | `pipelines_artifact` without `destinationPath` and `wit_work_item_attachment` without `savePath` buffer the whole file and base64-encode it into one string ([src/tools/pipelines.ts:506-517](../../../src/tools/pipelines.ts), [src/tools/work-items.ts:427-467](../../../src/tools/work-items.ts)). Base64 adds a third, so files above roughly 380 MB raw exceed the string limit (derived, not tested). Use `destinationPath`/`savePath` for large files.                                                          |
| `readBody()` charsets                             | typed-rest-client 2.1.0 only honors Node-supported charsets (`utf8`, `ascii`, `utf16le`, ...) and falls back to UTF-8 for others such as `windows-1250` (`obtainContentCharset` in the library's `Util.js`). TFS JSON is UTF-8, so this is theoretical; `TextDecoder("windows-1250")` would decode it correctly if ever needed.                                                                                                                                                                                        |
| `Accept-Charset` / `Accept-Encoding` are not sent | None of `src/` or the SDK paths inspected set them, so the server picks the encoding and compression; the fix reads them from the response instead of assuming.                                                                                                                                                                                                                                                                                                                                                        |
| 30 s socket idle timeout                          | `req.setTimeout(30_000, ...)` ([src/sspi-handler.ts:106](../../../src/sspi-handler.ts)) is an idle timeout, not a total one: a 212 MB artifact that took ~41 s downloaded fine.                                                                                                                                                                                                                                                                                                                                        |
| Text-only tools stay text-only                    | `repo_get_file_content` reads via `getItemText` and `streamToString`, which calls `setEncoding("utf8")` ([src/utils.ts:180](../../../src/utils.ts)); binary repository files are decoded as text by design, independent of SSPI.                                                                                                                                                                                                                                                                                       |

## Prevention

- **Test with a real local server, not a mocked `rawRequest`.** The pre-existing handler tests mocked `rawRequest` with string bodies, which is exactly why the bug was invisible. `test/src/sspi-handler.test.ts` now starts an `http` server that answers 401 + `Negotiate` to the unauthenticated probe and returns bytes >= 0x80 (including `0xFF 0xFE 0x80 0x00`) afterwards, for both the handler (helper at line 139, tests from line 170) and `createSspiFetch` (line 204). Win-sso is mocked as in the other tests.
- **Mutation-check new binary tests.** Temporarily reintroducing `.toString("utf8")` in `rawFetchRequest` made both binary fetch tests fail, which is the evidence they guard the right thing.
- **Verify against a real TFS with an independent control.** Download the same attachment/artifact with `Invoke-WebRequest -UseDefaultCredentials`, then with the compiled code in a throwaway script (`tsc --outDir` into a temp dir, run with `NODE_OPTIONS=--use-system-ca` or TLS fails), and compare size and SHA-256. Check for `EF BF BD` sequences and that ZIPs open. Look for a project whose builds publish artifacts by scanning `getBuilds` + `getArtifacts` across projects; pipelines that only mirror repositories have none.
- **Any new code that reads a response in the SSPI path must keep bytes as bytes** until a consumer asks for text.

## Related

- [Dual-path authentication for MCP servers](../architecture-patterns/dual-path-auth-sdk-and-fetch-interceptor.md): describes the SSPI handler and fetch interceptor architecture; its SSPI interceptor snippet predates the raw `http`/`https` keep-alive implementation and `createSspiFetch`, so it is a candidate for refresh.
- Fix status: on branch `fix/sspi-binary-body-corruption`, not pushed or merged as of 2026-12-19.
