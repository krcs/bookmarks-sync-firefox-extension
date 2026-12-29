// One handle for the WebExtension API in Firefox (`browser.*`) and Chromium browsers (`chrome.*`).
// Both return Promises in Manifest V3, so the rest of the code uses `ext.*` the same way everywhere.

export const ext = globalThis.browser ?? globalThis.chrome;

if (!ext?.runtime)
    throw new Error('WebExtension API not available.');

/** True in Firefox (and other Gecko browsers), false in Chrome, Edge, Brave, Opera, Vivaldi… */
export const IS_GECKO = ext.runtime.getURL('').startsWith('moz-extension:');
