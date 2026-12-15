//! Single loopback server for two fixed documents; no incoming header,
//! body, or request string is processed, retained, or logged. A streaming
//! exact match against three finite request lines retains only candidate bits.

use crate::policy::{Route, DENIED_PATH, FIRST_PATH, NEXT_PATH};
use std::{
    io::{self, Read, Write},
    net::{Ipv4Addr, Shutdown, TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, Ordering::SeqCst},
        Arc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

pub(crate) const FIRST_TITLE: &str = "Synthetic window first page";
pub(crate) const NEXT_TITLE: &str = "Synthetic window follow-up page";
const FIRST_HTML: &str = "<!doctype html><meta charset=utf-8>\
    <link rel=icon href=data:,><title>Synthetic window first page</title>\
    <main>LearnHarness synthetic window diagnostic</main>";
const NEXT_HTML: &str = "<!doctype html><meta charset=utf-8>\
    <link rel=icon href=data:,><title>Synthetic window follow-up page</title>\
    <main>Second approved synthetic page</main>\
    <a href=about:blank target=_blank rel=noopener>Try an empty popup</a>";
const CSP: &str = "default-src 'none'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const IO_BUDGET: Duration = Duration::from_millis(600);
const MAX_CONNECTIONS: usize = 24;

#[derive(Default)]
pub(crate) struct Witness {
    #[cfg(any(target_os = "windows", test))]
    pub(crate) first_get_seen: AtomicBool,
    pub(crate) first_served: AtomicBool,
    pub(crate) next_served: AtomicBool,
    pub(crate) denied_seen: AtomicBool,
    pub(crate) failed: AtomicBool,
}

pub(crate) struct Fixture {
    port: u16,
    witness: Arc<Witness>,
    stop: Arc<AtomicBool>,
    server: Option<JoinHandle<()>>,
}

impl Fixture {
    pub(crate) fn start() -> io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let port = listener.local_addr()?.port();
        listener.set_nonblocking(true)?;
        let witness = Arc::new(Witness::default());
        let stop = Arc::new(AtomicBool::new(false));
        let (thread_witness, thread_stop) = (Arc::clone(&witness), Arc::clone(&stop));
        let server = thread::Builder::new()
            .name(String::from("synthetic-loopback"))
            .spawn(move || serve(listener, &thread_witness, &thread_stop))?;
        Ok(Self {
            port,
            witness,
            stop,
            server: Some(server),
        })
    }

    pub(crate) fn port(&self) -> u16 {
        self.port
    }

    pub(crate) fn witness(&self) -> Arc<Witness> {
        Arc::clone(&self.witness)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.stop.store(true, SeqCst);
        if let Some(server) = self.server.take() {
            let _ = server.join();
        }
    }
}

fn serve(listener: TcpListener, witness: &Witness, stop: &AtomicBool) {
    // After half-closing the write side, keep the small finite set of
    // accepted streams alive until exit. Do not read ahead into HTTP headers
    // or reset a connection while an engine is receiving its response.
    let mut replied = Vec::new();
    while !stop.load(SeqCst) {
        match listener.accept() {
            Ok((mut stream, peer)) => {
                if !peer.ip().is_loopback() || replied.len() == MAX_CONNECTIONS {
                    witness.failed.store(true, SeqCst);
                    return;
                }
                let route = match request_line(&mut stream) {
                    Ok(route) => route,
                    Err(_) => {
                        witness.failed.store(true, SeqCst);
                        return;
                    }
                };
                #[cfg(any(target_os = "windows", test))]
                if route == Route::First {
                    // Observation only: the exact existing request line matched,
                    // independent of whether the response can be written.
                    witness.first_get_seen.store(true, SeqCst);
                }
                if route == Route::Denied {
                    witness.denied_seen.store(true, SeqCst);
                }
                if reply(&mut stream, route).is_ok() {
                    if route == Route::First {
                        witness.first_served.store(true, SeqCst);
                    }
                    if route == Route::Next {
                        witness.next_served.store(true, SeqCst);
                    }
                }
                let _ = stream.shutdown(Shutdown::Write);
                replied.push(stream);
            }
            Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(10))
            }
            Err(_) => {
                witness.failed.store(true, SeqCst);
                return;
            }
        }
    }
}

fn request_line(stream: &mut TcpStream) -> io::Result<Route> {
    // Accepted streams can inherit nonblocking mode from the listener on
    // some platforms. Only the listener is polled: the connection's existing
    // read and write timeouts must govern its blocking I/O.
    stream.set_nonblocking(false)?;
    let limit = Instant::now() + IO_BUDGET;
    Ok(classify(|| {
        let left = limit.checked_duration_since(Instant::now())?;
        if left.is_zero() || stream.set_read_timeout(Some(left)).is_err() {
            return None;
        }
        let mut byte = [0_u8; 1];
        stream.read_exact(&mut byte).ok()?;
        Some(byte[0])
    }))
}

