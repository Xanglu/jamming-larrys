'use strict';

// Firefox exposes a promise-based `browser` namespace and a callback-first
// `chrome` namespace. Chrome 148+ also exposes `browser`. Point `chrome` at the
// promise-based API wherever it exists so the rest of the extension can use one
// namespace and `.then()`/`await` everywhere.
if (globalThis.browser?.runtime) {
  try {
    globalThis.chrome = globalThis.browser;
  } catch {
    // A browser with a read-only `chrome` binding still has `browser`; the
    // scripts could use it directly, but this has not been observed.
  }
}
