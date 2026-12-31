//! Workspace templates (ADM-84): `adm template` saves named sets of `adm
//! create` options, and `--template NAME` starts a workspace from one.
//!
//! They live in the lifecycle's database beside the settings, as one
//! revisioned document: a change names the revision it read and gets 409 when
//! another landed first. Admission fills a create from its template, so the
//! CLI, a bot's createAgent and the external MCP get the same workspace; the
//! CLI leaves out what nobody typed. A template is checked like a create when
//! it is saved, and only the next create sees a change.
//!
//! A template can also hide MCP tools (`tracker:ask_questions`). The
//! workspace keeps the list, `workspace.json` carries it as `hiddenTools`, and
//! each harness leaves those tools out of what its agent is offered
//! (`packages/runner/src/connectors.ts`, `image/adm-claude`).

use crate::Cli;
use crate::lifecycle::{CreateIntent, OperationRequest, request_from_json};
use crate::lifecycle_http::{Answer, Api, Call, Refusal, operator};
use crate::workspaces::{CreateOptions, WorkspaceStore, default_size, now};
use anyhow::{Context, Result, ensure};
use axum::{Router, http::Method};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

pub const TEMPLATE_TABLES: &str = "CREATE TABLE IF NOT EXISTS installation_templates(singleton INTEGER PRIMARY KEY CHECK(singleton=1),revision INTEGER NOT NULL,document TEXT NOT NULL,updated_at INTEGER NOT NULL);";

/// The create options a template sets, named as in a create's spec.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Template {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    harness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cpu: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    memory: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    model: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    connectors: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    with_connectors: Option<Vec<String>>,
    /// `CONNECTOR:TOOL`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    hidden_tools: Vec<String>,
    /// Refused when one is saved, ignored when a later release stored it.
    #[serde(flatten, skip_serializing)]
    unknown_fields: Map<String, Value>,
}

/// What a create may leave to its template.
const FILLED: [&str; 7] = [
    "role", "harness", "image", "cpu", "memory", "model", "effort",
];
/// `--mcp` and `--with-mcp` are one choice: naming either replaces the template's.
const CONNECTORS: [&str; 2] = ["connectors", "with_connectors"];
const HIDDEN_TOOLS: &str = "hidden_tools";

struct StoredTemplates {
    revision: u64,
    templates: BTreeMap<String, Template>,
    updated_at: Option<u64>,
}

fn unknown_template<'a>(name: &str, known: impl Iterator<Item = &'a String>) -> anyhow::Error {
    let known: Vec<&str> = known.map(String::as_str).collect();
    let known = if known.is_empty() {
        "this installation has none; save one with adm template set NAME".to_owned()
    } else {
        format!("this installation's templates are: {}", known.join(", "))
    };
    Refusal::new(400, "UNKNOWN_TEMPLATE")
        .because(format!("unknown template {name}; {known}"))
        .into()
}

fn read_document(connection: &rusqlite::Connection) -> Result<StoredTemplates> {
    let row = connection
        .query_row(
            "SELECT revision,document,updated_at FROM installation_templates WHERE singleton=1",
            [],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            },
        )
        .optional()?;
    Ok(match row {
        None => StoredTemplates {
            revision: 0,
            templates: BTreeMap::new(),
            updated_at: None,
        },
        Some((revision, document, updated_at)) => StoredTemplates {
            revision: revision as u64,
            templates: serde_json::from_str(&document)
                .context("the lifecycle's workspace templates are corrupt")?,
            updated_at: Some(updated_at as u64),
        },
    })
}

