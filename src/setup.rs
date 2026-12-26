use crate::{Cli, storage_classes::Storage};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, IsTerminal, Write},
    path::PathBuf,
};

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub storage_class: Option<String>,
    /// The default model `adm setup` used to ask for. Each harness's default
    /// model is an installation setting now (TASK-255, `adm settings`), so it
    /// is read from older config files and dropped on the next save.
    #[serde(rename = "model", default, skip_serializing)]
    _retired_model: Option<serde::de::IgnoredAny>,
    /// The timezone `adm setup` used to ask for, now the installation setting
    /// `default-timezone` (ADM-153), dropped the same way.
    #[serde(rename = "timezone", default, skip_serializing)]
    _retired_timezone: Option<serde::de::IgnoredAny>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lifecycle: Option<LifecycleConfig>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LifecycleConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default)]
    pub forward: bool,
    pub namespace: String,
    pub kubectl: String,
    pub kubeconfig: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_file: Option<PathBuf>,
}

fn config_home() -> Result<PathBuf> {
    let path = match std::env::var_os("XDG_CONFIG_HOME").filter(|value| !value.is_empty()) {
        Some(path) => PathBuf::from(path),
        None => home()?.join(".config"),
    };
    ensure!(
        path.is_absolute(),
        "XDG_CONFIG_HOME must be an absolute path"
    );
    Ok(path)
}

fn home() -> Result<PathBuf> {
    let path = PathBuf::from(std::env::var_os("HOME").context("HOME must be set")?);
    ensure!(path.is_absolute(), "HOME must be an absolute path");
    Ok(path)
}

fn validate_value(value: &str, field: &str) -> Result<()> {
    ensure!(
        !value.is_empty() && !value.chars().any(char::is_whitespace),
        "{field} must be nonempty and contain no whitespace"
    );
    Ok(())
}

/// Every zone name of the workspace images' tzdata, aliases included, one per
/// line. In the program, so that a Mac, Linux and the lifecycle container give
/// the same answer. The image smoke test fails on a name an image doesn't have;
/// a zone that is new in tzdata is added here by hand.
const TIMEZONES: &str = include_str!("timezones.txt");

/// An IANA zone name such as America/Toronto or UTC. For any other name glibc
/// silently uses UTC, so a made-up one is refused here (ADM-153).
pub fn validate_timezone(timezone: &str) -> Result<()> {
    ensure!(
        TIMEZONES.lines().any(|known| known == timezone),
        "there is no timezone {timezone:?}: give an IANA zone name such as America/Toronto or UTC, with its capital letters"
    );
    Ok(())
}

/// This machine's IANA timezone: TZ when it names a zone, else the zone
/// /etc/localtime links to (Linux and macOS).
pub fn local_timezone() -> Option<String> {
    let from_env = std::env::var("TZ")
        .ok()
        .map(|tz| tz.trim_start_matches(':').to_owned());
    let from_link = || {
        let target = fs::read_link("/etc/localtime").ok()?;
        let target = target.to_str()?;
        Some(target.split_once("zoneinfo/")?.1.to_owned())
    };
    from_env
        .filter(|tz| validate_timezone(tz).is_ok())
        .or_else(from_link)
        .filter(|tz| validate_timezone(tz).is_ok())
}

impl Config {
    fn validate(&self) -> Result<()> {
        if let Some(image) = &self.image {
            validate_value(image, "image")?;
        }
        if let Some(image) = &self.bot_image {
            validate_value(image, "botImage")?;
        }
        if let Some(storage_class) = &self.storage_class {
            validate_value(storage_class, "storageClass")?;
        }
        Ok(())
    }
}

pub fn read_config() -> Result<Config> {
    let path = config_home()?.join("adm/config.json");
    let contents = match fs::read(&path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Config::default()),
        Err(error) => return Err(error).with_context(|| format!("read {}", path.display())),
    };
    let config: Config =
        serde_json::from_slice(&contents).with_context(|| format!("parse {}", path.display()))?;
    config
        .validate()
        .with_context(|| format!("invalid {}", path.display()))?;
    Ok(config)
}

pub fn default_image(cli: &Cli) -> Result<String> {
    default_role_image(cli, "CODE_IMAGE")
}

/// The image a create for `role` runs when nothing names one.
pub fn create_image(cli: &Cli, config: &Config, role: &str) -> Result<String> {
    let (configured, file) = if role == "bot" {
        (&config.bot_image, "BOT_IMAGE")
    } else {
        (&config.image, "CODE_IMAGE")
    };
    match configured {
        Some(image) => Ok(image.clone()),
        None => default_role_image(cli, file),
    }
}

