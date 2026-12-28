const { Command } = require("commander");
const { changePolicy } = require("./host-policy");

function parseCommand(program, argv) {
  const mode = argv[2];
  if (mode !== "tinyauth" && mode !== "audit") {
    program.allowExcessArguments(false).parse(argv);
    return null;
  }
  const command = new Command(`npm-ssl-updater ${mode}`).allowExcessArguments(false);
  for (const option of program.options) {
    if (["host", "email", "password", "passwordStdin", "requestTimeout"].includes(option.attributeName())) {
      command.addOption(option);
    }
  }
  if (mode === "audit") {
    command.requiredOption("--inventory <file>", "Local Homepage and Docker inventory");
  } else {
    command.requiredOption("--host-id <id>", "Existing NPM proxy host")
      .option("--portal <origin>", "HTTPS login origin")
      .option("--upstream <service:port>", "Internal TinyAuth Docker service")
      .option("--group <name>", "Required OAuth group")
      .option("--profile <name>", "dashboard or identity")
      .option("--app-cookie <name>", "Only application cookie to forward (identity only)")
      .option("--remove", "Remove just the managed policy")
      .option("--restore <file>", "Restore only the policy from a private backup")
      .option("--dry-run", "Show redacted changes only (default)")
      .option("--apply", "Write changes after making a backup")
      .option("--backup <file>", "New private backup outside the checkout");
  }
  return { mode, options: command.parse(argv.slice(3), { from: "user" }).opts() };
}

async function executeCommand(command, environment, client) {
  const options = await client.resolveRuntimeOptions(command.options, environment);
  async function remote(fn) {
    try {
      return await fn();
    } catch {
      throw new Error("NPM request failed. Check host state before retrying. Response redacted.");
    }
  }
  const token = await remote(() => client.login(options));
  if (command.mode === "audit") {
    const { runAudit } = require("./audit");
    return runAudit(await remote(() => client.fetchProxyHosts(options, token)), options.inventory);
  }
  const get = path => remote(() => client.requestJson(`${options.host}/api/nginx/${path}`, {
    method: "GET", headers: { Authorization: `Bearer ${token}` }, redirect: "error",
  }, options.requestTimeout));
  return changePolicy(options, {
    getHost: id => get(`proxy-hosts/${id}`),
    getAcl: id => get(`access-lists/${id}?expand=clients,items`),
    put: (id, payload) => remote(() => client.updateProxyHost(options, token, id, payload)),
    buildUpdatePayload: client.buildUpdatePayload,
    sanitizeLocation: client.sanitizeLocation,
  });
}

module.exports = { parseCommand, executeCommand };
