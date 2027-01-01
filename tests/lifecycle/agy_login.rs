//! ADM-393 (piece 5a): workspaces can never obtain the installation's `agy`
//! Google login through any lifecycle route.

use super::*;

const RELEASE: &str = "v9.9.9";

fn stub_provider_auth(first_line: &str, body: &[u8]) -> (&'static str, String) {
    let asked = first_line.trim_end_matches(" HTTP/1.1");
    match asked {
        "GET /v1/provider-auth/providers" => (
            "200 OK",
            json!([
                {"provider": "claude", "status": "authenticated"},
                {"provider": "openai", "status": "authenticated"},
                {"provider": "agy", "status": "authenticated"},
            ])
            .to_string(),
        ),
        "POST /v1/provider-auth/catalog" => (
            "200 OK",
            json!({
                "openai": {"models": ["gpt-5"], "allModels": ["gpt-5"]},
                "agy": {"auth": {"type": "oauth"}, "models": [], "allModels": []},
            })
            .to_string(),
        ),
        "POST /v1/provider-auth/resolve" => {
            let parsed: Value = serde_json::from_slice(body).unwrap_or_default();
            (
                "200 OK",
                json!({"auth": {"apiKey": format!("token-for-{}", parsed["provider"].as_str().unwrap_or("none"))}})
                    .to_string(),
            )
        }
        "POST /v1/runtime/claude/credentials" => (
            "200 OK",
            json!({"accessToken": "claude-only-access"}).to_string(),
        ),
        _ => contract::authority(first_line, body),
    }
}

#[test]
fn workspaces_cannot_resolve_or_catalog_agy_or_reach_access_token_route() {
    let authority = format!("http://127.0.0.1:{}", contract::serve(stub_provider_auth));
    let fixture = start_maintenance_fixture_with_env(
        Some(RELEASE),
        &[
            ("ADM_PROVIDER_AUTH_URL", &authority),
            ("ADM_CODE_IMAGE", "ghcr.io/example/adm-code:v9.9.9"),
        ],
    );

    let coding = fixture.ready_workspace(workspace_spec("builder"));
    let bot = fixture.bot("boss");
    let mut no_control_pi = workspace_spec("reader");
    no_control_pi["role"] = "bot".into();
    no_control_pi["no_control"] = true.into();
    let reader = fixture.ready_workspace(no_control_pi);
    let mut no_control_claude = workspace_spec("claude-reader");
    no_control_claude["role"] = "bot".into();
    no_control_claude["harness"] = "claude".into();
    no_control_claude["no_control"] = true.into();
    let claude_reader = fixture.ready_workspace(no_control_claude);

    for (label, workspace, expect_openai_allowed) in [
        ("coding", &coding, true),
        ("bot", &bot, true),
        ("no-control-pi", &reader, true),
        ("no-control-claude", &claude_reader, false),
    ] {
        let token = fixture.leased_pod_token(workspace);

        // /v1/provider-auth/resolve refuses agy for every workspace, including Pi.
        let (status, answer) = fixture.with_token(
            &token,
            "POST",
            "/v1/provider-auth/resolve",
            &json!({"provider": "agy"}),
        );
        assert_eq!(status, 403, "{label}: {answer}");
        assert!(
            !answer.to_string().contains("token-for-agy"),
            "{label}: {answer}"
        );

        // Normal Pi providers still resolve when permitted.
        let (status, answer) = fixture.with_token(
            &token,
            "POST",
            "/v1/provider-auth/resolve",
            &json!({"provider": "openai"}),
        );
        assert_eq!(
            status,
            if expect_openai_allowed { 200 } else { 403 },
            "{label}: {answer}"
        );

        // /v1/provider-auth/catalog omits agy even if provider-auth returned it.
        let (status, catalog) =
            fixture.with_token(&token, "POST", "/v1/provider-auth/catalog", &json!({}));
        assert_eq!(status, 200, "{label}: {catalog}");
        assert!(catalog.get("agy").is_none(), "{label}: {catalog}");
        assert!(catalog.get("openai").is_some(), "{label}: {catalog}");

        // No lifecycle route exists for /v1/agy/access-token (Pods get 401; operator gets 404).
        let (status, answer) =
            fixture.with_token(&token, "POST", "/v1/agy/access-token", &json!({}));
        assert_eq!(status, 401, "{label}: {answer}");
    }

    let (status, answer) = fixture.admin("POST", "/v1/agy/access-token", Some(&json!({})));
    assert_eq!(status, 404, "operator: {answer}");
}
