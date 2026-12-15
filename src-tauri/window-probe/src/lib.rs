#![forbid(unsafe_code)]

// The no-native build runs the fixture and policy tests without opening a
// window. The native binary uses these same modules, with no alternate path.
#[cfg(test)]
mod evidence;
#[cfg(test)]
mod fixture;
#[cfg(test)]
mod policy;
