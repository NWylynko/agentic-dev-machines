//! Bearer tokens the lifecycle checks, by their SHA-256 (ADM-166).
//!
//! Comparing a secret with `==` stops at the first byte that differs, so how
//! long it takes says how much of a guess was right. Every token the lifecycle
//! compares or looks up goes through this digest instead: it has one length,
//! whatever the token's, and a guess that is nearly right digests to something
//! unrelated.

use subtle::ConstantTimeEq;

/// Ordered, so that it can key a map of tokens.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct TokenDigest([u8; 32]);

impl TokenDigest {
    pub(crate) fn of(token: &str) -> Self {
        Self(
            ring::digest::digest(&ring::digest::SHA256, token.as_bytes())
                .as_ref()
                .try_into()
                .expect("SHA-256 digest is 32 bytes"),
        )
    }

    /// To keep it, and look it up, in the database.
    pub(crate) fn hex(&self) -> String {
        hex(&self.0)
    }

    /// Whether `token` is this one, in the same time whatever it holds.
    pub(crate) fn is_of(&self, token: &str) -> bool {
        self.0.ct_eq(&Self::of(token).0).into()
    }
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_whole_token_matches() {
        let digest = TokenDigest::of("made-up-token");
        assert!(digest.is_of("made-up-token"));
        for other in ["", "made-up-toke", "made-up-tokem", "made-up-token "] {
            assert!(!digest.is_of(other), "{other:?}");
        }
    }

    /// The operands of every `==` and `!=` in `source` that name a token.
    fn compared_tokens(source: &str) -> Vec<String> {
        let is_name = |c: char| c.is_ascii_alphanumeric() || c == '_';
        source
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .flat_map(|line| {
                line.match_indices("==")
                    .chain(line.match_indices("!="))
                    .flat_map(move |(at, operator)| {
                        // `Some(token)`, `&token` and `token.trim()` are the token too.
                        let left = line[..at]
                            .rsplit(&['&', '|', '!', ';', '{', ','][..])
                            .next();
                        let right = line[at + operator.len()..]
                            .split(&['|', ';', '{', ',', '='][..])
                            .find(|part| !part.trim().is_empty());
                        [left, right]
                    })
                    .flatten()
                    .collect::<Vec<_>>()
            })
            // A string that only spells the word is not a token.
            .filter(|operand| !operand.trim().starts_with('"'))
            .flat_map(|operand| operand.split(move |c| !is_name(c)).collect::<Vec<_>>())
            .map(str::to_ascii_lowercase)
            .filter(|name| {
                ["token", "bearer", "authorization"]
                    .iter()
                    .any(|secret| name.ends_with(secret))
                    && !name.ends_with("fencing_token")
            })
            .collect()
    }

    #[test]
    fn the_lifecycle_never_compares_a_token_itself() {
        for (file, source) in [
            ("lifecycle.rs", include_str!("lifecycle.rs")),
            ("lifecycle_http.rs", include_str!("lifecycle_http.rs")),
            ("lifecycle_routes.rs", include_str!("lifecycle_routes.rs")),
            (
                "provider_auth_routes.rs",
                include_str!("provider_auth_routes.rs"),
            ),
            ("manager_messages.rs", include_str!("manager_messages.rs")),
            ("bot_keys.rs", include_str!("bot_keys.rs")),
            ("bot_maker.rs", include_str!("bot_maker.rs")),
            ("workspace_power.rs", include_str!("workspace_power.rs")),
        ] {
            assert_eq!(
                compared_tokens(source),
                Vec::<String>::new(),
                "{file} compares a token with == or !=; use TokenDigest::is_of"
            );
        }
    }

    #[test]
    fn the_guard_sees_a_compared_token() {
        for compared in [
            r#"let operator = authorization == format!("Bearer {token}");"#,
            "if token == expected {",
            "if expected != &token {",
            "ensure!(Some(bearer) == known);",
            "let same = presented.trim() == self.operator_token.as_str();",
        ] {
            assert_ne!(
                compared_tokens(compared),
                Vec::<String>::new(),
                "{compared}"
            );
        }
        for fine in [
            "current.1 == fencing_token,",
            r#"method == "GET" && path == "/v1/runtime/repos/token""#,
            "// token == expected",
        ] {
            assert_eq!(compared_tokens(fine), Vec::<String>::new(), "{fine}");
        }
    }
}