impl WorkspaceStore {
    /// Saves a template (`None` removes it) when the document is still at
    /// `base_revision`, and returns the document.
    fn change_template(
        &mut self,
        name: &str,
        template: Option<Template>,
        base_revision: u64,
    ) -> Result<StoredTemplates> {
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        crate::workspaces::ensure_store_fence(&transaction, self.fencing_token)?;
        let StoredTemplates {
            revision,
            mut templates,
            ..
        } = read_document(&transaction)?;
        if revision != base_revision {
            return Err(Refusal::new(409, "TEMPLATES_CONFLICT")
                .because(format!(
                    "workspace templates changed since revision {base_revision} (now revision {revision}); read them again and retry"
                ))
                .into());
        }
        match template {
            Some(template) => {
                templates.insert(name.to_owned(), template);
            }
            None => {
                if templates.remove(name).is_none() {
                    return Err(unknown_template(name, templates.keys()));
                }
            }
        }
        transaction.execute(
            "INSERT INTO installation_templates(singleton,revision,document,updated_at) VALUES(1,?1,?2,?3) ON CONFLICT(singleton) DO UPDATE SET revision=excluded.revision,document=excluded.document,updated_at=excluded.updated_at",
            params![
                (revision + 1) as i64,
                serde_json::to_string(&templates)?,
                now() as i64
            ],
        )?;
        let saved = read_document(&transaction)?;
        transaction.commit()?;
        Ok(saved)
    }

