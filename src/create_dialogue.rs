//! Interactive `adm create` (TASK-255): in a terminal, and without
//! `--no-attach`, a create asks for what its flags left out (name, repository,
//! harness, model, image), each with its default; Enter takes the default.
//! The image question offers the release image, then the images workspaces of
//! the same role used most recently (live or deleted), so nobody keeps image
//! names elsewhere. A pipe, or `--no-attach`, never asks.

use crate::{Cli, claude_agents, models, settings, workspaces};
use anyhow::{Context, Result, bail};
use std::io::{BufRead, Write};

/// How many recent images the image question offers after the release image.
const RECENT_IMAGES: usize = 5;

/// Fills `options` from a person's answers, asking only for what the command
/// line didn't give.
pub fn ask_missing(cli: &Cli, options: &mut workspaces::CreateOptions) -> Result<()> {
    // What a template sets isn't asked either (ADM-84).
    let decided: Vec<String> = [&options.given[..], &options.from_template].concat();
    let given = |id: &str| decided.iter().any(|given| given == id);
    if options.name.is_empty() {
        options.name = ask_name(cli)?;
    }
    if options.role == "coding" && !given("repo") && !given("new_repo") && !given("no_repositories")
    {
        options.repo = ask_repository(cli)?;
    }
    if options.harness.is_none() {
        options.harness = Some(ask_harness(cli, &options.role)?);
    }
    // Each harness is offered its own default model (TASK-255); a workspace
    // with no agent takes none.
    let harness = options.harness.clone().unwrap_or_else(|| "pi".to_owned());
    if harness != claude_agents::NO_AGENT_HARNESS && !given("model") {
        options.model = ask_model(cli, &harness)?;
    }
    if !given("image") {
        let own = own_image(cli, options.selected_repo())?;
        if let Some(image) = ask_image(cli, &options.role, &options.image, own.as_deref())? {
            options.image = image;
            options.given.push("image".to_owned());
        }
    }
    Ok(())
}

fn ask(question: &str) -> Result<String> {
    print!("{question}");
    std::io::stdout().flush()?;
    let mut answer = String::new();
    if std::io::stdin().lock().read_line(&mut answer)? == 0 {
        bail!("no answer to {:?}; nothing was created", question.trim());
    }
    Ok(answer.trim().to_owned())
}

fn ask_name(cli: &Cli) -> Result<String> {
    let default = crate::auto_name::generate(cli)?;
    loop {
        let name = ask(&format!("Name for the new agent? (Enter for {default}) "))?;
        if name.is_empty() {
            return Ok(default);
        }
        match workspaces::validate_name(&name) {
            Ok(()) => return Ok(name),
            Err(error) => println!("  {error:#}"),
        }
    }
}

/// One numbered list; the first choice is the default. Returns the index.
fn pick(question: &str, choices: &[String]) -> Result<usize> {
    for (index, choice) in choices.iter().enumerate() {
        println!("  {}. {choice}", index + 1);
    }
    loop {
        let answer = ask(&format!("{question} (number, Enter for the default) "))?;
        if answer.is_empty() {
            return Ok(0);
        }
        match answer.parse::<usize>() {
            Ok(number) if (1..=choices.len()).contains(&number) => return Ok(number - 1),
            _ => println!("  pick a number from 1 to {}", choices.len()),
        }
    }
}

fn ask_repository(cli: &Cli) -> Result<Option<String>> {
    let registry = cli
        .request_lifecycle("GET", "/v1/repos/registry", None)
        .context("read the registered repositories (adm repos list)")?;
    let repositories: Vec<String> = registry["repositories"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|repository| repository["repo"].as_str().map(str::to_owned))
        .collect();
    let mut choices =
        vec!["none: every registered repository stays under /repos (default)".to_owned()];
    choices.extend(repositories.iter().cloned());
    choices.push("another: type OWNER/REPO".to_owned());
    let picked = pick("Repository to check out?", &choices)?;
    Ok(if picked == 0 {
        None
    } else if let Some(repository) = repositories.get(picked - 1) {
        Some(repository.clone())
    } else {
        Some(ask("OWNER/REPO? ")?).filter(|repository| !repository.is_empty())
    })
}

/// A coding workspace may have no agent (`none`, TASK-268); a bot is one.
fn ask_harness(cli: &Cli, role: &str) -> Result<String> {
    let default = settings::default_harness(cli)?;
    let offered: &[&str] = if role == "coding" {
        &[
            "pi",
            claude_agents::CLAUDE_HARNESS,
            claude_agents::AGY_HARNESS,
            claude_agents::NO_AGENT_HARNESS,
        ]
    } else {
        &["pi", claude_agents::CLAUDE_HARNESS]
    };
    let mut harnesses = Vec::new();
    if offered.contains(&default.as_str()) {
        harnesses.push(default.clone());
    }
    harnesses.extend(
        offered
            .iter()
            .copied()
            .filter(|harness| *harness != default)
            .map(str::to_owned),
    );
    let choices: Vec<String> = harnesses
        .iter()
        .map(|harness| {
            if *harness == default {
                format!("{harness} (default-harness, default)")
            } else {
                harness.clone()
            }
        })
        .collect();
    Ok(harnesses[pick("Harness?", &choices)?].clone())
}

