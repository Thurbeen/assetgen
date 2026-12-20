use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

mod compat;

use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

const SERVER_START_TIMEOUT: Duration = Duration::from_secs(20);
const SERVER_STOP_GRACE: Duration = Duration::from_secs(5);
const LAUNCH_TOKEN_ENV: &str = "ASSETSMITH_APP_TOKEN";
const FLEET_SECRET_STORAGE_KEY: &str = "assetsmith-fleet-secret";

struct DashboardServer(Mutex<Option<Child>>);

fn repository_root() -> PathBuf {
    compat::env_var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("..")
                .join("..")
        })
}

fn free_loopback_port() -> std::io::Result<u16> {
    Ok(TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port())
}

fn launch_token() -> std::io::Result<String> {
    let mut bytes = [0u8; 16];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn start_dashboard_server(port: u16, token: &str) -> std::io::Result<Child> {
    let node = compat::env_var("NODE").unwrap_or_else(|| "node".into());
    Command::new(node)
        .arg(
            repository_root()
                .join("dashboard")
                .join("src")
                .join("server.ts"),
        )
        .args(["--host", "127.0.0.1", "--port", &port.to_string()])
        .env(LAUNCH_TOKEN_ENV, token)
        .stdin(Stdio::piped())
        .spawn()
}

fn wait_until_listening(port: u16, server: &mut Child) -> Result<(), String> {
    let deadline = Instant::now() + SERVER_START_TIMEOUT;
    while Instant::now() < deadline {
        if TcpStream::connect(("127.0.0.1", port)).is_ok() {
            return Ok(());
        }
        if let Ok(Some(status)) = server.try_wait() {
            return Err(format!("the dashboard server exited: {status}"));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err("the dashboard server did not start listening in time".into())
}

fn stop(server: &DashboardServer) {
    let Some(mut child) = server.0.lock().ok().and_then(|mut slot| slot.take()) else {
        return;
    };
    drop(child.stdin.take());
    let deadline = Instant::now() + SERVER_STOP_GRACE;
    while Instant::now() < deadline {
        if let Ok(Some(_)) = child.try_wait() {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn main() {
    let port = free_loopback_port().expect("no free loopback port");
    let token = launch_token().expect("no random source for the launch token");
    let mut server = start_dashboard_server(port, &token).expect("could not start node");
    if let Err(reason) = wait_until_listening(port, &mut server) {
        eprintln!("{reason}");
        let _ = server.kill();
        std::process::exit(1);
    }
    let url = format!("http://127.0.0.1:{port}/");
    println!("serving {url}");
    let _ = std::io::stdout().flush();

    let app = tauri::Builder::default()
        .manage(DashboardServer(Mutex::new(Some(server))))
        .setup(move |app| {
            let title = app.package_info().name.clone();
            let server_url: tauri::Url = url.parse()?;
            let server_origin = server_url.origin();
            let origin = server_origin.ascii_serialization();
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(server_url))
                .title(title)
                .inner_size(1280.0, 860.0)
                .on_document_title_changed(|window, title| {
                    let _ = window.set_title(&title);
                })
                .on_navigation(move |target| target.origin() == server_origin)
                .initialization_script(format!(
                    "if (location.origin === {origin:?}) {{ try {{ sessionStorage.setItem({FLEET_SECRET_STORAGE_KEY:?}, {token:?}); }} catch {{}} }}"
                ))
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("could not build the app");
    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            stop(&handle.state::<DashboardServer>());
        }
    });
}
