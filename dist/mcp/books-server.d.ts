declare const BOOKS_AG_CONFIG_FILE = "heartbeat-antigravity.json";
interface BooksAgConfig {
    repoRoot?: string;
    dataDir?: string;
}
interface BooksMcpOptions {
    dataDir?: string;
    configHintDir?: string;
    env?: NodeJS.ProcessEnv;
    serverInfo?: {
        name: string;
        version: string;
    };
}
/** Read optional local Antigravity config JSON (env always overrides file). */
declare function readBooksAgConfig(env?: NodeJS.ProcessEnv, configHintDir?: string): BooksAgConfig;
/** Resolve explicit dataDir override (null = fall back to initWorkspace default `$DSH_HOME/heartbeat-data`). */
declare function resolveBooksDataDir(opts?: BooksMcpOptions): string | null;
interface BooksMcpHandler {
    readonly dataDir: string;
    handleMethod(method: string, params?: unknown): Promise<unknown>;
    processMessage(request: unknown): Promise<Record<string, unknown> | null>;
}
declare function createBooksMcpHandler(opts?: BooksMcpOptions): BooksMcpHandler;
interface StartBooksMcpServerOptions extends BooksMcpOptions {
    stdin?: NodeJS.ReadableStream;
    stdout?: NodeJS.WritableStream;
    stderr?: NodeJS.WritableStream;
}
declare function startBooksMcpServer(opts?: StartBooksMcpServerOptions): Promise<void>;

export { BOOKS_AG_CONFIG_FILE, type BooksAgConfig, type BooksMcpHandler, type BooksMcpOptions, type StartBooksMcpServerOptions, createBooksMcpHandler, readBooksAgConfig, resolveBooksDataDir, startBooksMcpServer };