/// Enter leaves the model to admission, which fills the harness's default.
fn ask_model(cli: &Cli, harness: &str) -> Result<Option<String>> {
    let (key, form) = match harness {
        claude_agents::CLAUDE_HARNESS => (
            models::DEFAULT_MODEL_CLAUDE,
            "opus, sonnet, haiku or a claude-* id",
        ),
        claude_agents::AGY_HARNESS => (models::DEFAULT_MODEL_AGY, "a gemini-* or claude-* id"),
        _ => (models::DEFAULT_MODEL_PI, "PROVIDER/MODEL_ID"),
    };
    let default = match settings::client_value(cli, key)? {
        Some(model) => format!("{model}, the {key}"),
        None => format!("none: {key} is not set"),
    };
    loop {
        let answer = ask(&format!("Model? ({form}, Enter for {default}) "))?;
        if answer.is_empty() {
            return Ok(None);
        }
        match models::setting_value(key, &answer) {
            Ok(_) => return Ok(Some(answer)),
            Err(error) => println!("  {error:#}"),
        }
    }
}

/// The image repository `repo` may name its agents' image in (ADM-303).
fn own_image(cli: &Cli, repo: Option<&String>) -> Result<Option<String>> {
    let Some(repo) = repo else {
        return Ok(None);
    };
    let registry = cli.request_lifecycle("GET", "/v1/repos/registry", None)?;
    Ok(registry["repositories"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|entry| {
            entry["repo"]
                .as_str()
                .is_some_and(|name| name.eq_ignore_ascii_case(repo))
        })
        .find_map(|entry| entry["devImage"].as_str().map(str::to_owned)))
}

/// None for the default, which admission fills in: the image the repository
/// names (`own`), or the release's.
fn ask_image(cli: &Cli, role: &str, release: &str, own: Option<&str>) -> Result<Option<String>> {
    let recent = recent_images(&cli.workspaces(true)?, role, release, workspaces::now());
    let mut choices = match own {
        Some(own) => vec![
            format!("{own}, the build the repository's .dev-image names (default)"),
            format!("{release} (release image)"),
        ],
        None => vec![format!("{release} (release image, default)")],
    };
    let first_recent = choices.len();
    choices.extend(
        recent
            .iter()
            .map(|image| format!("{} ({})", image.image, image.used)),
    );
    choices.push("another: type an image".to_owned());
    let picked = pick("Image?", &choices)?;
    if picked == 0 {
        return Ok(None);
    }
    if picked < first_recent {
        return Ok(Some(release.to_owned()));
    }
    if let Some(image) = recent.get(picked - first_recent) {
        return Ok(Some(image.image.clone()));
    }
    loop {
        let image = ask("Image name? ")?;
        if !image.is_empty() {
            return Ok(Some(image));
        }
    }
}

#[derive(Debug, PartialEq)]
struct RecentImage {
    image: String,
    used: String,
}

/// The distinct images of `role`'s workspaces, newest workspace first (the
/// lifecycle lists them in creation order), without the default, at most
/// `RECENT_IMAGES`. An image a live workspace runs is in use; otherwise it
/// says when its newest workspace was created.
fn recent_images(
    workspaces: &[workspaces::Workspace],
    role: &str,
    default: &str,
    now: u64,
) -> Vec<RecentImage> {
    let mut recent: Vec<RecentImage> = Vec::new();
    for workspace in workspaces.iter().rev() {
        if recent.len() == RECENT_IMAGES {
            break;
        }
        if workspace.role != role
            || workspace.image == default
            || recent.iter().any(|seen| seen.image == workspace.image)
        {
            continue;
        }
        let live = workspaces.iter().any(|other| {
            other.role == role && other.image == workspace.image && other.phase != "deleted"
        });
        recent.push(RecentImage {
            image: workspace.image.clone(),
            used: if live {
                "in use".to_owned()
            } else {
                format!(
                    "last created {}",
                    ago(now.saturating_sub(workspace.created_at))
                )
            },
        });
    }
    recent
}

fn ago(seconds: u64) -> String {
    match seconds {
        0..60 => "just now".to_owned(),
        60..3600 => format!("{} min ago", seconds / 60),
        3600..86400 => format!("{} h ago", seconds / 3600),
        _ => format!("{} days ago", seconds / 86400),
    }
}

#[cfg(test)]
mod tests {
    use super::ago;

    #[test]
    fn ages_read_as_minutes_hours_or_days() {
        assert_eq!(ago(5), "just now");
        assert_eq!(ago(125), "2 min ago");
        assert_eq!(ago(3 * 3600 + 10), "3 h ago");
        assert_eq!(ago(9 * 86400), "9 days ago");
    }
}
