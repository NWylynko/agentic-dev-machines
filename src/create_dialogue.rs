//! Interactive `adm create` (TASK-255): in a terminal, and without
//! `--no-attach`, a create asks for what its flags left out (name, repository,
//! harness, model, image), each with its default; Enter takes the default.
//! The image question offers the release image, then the images workspaces of
//! the same role used most recently (live or deleted), so nobody keeps image
//! names elsewhere. A pipe, or `--no-attach`, never asks.

use crate::{Cli, claude_agents, settings, setup, workspaces};
use anyhow::{Context, Result, bail};
use std::io::{BufRead, Write};

/// How many recent images the image question offers after the release image.
const RECENT_IMAGES: usize = 5;

/// Fills `options` from a person's answers, asking only for what the command
/// line didn't give.
pub fn ask_missing(cli: &Cli, options: &mut workspaces::CreateOptions) -> Result<()> {
    let given = |id: &str| options.given.iter().any(|given| given == id);
    if options.name.is_empty() {
        options.name = ask_name()?;
    }
    if options.role == "coding" && !given("repo") && !given("new_repo") && !given("no_repositories")
    {
        options.repo = ask_repository(cli)?;
    }
    if options.harness.is_none() {
        options.harness = Some(ask_harness(cli, &options.role)?);
    }
    // Only Pi takes a Pi model: not Claude, nor a workspace with no agent.
    if !matches!(
        options.harness.as_deref(),
        Some(claude_agents::CLAUDE_HARNESS | claude_agents::NO_AGENT_HARNESS)
    ) && !given("model")
    {
        options.model = ask_model(options.model.as_deref())?;
    }
    if !given("image") {
        options.image = ask_image(cli, &options.role, &options.image)?;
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

fn ask_name() -> Result<String> {
    loop {
        let name = ask("Name for the new agent? ")?;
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

fn ask_model(default: Option<&str>) -> Result<Option<String>> {
    let shown = default.map_or("the installation's default".to_owned(), str::to_owned);
    loop {
        let answer = ask(&format!("Model? (PROVIDER/MODEL_ID, Enter for {shown}) "))?;
        if answer.is_empty() {
            return Ok(default.map(str::to_owned));
        }
        match setup::validate_model(&answer) {
            Ok(()) => return Ok(Some(answer)),
            Err(error) => println!("  {error:#}"),
        }
    }
}

fn ask_image(cli: &Cli, role: &str, default: &str) -> Result<String> {
    let recent = recent_images(&cli.workspaces(true)?, role, default, workspaces::now());
    let mut choices = vec![format!("{default} (release image, default)")];
    choices.extend(
        recent
            .iter()
            .map(|image| format!("{} ({})", image.image, image.used)),
    );
    choices.push("another: type an image".to_owned());
    let picked = pick("Image?", &choices)?;
    Ok(if picked == 0 {
        default.to_owned()
    } else if let Some(image) = recent.get(picked - 1) {
        image.image.clone()
    } else {
        loop {
            let image = ask("Image name? ")?;
            if !image.is_empty() {
                break image;
            }
        }
    })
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
