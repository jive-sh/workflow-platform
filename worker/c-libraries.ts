/** The C libraries of the images a Linux machine may run, for `bun:ffi`: glibc, then musl on each architecture Bun ships for. */
export const LINUX_C_LIBRARIES: ReadonlyArray<string> = ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1"];
/** macOS's C library, which dyld finds in its shared cache. */
export const MACOS_C_LIBRARY = "/usr/lib/libSystem.B.dylib";
