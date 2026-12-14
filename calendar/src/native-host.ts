import { execFile, type ExecFileException, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const WRITE_OPERATIONS = new Set(["create_event", "update_event", "delete_event"]);

export interface NativeRequest {
  operation: string;
  params: Record<string, unknown>;
  allowWrites: boolean;
}

export interface NativeHostOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class NativeHostError extends Error {
  readonly code: string;
  readonly outcomeUnknown: boolean;

  constructor(code: string, message: string, outcomeUnknown = false) {
    super(message);
    this.name = "NativeHostError";
    this.code = code;
    this.outcomeUnknown = outcomeUnknown;
  }
}

type ExecuteFile = (
  file: string,
  args: string[],
  options: ExecFileOptionsWithStringEncoding,
  callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
) => void;

/** Dependencies are injectable so transport tests never launch apps or access Calendar. */
export interface NativeHostDependencies {
  platform?: string;
  bundlePath?: string;
  tempRoot?: string;
  executeFile?: ExecuteFile;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Launch the signed .app through LaunchServices, rather than inheriting the MCP
 * host's privacy identity by executing the EventKit binary as a child process.
 * The helper asks for ordinary macOS Calendar consent under its own bundle ID.
 */
export function createNativeHost(dependencies: NativeHostDependencies = {}) {
  const platform = dependencies.platform ?? process.platform;
  const bundlePath = dependencies.bundlePath ?? join(__dirname, "AppleMCPCalendarHelper.app");
  const tempRoot = dependencies.tempRoot ?? tmpdir();
  const executeFile: ExecuteFile = dependencies.executeFile ?? ((file, args, options, callback) => {
    execFile(file, args, options, callback);
  });

  return async function runRequest(request: NativeRequest, options: NativeHostOptions = {}): Promise<unknown> {
    if (!isObject(request) || typeof request.operation !== "string" || !request.operation
      || !isObject(request.params) || typeof request.allowWrites !== "boolean") {
      throw new NativeHostError("INVALID_REQUEST", "Invalid Calendar helper request.");
    }
    if (options.signal?.aborted) {
      throw new NativeHostError("REQUEST_CANCELLED", "Calendar request was cancelled before launch.");
    }
    if (platform !== "darwin") {
      throw new NativeHostError("UNSUPPORTED_PLATFORM", "Apple Calendar requires macOS.");
    }
    if (!isAbsolute(bundlePath) || !isAbsolute(tempRoot)) {
      throw new NativeHostError("INVALID_CONFIGURATION", "Calendar helper paths must be absolute.");
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new NativeHostError("INVALID_CONFIGURATION", "Calendar timeout must be between 1 and 120000 milliseconds.");
    }
    const isWrite = WRITE_OPERATIONS.has(request.operation);
    if (isWrite && !request.allowWrites) {
      throw new NativeHostError("WRITE_DISABLED", "Calendar writes are disabled.");
    }

    try {
      await access(join(bundlePath, "Contents", "MacOS", "calendar-helper"), constants.X_OK);
      await access(join(bundlePath, "Contents", "Info.plist"), constants.R_OK);
    } catch {
      throw new NativeHostError("HELPER_NOT_BUILT", "Calendar helper app is missing. Build the Calendar package on macOS first.");
    }

    // The deadline is owned by the transport, never by model-supplied parameters.
    const expiresAt = new Date(Date.now() + timeoutMs).toISOString();
    let encoded: string;
    try {
      encoded = JSON.stringify({
        operation: request.operation,
        params: request.params,
        allowWrites: request.allowWrites,
        expiresAt,
      });
    } catch {
      throw new NativeHostError("INVALID_REQUEST", "Calendar request must contain JSON-serializable values.");
    }
    if (Buffer.byteLength(encoded, "utf8") > MAX_REQUEST_BYTES) {
      throw new NativeHostError("REQUEST_TOO_LARGE", "Calendar request exceeds the 256 KiB limit.");
    }

    const controller = new AbortController();
    let cancellation: "REQUEST_TIMEOUT" | "REQUEST_CANCELLED" | undefined;
    let launched = false;
    let directory: string | undefined;

    const transportError = (code: string, message: string): NativeHostError => {
      const outcomeUnknown = isWrite && launched;
      return new NativeHostError(code, outcomeUnknown
        ? `${message} The change may have completed; check the calendar before trying again.`
        : message, outcomeUnknown);
    };
    const abort = (code: "REQUEST_TIMEOUT" | "REQUEST_CANCELLED") => {
      if (!controller.signal.aborted) {
        cancellation = code;
        controller.abort();
      }
    };
    const cancelFromCaller = () => abort("REQUEST_CANCELLED");
    options.signal?.addEventListener("abort", cancelFromCaller, { once: true });
    // Cover a cancellation between the initial check and listener registration.
    if (options.signal?.aborted) cancelFromCaller();
    const timer = setTimeout(() => abort("REQUEST_TIMEOUT"), timeoutMs);
    const cancellationError = () => transportError(cancellation ?? "REQUEST_CANCELLED", cancellation === "REQUEST_TIMEOUT"
      ? "Calendar helper timed out. Complete any macOS permission prompt before a new request."
      : "Calendar request was cancelled.");
    const checkCancellation = () => {
      if (controller.signal.aborted) throw cancellationError();
    };

    try {
      checkCancellation();
      directory = await mkdtemp(join(tempRoot, "apple-mcp-calendar-"));
      await chmod(directory, 0o700);
      const requestPath = join(directory, "request.json");
      const responsePath = join(directory, "response.json");
      await writeFile(requestPath, encoded, { encoding: "utf8", mode: 0o600, flag: "wx" });
      checkCancellation();

      let abortListener: (() => void) | undefined;
      const interrupted = new Promise<never>((_resolve, reject) => {
        abortListener = () => reject(cancellationError());
        controller.signal.addEventListener("abort", abortListener, { once: true });
      });
      const completed = new Promise<void>((resolve, reject) => {
        if (controller.signal.aborted) {
          reject(cancellationError());
          return;
        }
        launched = true;
        try {
          executeFile("/usr/bin/open", [
            "-n", "-W", bundlePath,
            "--args", "--request", requestPath, "--response", responsePath,
          ], {
            encoding: "utf8",
            signal: controller.signal,
            killSignal: "SIGTERM",
            maxBuffer: 64 * 1024,
          }, (error) => {
            if (controller.signal.aborted) {
              reject(cancellationError());
            } else if (error) {
              // Neither helper output nor subprocess error text is logged or echoed:
              // they can contain private calendar content and temporary paths.
              reject(transportError("HELPER_LAUNCH_FAILED", "Calendar helper did not complete normally."));
            } else {
              resolve();
            }
          });
        } catch {
          reject(transportError("HELPER_LAUNCH_FAILED", "Calendar helper could not be launched."));
        }
      });

      try {
        await Promise.race([completed, interrupted]);
      } finally {
        if (abortListener) controller.signal.removeEventListener("abort", abortListener);
      }
      checkCancellation();

      let responseFile;
      try {
        responseFile = await open(responsePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (error) {
        const code = isObject(error) ? error.code : undefined;
        if (code === "ENOENT") {
          throw transportError("HELPER_NO_RESPONSE", "Calendar helper exited without a response.");
        }
        throw transportError("INVALID_RESPONSE", "Calendar helper response could not be read safely.");
      }
      let raw: string;
      try {
        const metadata = await responseFile.stat();
        if (!metadata.isFile() || metadata.size > MAX_RESPONSE_BYTES) {
          throw transportError("INVALID_RESPONSE", "Calendar helper response is not a regular file within the 16 MiB limit.");
        }
        // A bounded read also caps a file that grows after the stat call.
        const bytes = Buffer.alloc(Math.min(metadata.size + 1, MAX_RESPONSE_BYTES + 1));
        let bytesRead = 0;
        while (bytesRead < bytes.length) {
          const next = await responseFile.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
          if (next.bytesRead === 0) break;
          bytesRead += next.bytesRead;
          checkCancellation();
        }
        if (bytesRead !== metadata.size || bytesRead > MAX_RESPONSE_BYTES) {
          throw transportError("INVALID_RESPONSE", "Calendar helper response changed while being read.");
        }
        raw = bytes.subarray(0, bytesRead).toString("utf8");
      } finally {
        await responseFile.close();
      }
      checkCancellation();

      let response: unknown;
      try {
        response = JSON.parse(raw);
      } catch {
        throw transportError("INVALID_RESPONSE", "Calendar helper returned invalid JSON.");
      }
      if (!isObject(response) || typeof response.ok !== "boolean") {
        throw transportError("INVALID_RESPONSE", "Calendar helper returned an invalid response envelope.");
      }
      if (!response.ok) {
        if (!isObject(response.error) || typeof response.error.code !== "string" || typeof response.error.message !== "string") {
          throw transportError("INVALID_RESPONSE", "Calendar helper returned an invalid error envelope.");
        }
        throw new NativeHostError(response.error.code, response.error.message, response.error.outcomeUnknown === true);
      }
      if (!Object.prototype.hasOwnProperty.call(response, "data")) {
        throw transportError("INVALID_RESPONSE", "Calendar helper response is missing its result.");
      }
      return response.data;
    } catch (error) {
      if (error instanceof NativeHostError) throw error;
      if (controller.signal.aborted) throw cancellationError();
      throw transportError("NATIVE_TRANSPORT_FAILED", "Calendar helper communication failed.");
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancelFromCaller);
      if (directory) {
        // The helper watches request.json while awaiting consent and checks it
        // before every write. Removing it cancels a LaunchServices-launched app,
        // which is not a child of /usr/bin/open and cannot be killed with open.
        try {
          await rm(directory, { recursive: true, force: true });
        } catch {
          throw transportError("TEMP_CLEANUP_FAILED", "Calendar request files could not be removed.");
        }
      }
    }
  };
}

export const runNativeRequest = createNativeHost();
