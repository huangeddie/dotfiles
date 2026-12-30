export interface ProcessRequest {
  argv: readonly string[];
  stdin?: string;
  timeoutMs: number;
  /** Keep stdin open until a stdout line matches, then close stdin and stop the child. */
  stopOnStdoutLine?: (line: string) => boolean;
}

export interface ProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface ProcessRunner {
  run(request: ProcessRequest): Promise<ProcessResult>;
}

export interface FileEntry {
  path: string;
  mtimeMs: number;
}

export interface FileSystem {
  readText(path: string): Promise<string | null>;
  listFiles(dir: string, suffix: string): Promise<FileEntry[]>;
}

export interface HttpResponse {
  status: number;
  ok: boolean;
  body: string;
  retryAfter?: string | null;
}

export interface HttpClient {
  get(url: string, headers: Record<string, string>, timeoutMs: number): Promise<HttpResponse>;
}

export function createBunProcessRunner(activeChildren: Set<Bun.Subprocess>): ProcessRunner {
  return {
    async run(request: ProcessRequest): Promise<ProcessResult> {
      const child = Bun.spawn([...request.argv], {
        stdin: request.stdin !== undefined ? "pipe" : "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      activeChildren.add(child);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // Process may have already exited.
        }
      }, request.timeoutMs);

      try {
        if (request.stopOnStdoutLine) {
          if (request.stdin !== undefined && child.stdin) {
            child.stdin.write(request.stdin);
            await child.stdin.flush();
          }
          const stderrPromise = new Response(child.stderr).text().catch(() => "");
          const reader = child.stdout.getReader();
          const decoder = new TextDecoder();
          let stdout = "";
          let pending = "";
          let matched = false;

          try {
            while (!matched) {
              const { done, value } = await reader.read();
              if (done) break;
              const text = decoder.decode(value, { stream: true });
              stdout += text;
              pending += text;
              let nlIdx = pending.indexOf("\n");
              while (nlIdx >= 0) {
                const line = pending.slice(0, nlIdx);
                pending = pending.slice(nlIdx + 1);
                if (request.stopOnStdoutLine(line)) {
                  matched = true;
                  break;
                }
                nlIdx = pending.indexOf("\n");
              }
            }
            if (!matched) {
              const tail = decoder.decode();
              stdout += tail;
              pending += tail;
              if (pending.length > 0 && request.stopOnStdoutLine(pending)) {
                matched = true;
              }
            }
          } finally {
            try {
              await reader.cancel();
            } catch {
              // Reader may already be closed.
            }
            reader.releaseLock();
          }

          if (child.stdin) {
            try {
              child.stdin.end();
            } catch {
              // Ignore already-closed stdin.
            }
          }
          if (matched) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Already exited.
            }
          }
          const [exitCode, stderr] = await Promise.all([child.exited, stderrPromise]);
          return { exitCode: matched ? 0 : exitCode, stdout, stderr, timedOut };
        }

        if (request.stdin !== undefined && child.stdin) {
          child.stdin.write(request.stdin);
          child.stdin.end();
        }
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        return { exitCode, stdout, stderr, timedOut };
      } finally {
        clearTimeout(timer);
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
        await child.exited.catch(() => {});
        activeChildren.delete(child);
      }
    },
  };
}

export function createFetchHttpClient(
  shutdownSignal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
): HttpClient {
  return {
    async get(url: string, headers: Record<string, string>, timeoutMs: number): Promise<HttpResponse> {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = shutdownSignal ? AbortSignal.any([shutdownSignal, timeoutSignal]) : timeoutSignal;
      const response = await fetchFn(url, {
        method: "GET",
        headers,
        signal,
      });
      const body = await response.text();
      return { status: response.status, ok: response.ok, body, retryAfter: response.headers.get("retry-after") };
    },
  };
}

export interface DayBounds {
  startMs: number;
  endMs: number;
}
