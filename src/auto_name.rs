//! Names for agents created without one (ADM-86): `auto-ADJECTIVE-NOUN`, such
//! as `auto-happy-cookie`, until `adm rename` gives them a real one.

use anyhow::{Context, Result};
use std::collections::HashSet;

const ADJECTIVES: [&str; 48] = [
    "amber", "bold", "brave", "breezy", "bright", "bubbly", "calm", "cheery", "clever", "cosy",
    "crisp", "curious", "dapper", "eager", "fancy", "fluffy", "fuzzy", "gentle", "giddy", "golden",
    "happy", "honest", "humble", "jolly", "keen", "kind", "lively", "lucky", "mellow", "merry",
    "mighty", "nimble", "patient", "perky", "plucky", "polite", "proud", "quick", "quiet", "rosy",
    "shiny", "silver", "snappy", "sunny", "swift", "tidy", "witty", "zesty",
];

const NOUNS: [&str; 48] = [
    "acorn", "badger", "bagel", "beacon", "biscuit", "breeze", "button", "canyon", "cloud",
    "comet", "cookie", "cricket", "dolphin", "ember", "falcon", "fern", "forest", "gecko",
    "harbor", "hazel", "kettle", "kite", "lantern", "lemon", "maple", "meadow", "muffin", "noodle",
    "otter", "panda", "pebble", "penguin", "pepper", "pickle", "puffin", "pumpkin", "rabbit",
    "river", "robin", "rocket", "sparrow", "teapot", "tiger", "tulip", "turnip", "waffle",
    "walnut", "willow",
];

/// The name number `start`, or the next one after it that isn't in `taken`.
fn pick(start: usize, taken: &HashSet<&str>) -> Option<String> {
    let count = ADJECTIVES.len() * NOUNS.len();
    (0..count)
        .map(|step| (start + step) % count)
        .map(|at| {
            format!(
                "auto-{}-{}",
                ADJECTIVES[at / NOUNS.len()],
                NOUNS[at % NOUNS.len()]
            )
        })
        .find(|name| !taken.contains(name.as_str()))
}

/// A name no active workspace has.
pub fn generate(cli: &crate::Cli) -> Result<String> {
    let workspaces = cli.workspaces(false)?;
    let taken = workspaces
        .iter()
        .map(|workspace| workspace.name.as_str())
        .collect();
    let start = (uuid::Uuid::new_v4().as_u128() % 1_000_003) as usize;
    pick(start, &taken).context("every generated name is taken; give one: adm create NAME")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_generated_name_is_valid_and_a_taken_one_is_skipped() {
        let mut names = HashSet::new();
        for start in 0..ADJECTIVES.len() * NOUNS.len() {
            let name = pick(start, &HashSet::new()).unwrap();
            crate::workspaces::validate_name(&name).unwrap();
            assert!(names.insert(name));
        }
        let last = names.len() - 1;
        let (first, second, end) = (
            pick(0, &HashSet::new()).unwrap(),
            pick(1, &HashSet::new()).unwrap(),
            pick(last, &HashSet::new()).unwrap(),
        );
        assert_eq!(pick(0, &HashSet::from([first.as_str()])), Some(second));
        // The last one wraps around to the first.
        assert_eq!(pick(last, &HashSet::from([end.as_str()])), Some(first));
        assert_eq!(pick(0, &names.iter().map(String::as_str).collect()), None);
    }
}