pub fn default_role_image(cli: &Cli, filename: &str) -> Result<String> {
    let path = cli.project_dir.join(filename);
    match fs::read_to_string(&path) {
        Ok(image) => {
            let image = image.trim();
            validate_value(image, "release image")?;
            Ok(image.to_owned())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let role = match filename {
                "CONTROL_IMAGE" => "adm-control",
                "REPOSITORIES_IMAGE" => "adm-repositories",
                "WORKSPACE_IMAGE" => "adm-workspace",
                "BOT_IMAGE" => "adm-bot",
                _ => "adm-code",
            };
            Ok(format!(
                "ghcr.io/nwylynko/agentic-dev-machines/{role}:latest"
            ))
        }
        Err(error) => Err(error).with_context(|| format!("read {}", path.display())),
    }
}

fn prompt(label: &str, default: &str) -> Result<String> {
    print!("{label} [{default}]: ");
    io::stdout().flush()?;
    let mut answer = String::new();
    ensure!(
        io::stdin().read_line(&mut answer)? != 0,
        "setup input ended; rerun adm setup in a terminal"
    );
    let answer = answer.trim();
    Ok(if answer.is_empty() { default } else { answer }.to_owned())
}

pub fn save_config(config: &Config) -> Result<PathBuf> {
    let path = config_home()?.join("adm/config.json");
    fs::create_dir_all(path.parent().expect("config parent"))?;
    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)?;
    serde_json::to_writer_pretty(&mut file, config)?;
    writeln!(file)?;
    file.sync_all()?;
    fs::rename(&temporary, &path).with_context(|| format!("save {}", path.display()))?;
    Ok(path)
}

