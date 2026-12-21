use std::collections::HashSet;
use std::ffi::OsString;
use std::sync::{Mutex, OnceLock};

const CURRENT_PREFIX: &str = "THURCAST_";
const LEGACY_PREFIX: &str = "ASSETSMITH_";

static WARNED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn read(
    get: impl Fn(&str) -> Option<OsString>,
    suffix: &str,
    warned: &mut HashSet<String>,
    warn: &mut impl FnMut(String),
) -> Option<OsString> {
    let current = format!("{CURRENT_PREFIX}{suffix}");
    if let Some(value) = get(&current).filter(|value| !value.is_empty()) {
        return Some(value);
    }
    let legacy = format!("{LEGACY_PREFIX}{suffix}");
    let value = get(&legacy).filter(|value| !value.is_empty())?;
    if warned.insert(legacy.clone()) {
        warn(format!("{legacy} is deprecated, use {current}"));
    }
    Some(value)
}

pub fn env_var(suffix: &str) -> Option<OsString> {
    let mut warned = WARNED.get_or_init(Default::default).lock().ok()?;
    read(
        |name| std::env::var_os(name),
        suffix,
        &mut *warned,
        &mut |message| eprintln!("thurcast: {message}"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lookup(pairs: &'static [(&'static str, &'static str)]) -> impl Fn(&str) -> Option<OsString> {
        move |name| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| OsString::from(value))
        }
    }

    #[test]
    fn the_new_variable_wins_and_says_nothing() {
        let mut messages = Vec::new();
        let value = read(
            lookup(&[("THURCAST_HOME", "new"), ("ASSETSMITH_HOME", "old")]),
            "HOME",
            &mut HashSet::new(),
            &mut |message| messages.push(message),
        );
        assert_eq!(value, Some(OsString::from("new")));
        assert!(messages.is_empty());
    }

    #[test]
    fn the_old_variable_is_the_fallback_and_warns_once() {
        let mut messages = Vec::new();
        let mut warned = HashSet::new();
        let mut get = || {
            read(
                lookup(&[("ASSETSMITH_NODE", "old")]),
                "NODE",
                &mut warned,
                &mut |message| messages.push(message),
            )
        };
        assert_eq!(get(), Some(OsString::from("old")));
        assert_eq!(get(), Some(OsString::from("old")));
        assert_eq!(
            messages,
            vec!["ASSETSMITH_NODE is deprecated, use THURCAST_NODE".to_string()]
        );
    }

    #[test]
    fn neither_variable_gives_nothing() {
        assert_eq!(
            read(lookup(&[]), "NODE", &mut HashSet::new(), &mut |_| {}),
            None
        );
    }
}
