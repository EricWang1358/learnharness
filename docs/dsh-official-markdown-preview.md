# Optional DSH Markdown presentation leaf

This is an unmounted, display-only React component. It reuses the locked DSH RC
Markdown Body and Text without starting DSH or loading the official Web UI,
plugins, workspace RPC, or arbitrary resources. It adds no route, menu item,
file reader, provider, build hook, or dependency. A normal checkout does not
need its generated files until a consumer explicitly imports the component.

## Opt-in prebuild

From the application checkout, with the existing App and `runtime/dsh` lock
installs available, run the following before any Next build that imports
`OfficialMarkdownPreview`:

```sh
node --preserve-symlinks scripts/dsh-markdown-preview/build.mjs
```

The stage never installs or upgrades packages. It checks both lock hashes, the
two distinct physical package roots, four reviewed RC source hashes, and a
relative byte inventory of all 485 package inputs. Only the host React, ReactDOM
and JSX runtime remain external to the intermediate bundle. No source maps,
absolute install paths, remote CSS URLs, native programs, general file/RPC roots,
or official product loader are staged. Both stylesheets and all of their 60 font
files have an exact local output graph. The output is local, ignored by Git and
not automatically public; it contains the manifest and original licenses/notices.
Re-running verifies a byte-identical stage or fails without overwriting it; use
a clean build checkout if the generated tree does not match.

## Mounting later

Only a trusted client parent may render `OfficialMarkdownPreview` with
`{ bytes: Uint8Array }`: bounded, already-authorized bytes from the current
owned file, not a path, URL, identifier, server query parameter, or saved
snapshot. The component rejects invalid UTF-8, NUL and more than 32 KiB rather
than truncating or falling back. It renders authored links and images as inert
text; code and math stay present without a clipboard or file action. It does
not authorize access or observe changes to the owner; the parent must revoke
and unmount the leaf when ownership changes. Do not feed it a Server Component
file read or render it from an unauthenticated shell.

A consumer still needs independent evidence of the actual authorized Windows
file/readback and real browser hydration; a fixture or an HTTP 200 is not that
evidence. A distributable that eventually uses it must include the packaged
Next CSS/fonts and the generated license/notice sidecars, and must not include
build audit source maps. Those release checks are not satisfied by this stage.