pub fn run(cli: &Cli, options: &crate::storage_classes::StorageOptions) -> Result<()> {
    let mut config = read_config()?;
    println!("ADM setup. Kubernetes access and storage must already be configured.");
    let image = match &config.image {
        Some(image) => image.clone(),
        None => default_image(cli)?,
    };
    config.image = Some(prompt("Coding workspace image", &image)?);
    let bot_image = match &config.bot_image {
        Some(image) => image.clone(),
        None => default_role_image(cli, "BOT_IMAGE")?,
    };
    config.bot_image = Some(prompt("Bot workspace image", &bot_image)?);
    config.storage_class = Some(prompt(
        "StorageClass",
        config.storage_class.as_deref().unwrap_or("adm-replicated"),
    )?);
    config.validate()?;
    let install = prompt(
        "Install/update the cluster controller and verify client access? (yes/no)",
        "yes",
    )?;
    let mut timezone_unset = false;
    let connected = match install.to_ascii_lowercase().as_str() {
        "yes" | "y" => {
            let mut connection = cli.clone_for_lifecycle();
            connection.kubeconfig = Some(cli.kubeconfig_reference()?);
            let kubectl = PathBuf::from(&connection.kubectl);
            if kubectl.is_relative() && kubectl.components().count() > 1 {
                connection.kubectl = std::env::current_dir()?
                    .join(kubectl)
                    .to_string_lossy()
                    .into_owned();
            }
            if let Some(path) = &mut connection.lifecycle_token_file
                && path.is_relative()
            {
                *path = std::env::current_dir()?.join(&*path);
            }
            crate::setup_connection::preflight(&connection)?;
            crate::helm_install::refuse_if_helm_owns(
                &connection,
                "To use it from this computer, run adm connect; to change it, change the chart's values",
            )?;
            let mut storage_class = config
                .storage_class
                .clone()
                .expect("configured storage class");
            let without_longhorn = crate::cluster_requirements::before_setup(
                &connection,
                &storage_class,
                options.without_longhorn || io::stdin().is_terminal(),
            )?;
            ensure!(
                without_longhorn || !options.without_longhorn,
                "this cluster has Longhorn, and ADM uses it; run adm setup without --without-longhorn. Nothing was changed"
            );
            crate::workspace_egress::before_setup(&connection)?;
            let storage = if without_longhorn {
                let copies = crate::storage_classes::choose(&connection, options, &storage_class)?;
                storage_class = crate::longhorn_storage::REPLICATED_STORAGE_CLASS.to_owned();
                config.storage_class = Some(storage_class.clone());
                Storage::Copies(copies)
            } else {
                Storage::Longhorn
            };
            let control_image = default_role_image(cli, "CONTROL_IMAGE")?;
            let images = crate::controller_rollout::pull_first(&connection, &control_image)?;
            crate::setup_control_plane::install(
                &connection,
                &control_image,
                &storage_class,
                &storage,
            )?;
            drop(images);
            // Kept until every request below is done: dropping it closes the
            // port-forward.
            let forward = if connection.lifecycle_url_explicit {
                None
            } else {
                Some(crate::setup_connection::connect(&connection)?)
            };
            if let Some(forward) = &forward {
                connection.lifecycle_url = forward.url.clone();
                connection.lifecycle_forward = true;
                connection.lifecycle_token_secret = connection.lifecycle_token_file.is_none();
                connection
                    .request_lifecycle("GET", "/v1/workspaces", None)
                    .context("verify authenticated lifecycle connection after setup")?;
            } else {
                connection.lifecycle_token_secret = connection.lifecycle_token_file.is_none();
                connection
                    .request_lifecycle("GET", "/v1/workspaces", None)
                    .context("verify authenticated lifecycle connection after setup")?;
            }
            crate::installation_defaults::move_defaults(&connection)?;
            crate::agent_slots::install(&connection)?;
            timezone_unset = crate::settings::client_value(
                &connection,
                crate::installation_defaults::DEFAULT_TIMEZONE,
            )?
            .is_none();
            drop(forward);
            config.lifecycle = Some(LifecycleConfig {
                url: (!connection.lifecycle_forward).then_some(connection.lifecycle_url),
                forward: connection.lifecycle_forward,
                namespace: connection.lifecycle_namespace,
                kubectl: connection.kubectl,
                kubeconfig: connection.kubeconfig.expect("selected kubeconfig"),
                token_file: connection.lifecycle_token_file,
            });
            true
        }
        "no" | "n" => false,
        _ => anyhow::bail!("answer yes or no; rerun adm setup"),
    };
    let path = save_config(&config)?;
    println!("Saved {}", path.display());
    if connected {
        println!("Lifecycle controller is installed and the authenticated connection is ready.");
        if timezone_unset {
            println!(
                "Workspace clocks run in UTC. To change that for new workspaces: adm settings set {} {}",
                crate::installation_defaults::DEFAULT_TIMEZONE,
                local_timezone()
                    .filter(|timezone| timezone != "UTC" && timezone != "Etc/UTC")
                    .unwrap_or_else(|| "America/Toronto".to_owned())
            );
        }
    } else if config.lifecycle.is_some() {
        println!(
            "Lifecycle connection settings retained. Run `adm doctor` to check current availability."
        );
    } else {
        println!(
            "The lifecycle control plane must be installed and connected before creating workspaces."
        );
        println!("{}", crate::lifecycle::setup_guidance(cli));
    }
    println!(
        "Run `adm doctor` to check cluster and lifecycle access, then create a workspace. Use `adm login [PROVIDER]` to authenticate a provider for every workspace."
    );
    Ok(())
}

pub fn connect(cli: &Cli) -> Result<()> {
    let mut config = read_config()?;
    cli.kubeconfig_reference()?;
    let mut connection = cli.clone_for_lifecycle();
    connection.lifecycle_forward = !connection.lifecycle_url_explicit;
    connection.lifecycle_token_secret = connection.lifecycle_token_file.is_none();
    let kubeconfig = connection.kubeconfig_reference()?;
    if connection.lifecycle_forward {
        let forward = crate::setup_connection::connect(&connection)?;
        connection.lifecycle_url = forward.url.clone();
        connection
            .request_lifecycle("GET", "/v1/workspaces", None)
            .context("verify authenticated client connection")?;
        config.lifecycle = Some(LifecycleConfig {
            url: None,
            forward: true,
            namespace: connection.lifecycle_namespace,
            kubectl: connection.kubectl,
            kubeconfig,
            token_file: connection.lifecycle_token_file,
        });
        let path = save_config(&config)?;
        println!(
            "Connected to the cluster through a command-scoped lifecycle forward. Saved {}",
            path.display()
        );
    } else {
        connection
            .request_lifecycle("GET", "/v1/workspaces", None)
            .context("verify explicit lifecycle connection")?;
        config.lifecycle = Some(LifecycleConfig {
            url: Some(connection.lifecycle_url),
            forward: false,
            namespace: connection.lifecycle_namespace,
            kubectl: connection.kubectl,
            kubeconfig,
            token_file: connection.lifecycle_token_file,
        });
        let path = save_config(&config)?;
        println!(
            "Connected through the explicit lifecycle URL. Saved {}",
            path.display()
        );
    }
    Ok(())
}
