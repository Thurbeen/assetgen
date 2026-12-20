# Desktop app

`app/` is a Tauri 2 window around the [dashboard](dashboard.md). It is built and run locally on Linux. Nothing is released, signed or published.

```text
app (Tauri, Rust) ──spawns──► node dashboard/src/server.ts --host 127.0.0.1 --port <free port>
      │                          ▲  stdin: a pipe the app holds; the server exits when it closes
      └── webview ──HTTP─────────┘  ASSETSMITH_APP_TOKEN: a launch token, put in the page's session storage
```

- The app starts the dashboard server on a free loopback port and opens the window on it once it listens. The server finds its config as it always does (see [dashboard](dashboard.md)). On a first start, with no config, the window opens the [setup wizard](dashboard.md#setup-wizard).
- The launch token is random for each start. The server accepts it as the `X-Assetsmith-Secret` of the `app` identity, so the Fleet actions the config switches on work without the dashboard secret, and the Task terminal takes input when the config switches the terminal view on. A process without the token gets the same answers as a browser.
- The window navigates only within the server's origin, and the token is written only for that origin.
- Closing the window closes the server's stdin and waits up to 5 seconds before killing it. A crash of the app closes the pipe too, so the server never outlives it.
- The app's name is `productName` in `app/src-tauri/tauri.conf.json`.

| Variable | Default | What it changes |
| --- | --- | --- |
| `ASSETSMITH_HOME` | the checkout the app was built from | where `dashboard/src/server.ts` is |
| `ASSETSMITH_NODE` | `node` on the path | the Node 26 that runs the server |

## Icon

`brand/icon.svg` is the master and `brand/icon-small.svg` the drawing used below 48 px, where the master's tree is too fine to read. The builds export the PNGs with the Tauri CLI through `brand/icons.ts`; none is committed, and the tests fail on a PNG that is missing, the wrong size or not exported from the current SVG. `tauri::generate_context!` reads the icons at compile time, so a plain `cargo build` needs `npm run icons` in `app/` first.

On Wayland the window and the taskbar take their icon from the desktop entry named after the window's app id, which is the binary name, not from the icon the app sets. `npm run install-desktop` in `app/` builds the release binary and installs that entry and the `hicolor` icons into `$XDG_DATA_HOME` (`~/.local/share` by default).

## Build and run

Needs Rust through rustup (`app/rust-toolchain.toml` pins the version), Node 26, and WebKitGTK 4.1 (`webkit2gtk-4.1` on Arch, `libwebkit2gtk-4.1-dev` on Debian and Ubuntu).

```sh
(cd core && npm ci)
(cd dashboard && npm ci && npm run build)
(cd app && npm ci && npm run build)
app/src-tauri/target/debug/assetsmith-app
```

`npm run bundle` in `app/` builds an AppImage with the Tauri CLI. The default of `ASSETSMITH_HOME` is the checkout path compiled into the binary, so a bundle built here runs on another machine only with `ASSETSMITH_HOME` set.

`just app` builds the app and checks that it starts and that the server stops with it.
