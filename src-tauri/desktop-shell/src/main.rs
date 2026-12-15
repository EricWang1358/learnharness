#![forbid(unsafe_code)]

fn main() {
    match learnharness_dsh_desktop_shell::run() {
        Ok(code) => std::process::exit(code),
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(2);
        }
    }
}