fn classify(mut next: impl FnMut() -> Option<u8>) -> Route {
    let expected = [
        (format!("GET {FIRST_PATH} HTTP/1.1\r\n"), Route::First),
        (format!("GET {NEXT_PATH} HTTP/1.1\r\n"), Route::Next),
        (format!("GET {DENIED_PATH} HTTP/1.1\r\n"), Route::Denied),
        (format!("GET {FIRST_PATH} HTTP/1.0\r\n"), Route::First),
        (format!("GET {NEXT_PATH} HTTP/1.0\r\n"), Route::Next),
        (format!("GET {DENIED_PATH} HTTP/1.0\r\n"), Route::Denied),
    ];
    let mut candidates = [true; 6];
    let limit = expected
        .iter()
        .map(|(line, _)| line.len())
        .max()
        .unwrap_or(0);
    for i in 0..limit {
        let Some(byte) = next() else {
            return Route::Other;
        };
        for (ok, (line, route)) in candidates.iter_mut().zip(&expected) {
            *ok &= line.as_bytes().get(i) == Some(&byte);
            if *ok && i + 1 == line.len() {
                return *route; // do not read a header or body byte
            }
        }
        if !candidates.iter().any(|ok| *ok) {
            break;
        }
    }
    Route::Other
}

fn reply(stream: &mut TcpStream, route: Route) -> io::Result<()> {
    let (status, body) = match route {
        Route::First => ("200 OK", FIRST_HTML),
        Route::Next => ("200 OK", NEXT_HTML),
        Route::Denied | Route::Other => ("404 Not Found", ""),
    };
    stream.set_write_timeout(Some(IO_BUDGET))?;
    write!(
        stream,
        "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nContent-Security-Policy: {CSP}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n\r\n{body}",
        body.len()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::Scope;

    #[test]
    fn literal_get_match_never_reads_past_the_request_line() {
        for (path, route) in [
            (FIRST_PATH, Route::First),
            (NEXT_PATH, Route::Next),
            (DENIED_PATH, Route::Denied),
        ] {
            let line = format!("GET {path} HTTP/1.1\r\n");
            let mut only_line = line.bytes();
            assert_eq!(
                classify(|| Some(only_line.next().expect("must not read past request line"))),
                route
            );
        }
        for wrong in [
            "POST /probe/first HTTP/1.1\r\n",
            "GET /probe/first?changed=1 HTTP/1.1\r\n",
            "GET /other HTTP/1.1\r\n",
        ] {
            let mut bytes = wrong.bytes();
            assert_eq!(classify(|| bytes.next()), Route::Other);
        }
    }

    fn accepted_nonblocking_pair() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (server, peer) = listener.accept().unwrap();
        assert!(peer.ip().is_loopback());
        // Inject a platform that inherits the listener's mode on accept.
        server.set_nonblocking(true).unwrap();
        (server, client)
    }

    #[test]
    fn accepted_nonblocking_stream_waits_for_an_ordinary_delayed_get() {
        for protocol in ["HTTP/1.0", "HTTP/1.1"] {
            let (mut server, mut client) = accepted_nonblocking_pair();
            let (ready, about_to_read) = std::sync::mpsc::sync_channel(0);
            let reader = thread::spawn(move || {
                ready.send(()).unwrap();
                let route = request_line(&mut server).unwrap();
                reply(&mut server, route).unwrap();
                server.shutdown(Shutdown::Write).unwrap();
                // Retain the half-closed socket, as the fixture does.
                (route, server)
            });
            about_to_read.recv_timeout(Duration::from_secs(2)).unwrap();
            // Give the reader a chance to reach the ordinary wait for bytes.
            thread::sleep(Duration::from_millis(80));
            client
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            write!(client, "GET {FIRST_PATH} {protocol}\r\n").unwrap();
            let mut output = String::new();
            client.read_to_string(&mut output).unwrap();
            let (route, _held_server) = reader.join().unwrap();
            assert_eq!(route, Route::First);
            assert!(output.starts_with("HTTP/1.1 200 OK\r\n"));
            assert!(output.contains(FIRST_TITLE));
        }
    }

    #[test]
    fn accepted_nonblocking_idle_stream_is_still_bounded() {
        let (mut server, client) = accepted_nonblocking_pair();
        let (send, result) = std::sync::mpsc::sync_channel(1);
        let reader = thread::spawn(move || {
            let start = Instant::now();
            let route = request_line(&mut server);
            let _ = send.send((route, start.elapsed()));
        });
        let outcome = result.recv_timeout(Duration::from_secs(3));
        // Even if the production timeout regresses, release the reader
        // before asserting so the test cannot leave a blocked connection.
        drop(client);
        reader.join().unwrap();
        let (route, elapsed) = outcome.expect("idle connection exceeded the bounded wait");
        assert_eq!(route.unwrap(), Route::Other);
        assert!(elapsed >= IO_BUDGET.saturating_sub(Duration::from_millis(150)));
    }

    #[test]
    fn single_owned_loopback_serves_two_fixed_pages() {
        let fixture = Fixture::start().unwrap();
        let scope = Scope::new(fixture.port());
        assert_eq!(scope.route(&scope.first), Route::First);
        assert!(!fixture.witness().first_get_seen.load(SeqCst));
        for (path, title) in [(FIRST_PATH, FIRST_TITLE), (NEXT_PATH, NEXT_TITLE)] {
            let mut client = TcpStream::connect((Ipv4Addr::LOCALHOST, fixture.port())).unwrap();
            client
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            write!(client, "GET {path} HTTP/1.1\r\n").unwrap();
            let mut output = String::new();
            client.read_to_string(&mut output).unwrap();
            assert!(output.starts_with("HTTP/1.1 200 OK\r\n"));
            assert!(output.contains(title));
            assert!(output.contains("Content-Security-Policy: default-src 'none'"));
        }
        let seen = fixture.witness();
        assert!(seen.first_get_seen.load(SeqCst));
        assert!(seen.first_served.load(SeqCst) && seen.next_served.load(SeqCst));
        assert!(!seen.denied_seen.load(SeqCst) && !seen.failed.load(SeqCst));
    }
}
