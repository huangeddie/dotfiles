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

export interface DayBounds {
  startMs: number;
  endMs: number;
}
