export interface ProcessRequest {
  argv: readonly string[];
  stdin?: string;
  timeoutMs: number;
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
}

export interface HttpClient {
  get(url: string, headers: Record<string, string>, timeoutMs: number): Promise<HttpResponse>;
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
      return { status: response.status, ok: response.ok, body };
    },
  };
}

export interface DayBounds {
  startMs: number;
  endMs: number;
}