    /// The spec an operation was admitted with, if it created from `template`.
    fn admitted_from_template(&self, operation_id: &str, template: &str) -> Result<Option<Value>> {
        let stored: Option<String> = self
            .connection
            .query_row(
                "SELECT request FROM lifecycle_operations WHERE operation_id=?1 AND kind='create'",
                [operation_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(stored) = stored else {
            return Ok(None);
        };
        let mut stored: Value =
            serde_json::from_str(&stored).context("stored lifecycle operation request")?;
        Ok((stored["spec"]["template"] == template).then(|| stored["spec"].take()))
    }
}

fn unset(spec: &Map<String, Value>, key: &str) -> bool {
    match spec.get(key) {
        None | Some(Value::Null) => true,
        Some(Value::String(text)) => text.trim().is_empty(),
        Some(_) => false,
    }
}

/// Fills what a create leaves out from the template it names, then the role
/// and size `adm create` defaults to. Runs before the installation's defaults,
/// which fill what is still left. A create sent again gets what it was
/// admitted with, whatever became of the template since.
pub(crate) fn apply(store: &WorkspaceStore, request: &mut Value) -> Result<()> {
    if request["kind"] != "create" {
        return Ok(());
    }
    let operation_id = request["operationId"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let spec = request["spec"]
        .as_object_mut()
        .context("invalid lifecycle operation request: spec is not an object")?;
    ensure!(
        !spec.contains_key(HIDDEN_TOOLS),
        "only a template hides MCP tools: adm template set NAME --hide-tool CONNECTOR:TOOL"
    );
    let name = match spec.get("template") {
        None | Some(Value::Null) => return Ok(()),
        Some(name) => name
            .as_str()
            .context("template must be a template's name")?
            .to_owned(),
    };
    let source = match store.admitted_from_template(&operation_id, &name)? {
        Some(admitted) => admitted,
        None => {
            let mut templates = read_document(&store.connection)?.templates;
            let template = templates
                .remove(&name)
                .ok_or_else(|| unknown_template(&name, templates.keys()))?;
            let made_for = template.role.as_deref().unwrap_or("coding");
            if let (Some(image), true, Some(role)) = (
                &template.image,
                unset(spec, "image"),
                spec.get("role").and_then(Value::as_str),
            ) {
                ensure!(
                    role == made_for,
                    "template {name}'s image {image} is for role {made_for}, not {role}; name an image for role {role} too"
                );
            }
            serde_json::to_value(template)?
        }
    };
    let names_connectors = CONNECTORS.iter().any(|key| !unset(spec, key));
    let filled = FILLED
        .iter()
        .chain(CONNECTORS.iter().filter(|_| !names_connectors));
    for key in filled {
        if unset(spec, key) && !source[*key].is_null() {
            spec.insert((*key).to_owned(), source[*key].clone());
        }
    }
    if !source[HIDDEN_TOOLS].is_null() {
        spec.insert(HIDDEN_TOOLS.into(), source[HIDDEN_TOOLS].clone());
    }
    if unset(spec, "role") {
        spec.insert("role".into(), "coding".into());
    }
    let (cpu, memory) = default_size(spec["role"].as_str().unwrap_or("coding"));
    for (key, default) in [("cpu", cpu), ("memory", memory)] {
        if unset(spec, key) {
            spec.insert(key.into(), default.into());
        }
    }
    Ok(())
}

/// Says that a refused create took options from a template, since its caller
/// may never have typed the one that is refused.
pub(crate) fn explain<T>(template: Option<&str>, result: Result<T>) -> Result<T> {
    match template {
        Some(template) => {
            result.with_context(|| format!("create from template {template} is refused"))
        }
        None => result,
    }
}

fn validate_name(name: &str) -> Result<()> {
    ensure!(
        name.len() <= 48
            && name.starts_with(|c: char| c.is_ascii_lowercase())
            && name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'),
        "a template name is 1-48 lowercase letters, digits or hyphens and starts with a letter"
    );
    Ok(())
}

/// The connector of a `CONNECTOR:TOOL`.
fn hidden_tool_connector(hidden: &str) -> Result<&str> {
    let (connector, tool) = hidden
        .split_once(':')
        .with_context(|| format!("--hide-tool takes CONNECTOR:TOOL, not {hidden:?}"))?;
    crate::connectors::validate_connector_name(connector)
        .with_context(|| format!("--hide-tool takes CONNECTOR:TOOL, not {hidden:?}"))?;
    ensure!(
        !tool.is_empty()
            && tool.len() <= 128
            && tool
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-./".contains(&b)),
        "--hide-tool {hidden:?}: an MCP tool's name is letters, digits and _ - . /"
    );
    Ok(connector)
}

/// Holds a template to the rules of a create, by admitting one made of its
/// options alone, and returns it in the form it is stored in.
fn check(cli: &Cli, store: &WorkspaceStore, mut template: Template) -> Result<Template> {
    if let Some(field) = template.unknown_fields.keys().next() {
        anyhow::bail!("unknown field `{field}` in template");
    }
    let mut spec = serde_json::to_value(&template)?;
    let options = spec.as_object_mut().expect("a struct");
    ensure!(
        !options.is_empty(),
        "a template without options has nothing to save"
    );
    let role = template.role.as_deref().unwrap_or("coding");
    let (cpu, memory) = default_size(role);
    for (key, value) in [
        ("name", json!("template")),
        ("role", json!(role)),
        ("image", json!("unset")),
        ("cpu", json!(cpu)),
        ("memory", json!(memory)),
        ("storage_class", json!("unset")),
        ("storage_size", json!("8Gi")),
        ("agent_enabled", json!(true)),
        ("repositories", json!(false)),
    ] {
        options.entry(key).or_insert(value);
    }
    let mut request =
        json!({"operationId":uuid::Uuid::new_v4().to_string(),"kind":"create","spec":spec});
    let filled = crate::lifecycle_routes::fill_create(cli, store, &mut request)?;
    let OperationRequest::Create { spec, .. } = request_from_json(&request)? else {
        unreachable!("kind is create");
    };
    crate::claude_agents::require_no_agent_options(&spec, filled.default_harness)?;
    crate::claude_agents::require_model_login(&spec)?;
    let installed = crate::connectors::installed_connectors()?;
    crate::connectors::choose_connectors(&spec, &installed)?;
    let known: Vec<&str> = installed.iter().map(|c| c.name.as_str()).collect();
    for (index, hidden) in template.hidden_tools.iter().enumerate() {
        let connector = hidden_tool_connector(hidden)?;
        crate::connectors::require_known_connectors(
            "--hide-tool",
            &[connector.to_owned()],
            &known,
        )?;
        ensure!(
            !template.hidden_tools[..index].contains(hidden),
            "{hidden} is named twice in --hide-tool"
        );
    }
    ensure!(
        !spec.image.chars().any(char::is_whitespace),
        "a workspace image contains no whitespace"
    );
    if template.model.is_some() {
        template.model = spec.model;
    }
    Ok(template)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Templates {
    revision: u64,
    updated_at: Option<u64>,
    templates: Vec<NamedTemplate>,
}

#[derive(Serialize, Deserialize)]
struct NamedTemplate {
    name: String,
    #[serde(flatten)]
    template: Template,
}

impl From<StoredTemplates> for Templates {
    fn from(stored: StoredTemplates) -> Self {
        Self {
            revision: stored.revision,
            updated_at: stored.updated_at,
            templates: stored
                .templates
                .into_iter()
                .map(|(name, template)| NamedTemplate { name, template })
                .collect(),
        }
    }
}

pub(crate) fn routes() -> Router<Arc<Api>> {
    Router::new()
        .route(
            "/v1/templates",
            operator(&Method::GET, |call| {
                Ok((
                    200,
                    Templates::from(read_document(&call.cli().store()?.connection)?),
                ))
            }),
        )
        .route(
            "/v1/templates/{id}",
            operator(&Method::PUT, save).merge(operator(&Method::DELETE, remove)),
        )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TemplateChange {
    /// The whole template, not only what changes.
    template: Template,
    /// The revision the change was made to.
    base_revision: u64,
}

fn save(call: &Call) -> Answer<Templates> {
    call.cli().check_lifecycle_fence()?;
    let name = call.id();
    validate_name(name)?;
    let TemplateChange {
        template,
        base_revision,
    } = call.body()?;
    let mut store = call.cli().store()?;
    let template = check(call.cli(), &store, template)?;
    let saved = store.change_template(name, Some(template), base_revision)?;
    eprintln!(
        "adm lifecycle: template {name} saved (revision {})",
        saved.revision
    );
    Ok((200, saved.into()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TemplateRemoval {
    base_revision: u64,
}

fn remove(call: &Call) -> Answer<Templates> {
    call.cli().check_lifecycle_fence()?;
    let name = call.id();
    let TemplateRemoval { base_revision } = call.body()?;
    let saved = call
        .cli()
        .store()?
        .change_template(name, None, base_revision)?;
    eprintln!(
        "adm lifecycle: template {name} removed (revision {})",
        saved.revision
    );
    Ok((200, saved.into()))
}

// --- The client -----------------------------------------------------------------------

#[derive(clap::Subcommand)]
pub enum TemplateAction {
    /// List the templates and the options each one sets.
    List {
        /// Print the templates as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Print one template's options.
    Show {
        name: String,
        /// Print the template as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Save a template, or change the options named here and keep its others.
    ///
    /// The next create from it gets them; workspaces that exist keep what they have.
    Set(Box<SetOptions>),
    /// Remove a template; workspaces created from it stay as they are.
    #[command(visible_alias = "remove")]
    Rm { name: String },
}

#[derive(clap::Args)]
pub struct SetOptions {
    pub name: String,
    #[arg(long, value_parser = ["coding", "bot"])]
    pub role: Option<String>,
    #[arg(long, value_parser = ["pi", "claude", "agy", "none"])]
    pub harness: Option<String>,
    /// Workspace image for the template's role (coding unless set).
    #[arg(long)]
    pub image: Option<String>,
    /// CPU limit.
    #[arg(long)]
    pub cpu: Option<String>,
    /// Memory limit.
    #[arg(long)]
    pub memory: Option<String>,
    /// A model the harness can run.
    #[arg(long)]
    pub model: Option<String>,
    /// Claude Code's effort level (low, medium, high, xhigh, max); harness claude only.
    #[arg(long, value_name = "LEVEL")]
    pub effort: Option<String>,
    /// Exactly these MCP connectors; replaces the template's --mcp or --with-mcp.
    #[arg(long, value_name = "NAME[,NAME...]", value_delimiter = ',')]
    pub mcp: Option<Vec<String>>,
    /// These MCP connectors on top of the default ones; replaces the template's --mcp or --with-mcp.
    #[arg(
        long,
        value_name = "NAME[,NAME...]",
        value_delimiter = ',',
        conflicts_with = "mcp"
    )]
    pub with_mcp: Option<Vec<String>>,
    /// Hide these MCP tools from the agent: it isn't offered them and can't call them.
    /// Replaces the template's list.
    #[arg(
        long,
        value_name = "CONNECTOR:TOOL[,CONNECTOR:TOOL...]",
        value_delimiter = ','
    )]
    pub hide_tool: Option<Vec<String>>,
    /// Leave an option out of the template again.
    #[arg(
        long,
        value_name = "OPTION[,OPTION...]",
        value_delimiter = ',',
        value_parser = ["role", "harness", "image", "cpu", "memory", "model", "effort", "mcp", "with-mcp", "hide-tool"]
    )]
    pub unset: Vec<String>,
}

impl SetOptions {
    fn change(&self, template: &mut Template) {
        for option in &self.unset {
            match option.as_str() {
                "role" => template.role = None,
                "harness" => template.harness = None,
                "image" => template.image = None,
                "cpu" => template.cpu = None,
                "memory" => template.memory = None,
                "model" => template.model = None,
                "effort" => template.effort = None,
                "mcp" => template.connectors = None,
                "with-mcp" => template.with_connectors = None,
                "hide-tool" => template.hidden_tools.clear(),
                _ => unreachable!("clap checks --unset"),
            }
        }
        let replace = |option: &mut Option<String>, given: &Option<String>| {
            if given.is_some() {
                option.clone_from(given);
            }
        };
        replace(&mut template.role, &self.role);
        replace(&mut template.harness, &self.harness);
        replace(&mut template.image, &self.image);
        replace(&mut template.cpu, &self.cpu);
        replace(&mut template.memory, &self.memory);
        replace(&mut template.effort, &self.effort);
        if let Some(model) = &self.model {
            template.model = Some(crate::models::typed_model(model));
        }
        if self.mcp.is_some() || self.with_mcp.is_some() {
            template.connectors.clone_from(&self.mcp);
            template.with_connectors.clone_from(&self.with_mcp);
        }
        if let Some(hidden) = &self.hide_tool {
            template.hidden_tools.clone_from(hidden);
        }
    }
}

impl Template {
    /// Its options as `adm template set` takes them.
    fn flags(&self) -> Vec<String> {
        let model = self.model.as_ref().map(|model| {
            let id = model["id"].as_str().unwrap_or("?");
            match model["provider"].as_str() {
                Some(provider) => format!("{provider}/{id}"),
                None => id.to_owned(),
            }
        });
        let list = |names: &Option<Vec<String>>| names.as_ref().map(|names| names.join(","));
        [
            ("role", self.role.clone()),
            ("harness", self.harness.clone()),
            ("image", self.image.clone()),
            ("cpu", self.cpu.clone()),
            ("memory", self.memory.clone()),
            ("model", model),
            ("effort", self.effort.clone()),
            ("mcp", list(&self.connectors)),
            ("with-mcp", list(&self.with_connectors)),
            (
                "hide-tool",
                (!self.hidden_tools.is_empty()).then(|| self.hidden_tools.join(",")),
            ),
        ]
        .into_iter()
        .filter_map(|(flag, value)| Some(format!("--{flag} {}", value?)))
        .collect()
    }
}

/// The templates as a client reads them, by name, and their revision.
fn read(cli: &Cli) -> Result<(u64, BTreeMap<String, Template>)> {
    let document = cli.request_lifecycle("GET", "/v1/templates", None)?;
    let revision = document["revision"]
        .as_u64()
        .context("workspace templates have no revision")?;
    let templates: Vec<NamedTemplate> = serde_json::from_value(document["templates"].clone())
        .context("the lifecycle returned invalid workspace templates")?;
    Ok((
        revision,
        templates
            .into_iter()
            .map(|NamedTemplate { name, template }| (name, template))
            .collect(),
    ))
}

fn find(templates: &mut BTreeMap<String, Template>, name: &str) -> Result<Template> {
    templates
        .remove(name)
        .ok_or_else(|| unknown_template(name, templates.keys()))
}

pub fn run(cli: &Cli, action: &TemplateAction) -> Result<()> {
    match action {
        TemplateAction::List { json } => {
            let (_, templates) = read(cli)?;
            if *json {
                let templates: Vec<_> = templates
                    .into_iter()
                    .map(|(name, template)| NamedTemplate { name, template })
                    .collect();
                println!("{}", serde_json::to_string_pretty(&templates)?);
            } else if templates.is_empty() {
                println!(
                    "No templates. Save one with adm template set NAME and the adm create options it should set."
                );
            } else {
                for (name, template) in templates {
                    println!("{name}: {}", template.flags().join(" "));
                }
            }
            Ok(())
        }
        TemplateAction::Show { name, json } => {
            let template = find(&mut read(cli)?.1, name)?;
            if *json {
                let named = NamedTemplate {
                    name: name.clone(),
                    template,
                };
                println!("{}", serde_json::to_string_pretty(&named)?);
            } else {
                println!("{name}");
                for flag in template.flags() {
                    println!("  {flag}");
                }
            }
            Ok(())
        }
        TemplateAction::Set(options) => {
            let name = &options.name;
            validate_name(name)?;
            let (revision, mut templates) = read(cli)?;
            let mut template = templates.remove(name).unwrap_or_default();
            options.change(&mut template);
            // Checked against the cluster's nodes and provider auth.
            let saved = cli.request_lifecycle_wait(
                "PUT",
                &format!("/v1/templates/{name}"),
                Some(&json!({"template":template,"baseRevision":revision})),
            )?;
            println!(
                "Saved template {name} (revision {}). It applies to the next create from it: adm create --template {name}",
                saved["revision"]
            );
            Ok(())
        }
        TemplateAction::Rm { name } => {
            let (revision, mut templates) = read(cli)?;
            find(&mut templates, name)?;
            cli.request_lifecycle(
                "DELETE",
                &format!("/v1/templates/{name}"),
                Some(&json!({"baseRevision":revision})),
            )?;
            println!("Removed template {name}. Workspaces created from it stay as they are.");
            Ok(())
        }
    }
}

/// Before `adm create --template` asks, checks or sends anything: takes over
/// what the client itself acts on (the role decides /repos and the image, the
/// harness whether a task is needed), and marks it as the template's, so that
/// `leave_out` keeps it out of the request.
pub fn prepare_create(cli: &Cli, options: &mut CreateOptions) -> Result<()> {
    let Some(name) = &options.template else {
        return Ok(());
    };
    let template = find(&mut read(cli)?.1, name)?;
    let given = |id: &str| options.given.iter().any(|given| given == id);
    let mut from_template = Vec::new();
    if let (false, Some(role)) = (given("role"), template.role) {
        options.role = role;
    }
    if let (false, Some(harness)) = (given("harness"), template.harness) {
        options.harness = Some(harness);
        from_template.push("harness");
    }
    if !given("image") {
        options.image = match template.image {
            Some(image) => {
                from_template.push("image");
                image
            }
            None => crate::setup::create_image(cli, &crate::setup::read_config()?, &options.role)?,
        };
    }
    if !given("model") && template.model.is_some() {
        from_template.push("model");
    }
    options.from_template = from_template.into_iter().map(str::to_owned).collect();
    Ok(())
}

/// The spec `adm create` sends: without what nobody typed and admission fills
/// in, from the template (ADM-84) or, for the image, the repository.
pub fn leave_out(options: &CreateOptions, spec: &CreateIntent) -> Result<Value> {
    let mut spec = serde_json::to_value(spec)?;
    let given = |id: &str| options.given.iter().any(|given| given == id);
    let fields = spec.as_object_mut().expect("a struct");
    // The repository may name the image (ADM-303); this one is for when it doesn't.
    if options.role == "coding" && options.selected_repo().is_some() && !given("image") {
        let default = fields.remove("image").expect("a create has an image");
        if !options.from_template.iter().any(|key| key == "image") {
            fields.insert(crate::dev_images::DEFAULT_IMAGE.into(), default);
        }
    }
    if options.template.is_some() {
        for key in ["role", "cpu", "memory"] {
            if !given(key) {
                fields.remove(key);
            }
        }
        for key in &options.from_template {
            fields.remove(key);
        }
    }
    Ok(spec)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_hidden_tool_names_its_connector_and_tool() {
        assert_eq!(
            hidden_tool_connector("tracker:ask_questions").unwrap(),
            "tracker"
        );
        for refused in [
            "ask_questions",
            ":ask",
            "tracker:",
            "tracker:a b",
            "tracker:*",
        ] {
            assert!(hidden_tool_connector(refused).is_err(), "{refused}");
        }
    }
}
