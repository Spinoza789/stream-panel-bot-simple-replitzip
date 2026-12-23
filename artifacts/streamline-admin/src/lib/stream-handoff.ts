import type { StreamTestOpened, StreamTestSource } from "@workspace/api-client-react";

// The line being browsed, handed from the stream tester to its full-page view. It lives in memory only,
// so a typed-in login is never written anywhere; after a reload the full page falls back to the saved line.
let held: { source: StreamTestSource; opened: StreamTestOpened } | null = null;

export function holdLine(line: { source: StreamTestSource; opened: StreamTestOpened }) { held = line; }
export function heldLine() { return held; }
