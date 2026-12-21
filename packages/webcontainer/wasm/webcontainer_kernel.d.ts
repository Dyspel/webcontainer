/* tslint:disable */
/* eslint-disable */

/**
 * The main kernel instance, holding all subsystem state.
 */
export class Kernel {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Export a subtree as FileSystemTree JSON.
     */
    export(path?: string | null): string;
    /**
     * A new kernel whose filesystem starts as this one's (or as snapshot
     * `snapshot_id`'s). O(1): the two share the tree copy-on-write. Only
     * the filesystem is copied: the new kernel has no processes, ports or
     * snapshots of its own yet. It keeps this kernel's workdir and limits.
     */
    fork(snapshot_id?: number | null): Kernel;
    /**
     * Check if a path exists.
     */
    fs_exists(path: string): boolean;
    /**
     * Get an extended attribute. Returns Some(string) when set,
     * None when the key isn't present. Empty value round-trips
     * as Some("").
     */
    fs_getxattr(path: string, name: string): string | undefined;
    /**
     * List xattr names on the inode at `path`. JSON array string.
     */
    fs_listxattr(path: string): string;
    /**
     * Create a directory.
     */
    fs_mkdir(path: string, recursive: boolean): void;
    /**
     * Read a file and return its contents as bytes.
     */
    fs_read_file(path: string): Uint8Array;
    /**
     * Read a file and return its contents as a UTF-8 string.
     */
    fs_read_file_utf8(path: string): string;
    /**
     * Read directory entries as a JSON array of names.
     */
    fs_readdir(path: string): string;
    /**
     * Read directory entries with types as JSON.
     */
    fs_readdir_with_types(path: string): string;
    /**
     * Read the target of a symlink without following it.
     */
    fs_readlink(path: string): string;
    /**
     * Remove an xattr. Returns true when a value was removed.
     */
    fs_removexattr(path: string, name: string): boolean;
    /**
     * Rename a file or directory.
     */
    fs_rename(old_path: string, new_path: string): void;
    /**
     * Remove a file or directory.
     */
    fs_rm(path: string, recursive: boolean): void;
    /**
     * Set an extended attribute on the file at `path`. Value is
     * the UTF-8 encoding of the supplied string. Callers that
     * need raw bytes can pre-encode with TextDecoder('latin1') or
     * equivalent for round-trip-safe transport across the JS↔WASM
     * boundary.
     */
    fs_setxattr(path: string, name: string, value: string): void;
    /**
     * Snapshot the whole filesystem. O(1): the snapshot shares every
     * inode and every file's bytes with the live tree until either side
     * writes. Returns the snapshot's id.
     */
    fs_snapshot(label?: string | null): number;
    /**
     * Forget snapshot `id`, releasing what only it referenced.
     */
    fs_snapshot_delete(id: number): boolean;
    /**
     * Paths changed since snapshot `id` as JSON `{added, modified,
     * deleted}`, optionally only those at or under `path`.
     */
    fs_snapshot_diff(id: number, path?: string | null): string;
    /**
     * All snapshots, oldest first, as JSON
     * `[{id, label, createdAt, inodes}]`.
     */
    fs_snapshot_list(): string;
    /**
     * Roll the filesystem back to snapshot `id`, which stays available.
     * Returns the paths the restore changed as JSON
     * `{added, modified, deleted}`, seen from the tree before the call.
     */
    fs_snapshot_restore(id: number): string;
    /**
     * Create a symlink from `link_path` pointing to `target`.
     */
    fs_symlink(target: string, link_path: string): void;
    /**
     * Write data to a file.
     */
    fs_write_file(path: string, data: Uint8Array): void;
    /**
     * Write a string to a file.
     */
    fs_write_file_str(path: string, data: string): void;
    /**
     * Get current resource limits as JSON.
     */
    get_limits(): string;
    /**
     * Get VFS statistics as JSON.
     */
    get_stats(): string;
    /**
     * Bytes of WASM linear memory in use by this module instance (all
     * kernels in the realm share it). Linear memory only grows; freed
     * blocks are reused by later allocations.
     */
    memory_bytes(): number;
    /**
     * Mount a FileSystemTree JSON into the filesystem.
     */
    mount(tree_json: string, mount_point?: string | null): void;
    /**
     * Get a pending HTTP request for a server process to handle.
     * Returns JSON with request details, or null if none pending.
     */
    net_get_request(port: number): string;
    /**
     * List all active ports as JSON.
     */
    net_list_ports(): string;
    /**
     * Start a TCP listener on a port (called by in-container servers).
     */
    net_listen(port: number, pid: number): void;
    /**
     * Submit an HTTP response for a pending request.
     */
    net_respond(request_id: bigint, response_json: string): void;
    /**
     * Route an HTTP request to an in-container server.
     * Returns a request ID that the Service Worker uses to match the response.
     *
     * `request_json`: JSON with {method, url, path, headers, body, port}
     */
    net_route_request(request_json: string): string;
    /**
     * Stop listening on a port.
     */
    net_unlisten(port: number): boolean;
    /**
     * Initialize a new kernel instance.
     */
    constructor(workdir_name?: string | null);
    /**
     * Check if a specifier refers to a Node.js built-in module.
     */
    node_is_builtin(specifier: string): boolean;
    /**
     * Resolve a module specifier using the Node.js module resolution algorithm.
     * Returns JSON: {"type": "builtin"|"file"|"notFound", "path": "..."}
     */
    node_resolve(specifier: string, from_dir: string): string;
    /**
     * Install packages into the VFS.
     *
     * `resolve_result_json`: the output from npm_resolve
     * `tarballs_json`: JSON object mapping "name@version" to base64-encoded tarball data
     *
     * Returns: JSON with install report
     */
    npm_install(resolve_result_json: string, tarballs_b64_json: string, project_root?: string | null): string;
    /**
     * Resolve dependencies from a package.json string and registry metadata.
     * Returns JSON with the fetch list (packages that need downloading).
     *
     * `package_json_str`: the project's package.json content
     * `metadata_json`: JSON array of registry metadata for all referenced packages
     *
     * Returns: JSON `{ "packages": [...], "fetchList": [...] }`
     */
    npm_resolve(package_json_str: string, metadata_json: string): string;
    /**
     * Register a port as in use.
     */
    port_register(port: number, pid: number, url: string): boolean;
    /**
     * Unregister a port.
     */
    port_unregister(port: number): boolean;
    /**
     * Kill a process. Its entry is reaped: nothing reads the state of a
     * process after it ends, and a terminated entry counted against
     * `max_processes` forever, so a container could start only 64 node
     * or npm processes in its whole life (the 65th got EAGAIN).
     */
    process_kill(pid: number): void;
    /**
     * Set a process's exit code, and reap its entry (see `process_kill`).
     */
    process_set_exit(pid: number, code: number): void;
    /**
     * Spawn a new process, returning its PID.
     */
    process_spawn(command: string, args_json: string, cwd?: string | null, env_json?: string | null): number;
    /**
     * Set resource limits from JSON.
     */
    set_limits(limits_json: string): void;
    /**
     * Execute a shell command string and return JSON: {"stdout": "...", "exitCode": N}
     */
    shell_execute(input: string, cwd?: string | null, env_json?: string | null): string;
    /**
     * Get the working directory path.
     */
    readonly workdir: string;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_kernel_free: (a: number, b: number) => void;
    readonly kernel_export: (a: number, b: number, c: number, d: number) => void;
    readonly kernel_fork: (a: number, b: number, c: number) => void;
    readonly kernel_fs_exists: (a: number, b: number, c: number) => number;
    readonly kernel_fs_getxattr: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly kernel_fs_listxattr: (a: number, b: number, c: number, d: number) => void;
    readonly kernel_fs_mkdir: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly kernel_fs_read_file: (a: number, b: number, c: number, d: number) => void;
    readonly kernel_fs_read_file_utf8: (a: number, b: number, c: number, d: number) => void;
    readonly kernel_fs_readdir: (a: number, b: number, c: number, d: number) => void;
    readonly kernel_fs_readdir_with_types: (a: number, b: number, c: number, d: number) => void;
    readonly kernel_fs_readlink: (a: number, b: number, c: number, d: number) => void;
    readonly kernel_fs_removexattr: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly kernel_fs_rename: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly kernel_fs_rm: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly kernel_fs_setxattr: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly kernel_fs_snapshot: (a: number, b: number, c: number) => number;
    readonly kernel_fs_snapshot_delete: (a: number, b: number) => number;
    readonly kernel_fs_snapshot_diff: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly kernel_fs_snapshot_list: (a: number, b: number) => void;
    readonly kernel_fs_snapshot_restore: (a: number, b: number, c: number) => void;
    readonly kernel_fs_symlink: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly kernel_fs_write_file: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly kernel_fs_write_file_str: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly kernel_get_limits: (a: number, b: number) => void;
    readonly kernel_get_stats: (a: number, b: number) => void;
    readonly kernel_memory_bytes: (a: number) => number;
    readonly kernel_mount: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly kernel_net_get_request: (a: number, b: number, c: number) => void;
    readonly kernel_net_list_ports: (a: number, b: number) => void;
    readonly kernel_net_listen: (a: number, b: number, c: number, d: number) => void;
    readonly kernel_net_respond: (a: number, b: number, c: bigint, d: number, e: number) => void;
    readonly kernel_net_route_request: (a: number, b: number, c: number, d: number) => void;
    readonly kernel_net_unlisten: (a: number, b: number) => number;
    readonly kernel_new: (a: number, b: number, c: number) => void;
    readonly kernel_node_is_builtin: (a: number, b: number, c: number) => number;
    readonly kernel_node_resolve: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly kernel_npm_install: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly kernel_npm_resolve: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly kernel_port_register: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly kernel_port_unregister: (a: number, b: number) => number;
    readonly kernel_process_kill: (a: number, b: number, c: number) => void;
    readonly kernel_process_set_exit: (a: number, b: number, c: number, d: number) => void;
    readonly kernel_process_spawn: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
    readonly kernel_set_limits: (a: number, b: number, c: number, d: number) => void;
    readonly kernel_shell_execute: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly kernel_workdir: (a: number, b: number) => void;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_export: (a: number, b: number) => number;
    readonly __wbindgen_export2: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export3: (a: number, b: number, c: number) => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
