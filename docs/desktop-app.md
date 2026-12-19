# Desktop app

`app/` is a Tauri 2 window around the [dashboard](dashboard.md). It is built and run locally on Linux. Nothing is released, signed or published.

```text
app (Tauri, Rust) ──spawns──► node dashboard/src/server.ts --host 127.0.0.1 --port <free port>
      │                          ▲  stdin: a pipe the app holds; the server exits when it closes
      └── webview ──HTTP─────────┘  ASSETGEN_APP_TOKEN: a launch token, put in the page's session storage
```

- The app picks a free loopback port, starts the dashboard server on it, waits until it listens, prints `serving http://127.0.0.1:<port>/` and opens the window on it.
- The server reads its config as it always does: `--config`, `$ASSETGEN_DASHBOARD_CONFIG`, then `$XDG_CONFIG_HOME/assetgen/dashboard.json`.
- The launch token is random for each start. The server accepts it as the `X-Assetgen-Secret` of the `app` identity, so the Fleet actions the config switches on work in the window without asking for the dashboard secret. The same identity may type into a Task's terminal when the config switches the terminal view on, with no `terminal_input` needed; in a browser the terminal stays read-only unless the config sets it. Any process that does not know the token gets the same answers as before.
- When the window closes, the app closes the server's stdin and waits for its graceful stop, up to 5 seconds, before killing it. A crash or kill of the app closes the pipe too, so the server never outlives it.
- The window navigates only within the server's origin, and the token is written only for that origin.
- The window title is `productName` in `app/src-tauri/tauri.conf.json`, followed by "(working name)". That one setting is the app's name.

| Variable | Default | What it changes |
| --- | --- | --- |
| `ASSETGEN_HOME` | the checkout the app was built from | where `dashboard/src/server.ts` is |
| `ASSETGEN_NODE` | `node` on the path | the Node 26 that runs the server |

## Build and run

Needs Rust through rustup (`app/rust-toolchain.toml` pins the version), Node 26, and WebKitGTK 4.1 (`webkit2gtk-4.1` on Arch, `libwebkit2gtk-4.1-dev` on Debian and Ubuntu).

```sh
(cd core && npm ci)
(cd dashboard && npm ci && npm run build)
(cd app && npm ci && npm run build)
app/src-tauri/target/debug/assetgen-app
```

`npm run bundle` in `app/` builds an AppImage with the Tauri CLI. The default of `ASSETGEN_HOME` is the checkout path compiled into the binary, so a bundle built here runs on another machine only with `ASSETGEN_HOME` set.

## Test

`just app` builds the app and runs `app/test/launch.test.ts`: it starts the app against a temporary store, under its own Xvfb when no display is set, checks that `/api/projects` answers, kills the app and checks that the server went with it.
