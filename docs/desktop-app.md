# Desktop app

`app/` is a Tauri 2 window around the [dashboard](dashboard.md). It is built and run locally on Linux. Nothing is released, signed or published.

```text
app (Tauri, Rust) ──spawns──► node dashboard/src/server.ts --host 127.0.0.1 --port <free port>
      │                          ▲  stdin: a pipe the app holds; the server exits when it closes
      └── webview ──HTTP─────────┘  ASSETSMITH_APP_TOKEN: a launch token, put in the page's session storage
```

- The app starts the dashboard server on a free loopback port and opens the window on it once it listens. The server finds its config as it always does (see [dashboard](dashboard.md)).
- The launch token is random for each start. The server accepts it as the `X-Assetsmith-Secret` of the `app` identity, so the Fleet actions the config switches on work without the dashboard secret, and the Task terminal takes input when the config switches the terminal view on. A process without the token gets the same answers as a browser.
- The window navigates only within the server's origin, and the token is written only for that origin.
- Closing the window closes the server's stdin and waits up to 5 seconds before killing it. A crash of the app closes the pipe too, so the server never outlives it.
- The app's name is `productName` in `app/src-tauri/tauri.conf.json`.

| Variable | Default | What it changes |
| --- | --- | --- |
| `ASSETSMITH_HOME` | the checkout the app was built from | where `dashboard/src/server.ts` is |
| `ASSETSMITH_NODE` | `node` on the path | the Node 26 that runs the server |

## Icon

`brand/icon.svg` is the icon's master. `brand/icon-small.svg` is a simpler drawing of it for sizes below 48 px, where the master's tree is too fine to read. Both are hand-written SVG, with no lettering, so the icon outlives a change of name.

```text
                         app/src-tauri/icons/ (window, menu entry, AppImage)   dashboard/dist/ (favicon, touch icon, web app manifest)
brand/icon-small.svg ──► 16, 32 px                                             32 px
brand/icon.svg       ──► 48, 64, 128, 256, 512 px                              180, 192, 512 px, and the SVG itself
```

`npm run icons` in `app/` (run by `npm run build` and `npm run bundle`) and `npm run build` in `dashboard/` export the PNGs with the Tauri CLI, through `brand/icons.ts`, which lists the sizes. The PNGs are not committed. Each export writes `exported-icons.json`, the hash of the SVG every PNG came from, and the tests in `app/test/icons.test.ts` and `dashboard/test/icons.test.ts` fail when a PNG is missing, the wrong size, or older than its SVG. The window takes the first icon `bundle.icon` lists in `tauri.conf.json`, the 512 px one. A plain `cargo build` needs `npm run icons` first.

## Build and run

Needs Rust through rustup (`app/rust-toolchain.toml` pins the version), Node 26, and WebKitGTK 4.1 (`webkit2gtk-4.1` on Arch, `libwebkit2gtk-4.1-dev` on Debian and Ubuntu).

```sh
(cd core && npm ci)
(cd dashboard && npm ci && npm run build)
(cd app && npm ci && npm run build)    # exports the icons, then builds
app/src-tauri/target/debug/assetsmith-app
```

`npm run install-desktop` in `app/` builds the release binary and puts the app in the desktop's menu: a desktop entry in `$XDG_DATA_HOME/applications` (`~/.local/share` by default) and the exported PNGs in the `hicolor` icon theme there. Both are named after the binary, which is the window's app id on Wayland, so the window, the taskbar and the menu show the icon; the entry's name is `productName`. `app/test/desktop-entry.test.ts` installs into a temporary folder and checks it.

`npm run bundle` in `app/` builds an AppImage with the Tauri CLI. The default of `ASSETSMITH_HOME` is the checkout path compiled into the binary, so a bundle built here runs on another machine only with `ASSETSMITH_HOME` set.

`just app` builds the app and checks that it starts and that the server stops with it.
