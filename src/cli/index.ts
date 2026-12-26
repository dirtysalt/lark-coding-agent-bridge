import { Command } from 'commander';
import pkg from '../../package.json';
import { formatAgentPreflightDiagnostic, getAgentPreflightDiagnostic } from '../agent/preflight';
import { runMigrate } from './commands/migrate';
import { runKillCli, runPs } from './commands/ps';
import {
  runSecretsGet,
  runSecretsList,
  runSecretsRemove,
  runSecretsSet,
} from './commands/secrets';
import {
  runProfileCreate,
  runProfileExport,
  runProfileList,
  runProfileRemove,
  runProfileUse,
} from './commands/profile';
import {
  runServiceRestart,
  runServiceStart,
  runServiceStatus,
  runServiceStop,
  runServiceUnregister,
} from './commands/service';
import { runStart } from './commands/start';
import { runUi } from './commands/ui';
import { runAttach, runDetach, runNotify, runSessions, runSessionStart } from './commands/attach';
import { runSpawn } from './commands/spawn';

const program = new Command();

program
  .name('lark-channel-bridge')
  .description('Bridge Feishu/Lark messenger with local CLI coding agents')
  .version(pkg.version, '-v, --version');

// === process-level commands (work directly on bridge processes) ===

program
  .command('run')
  .description('Run the bridge in the foreground (was `start` in older versions)')
  .option('-c, --config <path>', 'path to config file')
  .option('--profile <name>', 'profile name to run')
  .option('--web-ui', 'run the machine-wide supervisor + local web console (hosts all profiles); default is a single-profile headless run')
  .option('--agent <kind>', 'agent kind for a new profile (claude or codex)')
  .option('--workspace <path>', 'initial working directory for first-run profile bootstrap')
  .option('--app-id <id>', 'use an existing Lark/Feishu app instead of QR app creation')
  .option('--app-secret <secret>', 'App Secret for --app-id; prefer interactive input on shared machines')
  .option('--tenant <tenant>', 'tenant for --app-id (feishu or lark; default feishu)')
  .option('--skip-check-lark-cli', 'skip lark-cli pre-flight check (auto-install + bind)')
  .allowExcessArguments(false)
  .action(async (opts: {
    config?: string;
    profile?: string;
    webUi?: boolean;
    agent?: string;
    workspace?: string;
    appId?: string;
    appSecret?: string;
    tenant?: string;
    skipCheckLarkCli?: boolean;
  }) => {
    await runStart(opts);
  });

program
  .command('migrate')
  .description('Migrate legacy bridge config/state into the current profile layout')
  .option('-c, --config <path>', 'path to config file')
  .option('--profile <name>', 'target profile name for legacy v1 config migration')
  .option('--agent <kind>', 'agent kind for legacy v1 profile migration (claude or codex)')
  .action(async (opts: { config?: string; profile?: string; agent?: string }) => {
    await runMigrate(opts);
  });

const profile = program
  .command('profile')
  .description('Manage local bridge profiles');

profile
  .command('list')
  .description('List configured profiles')
  .action(async () => {
    await runProfileList();
  });

profile
  .command('create <name>')
  .description('Create a profile from QR registration or existing app credentials')
  .option('--agent <kind>', 'agent kind (claude or codex)')
  .option('--workspace <path>', 'initial working directory for this profile')
  .option('--app-id <id>', 'use an existing Lark/Feishu app instead of QR app creation')
  .option('--app-secret <secret>', 'App Secret for --app-id; prefer interactive input on shared machines')
  .option('--tenant <tenant>', 'tenant for --app-id (feishu or lark; default feishu)')
  .action(async (name: string, opts: {
    agent?: string;
    workspace?: string;
    appId?: string;
    appSecret?: string;
    tenant?: string;
  }) => {
    await runProfileCreate(name, opts);
  });

profile
  .command('use <name>')
  .description('Set the active profile')
  .action(async (name: string) => {
    await runProfileUse(name);
  });

profile
  .command('remove <name>')
  .description('Archive a profile and its local state')
  .option('--purge', 'permanently delete profile state instead of archiving')
  .option('--yes', 'confirm destructive profile deletion')
  .action(async (name: string, opts: { purge?: boolean; yes?: boolean }) => {
    await runProfileRemove(name, { purge: opts.purge, yes: opts.yes });
  });

profile
  .command('export <name>')
  .description('Export one profile as JSON')
  .option('--output <path>', 'write export JSON to a file instead of stdout')
  .option('--force', 'overwrite an existing output file')
  .option('--include-secrets', 'include secret provider configuration and app secret values')
  .option('--yes', 'confirm exporting secrets')
  .action(async (name: string, opts: {
    output?: string;
    force?: boolean;
    includeSecrets?: boolean;
    yes?: boolean;
  }) => {
    await runProfileExport(name, {
      output: opts.output,
      force: opts.force,
      includeSecrets: opts.includeSecrets,
      yes: opts.yes,
    });
  });

program
  .command('ui')
  .description('Open the local web console (config, profiles, online bots) in your browser')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--print', 'print the URL instead of opening a browser')
  .action(async (opts: { profile?: string; print?: boolean }) => {
    await runUi(opts);
  });

program
  .command('ps')
  .description('List running bridge processes on this machine')
  .action(() => {
    runPs();
  });

program
  .command('kill <target>')
  .description('Kill a running bridge process by short id or list index (SIGTERM, then SIGKILL after 2s). Was `stop <target>` in older versions.')
  .action(async (target: string) => {
    await runKillCli(target);
  });

// === terminal-session attach (bind a locally started agent session to a topic) ===

program
  .command('attach')
  .description('Bind a terminal-started Claude Code session: push its turns to the Feishu DM, route replies back')
  .requiredOption('--session <id>', 'Claude Code session id (UUID)')
  .option('--cwd <path>', 'session working directory (default: current directory)')
  .option('--title <text>', 'label shown on pushed messages (default: last two path segments of cwd)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { session: string; cwd?: string; title?: string; profile?: string }) => {
    await runAttach(opts);
  });

program
  .command('spawn')
  .description('Spawn a background interactive Claude Code session in a git worktree and attach it to Feishu')
  .option('--repo <path>', 'repository root (default: git root of cwd)')
  .option('--branch <branch>', 'branch to check out (created from --base if missing)')
  .option('--base <ref>', 'base ref when creating the branch (default: HEAD)')
  .option('--worktree <path>', 'worktree path (default: <repo>/.claude/worktrees/<branch with / -> ->)')
  .option('--name <name>', 'Claude session name (default: branch)')
  .option('--title <label>', 'Feishu attach group label (default: name)')
  .option('--prompt <text>', 'initial prompt (default: read handoff.md if present)')
  .option('--prompt-file <file>', 'read the initial prompt from a file')
  .option('--permission-mode <mode>', 'claude --permission-mode', 'bypassPermissions')
  .option('--tmux <name>', 'dedicated tmux session holding the windows', 'claudehub')
  .option('--no-attach', 'skip lark-channel-bridge attach')
  .action(async (opts: Parameters<typeof runSpawn>[0]) => {
    await runSpawn(opts);
  });

program
  .command('notify')
  .description('Push a message for an attached session to the Feishu DM (used by the Claude Code Stop hook)')
  .requiredOption('--session <id>', 'Claude Code session id (UUID)')
  .option('--text <text>', 'message text')
  .option('--transcript <path>', 'read the last assistant turn from this transcript jsonl')
  .option('--quiet', 'never fail: no-op when not attached, log errors to stderr')
  .option('--hook-input', 'read a Claude Code Stop-hook JSON payload from stdin')
  .option('--profile <name>', 'profile name (default: the one the session is attached to)')
  .action(async (opts: { session: string; text?: string; transcript?: string; quiet?: boolean; hookInput?: boolean; profile?: string }) => {
    await runNotify(opts);
  });

program
  .command('session-start')
  .description('Claude Code SessionStart hook: on resume, re-attach a previously attached session (reactivates a paused binding)')
  .option('--quiet', 'never fail: log hook errors to stderr and exit 0')
  .option('--profile <name>', 'profile name (default: the one the session is attached to)')
  .action(async (opts: { quiet?: boolean; profile?: string }) => {
    await runSessionStart(opts);
  });

program
  .command('detach')
  .description('Pause pushing terminal turns of a session (its group is kept; auto-disbanded after retainDays)')
  .requiredOption('--session <id>', 'Claude Code session id (UUID)')
  .option('--delete-group', 'disband the session group immediately instead of keeping it')
  .option('--profile <name>', 'profile name (default: the one the session is attached to)')
  .action(async (opts: { session: string; deleteGroup?: boolean; profile?: string }) => {
    await runDetach(opts);
  });

program
  .command('sessions')
  .description('List attached terminal sessions')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--json', 'print raw JSON')
  .option('--cleanup', 'disband all paused sessions\' groups now')
  .option('--retain <days>', 'days to keep a paused session group before auto-disband (0 = never)')
  .action(async (opts: { profile?: string; json?: boolean; cleanup?: boolean; retain?: string }) => {
    await runSessions(opts);
  });

// === service-level commands (OS-managed daemon: launchd/systemd/schtasks) ===

program
  .command('start')
  .description('Install (if needed) and start the bridge as an OS-managed daemon')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'run the supervisor + web console as the background service (hosts all profiles) instead of a single profile')
  .option('--agent <kind>', 'agent kind for first-run profile bootstrap (claude or codex)')
  .option('--workspace <path>', 'initial working directory for first-run profile bootstrap')
  .option('--app-id <id>', 'use an existing Lark/Feishu app instead of QR app creation')
  .option('--app-secret <secret>', 'App Secret for --app-id; prefer interactive input on shared machines')
  .option('--tenant <tenant>', 'tenant for --app-id (feishu or lark; default feishu)')
  .option('--skip-check-lark-cli', 'skip lark-cli pre-flight check (auto-install + bind)')
  .allowExcessArguments(false)
  .action(async (opts: {
    profile?: string;
    webUi?: boolean;
    agent?: string;
    workspace?: string;
    appId?: string;
    appSecret?: string;
    tenant?: string;
    skipCheckLarkCli?: boolean;
  }) => {
    await runServiceStart(opts);
  });

program
  .command('stop')
  .description('Stop the OS-managed daemon and disable autostart (service definition stays)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'target the supervisor service instead of a per-profile one')
  .allowExcessArguments(false)
  .action(async (opts: { profile?: string; webUi?: boolean }) => {
    await runServiceStop({ profile: opts.profile, webUi: opts.webUi });
  });

program
  .command('restart')
  .description('Restart the OS-managed daemon')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'target the supervisor service instead of a per-profile one')
  .allowExcessArguments(false)
  .action(async (opts: { profile?: string; webUi?: boolean }) => {
    await runServiceRestart({ profile: opts.profile, webUi: opts.webUi });
  });

program
  .command('status')
  .description('Show OS service status (pid, last exit, log paths)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'target the supervisor service instead of a per-profile one')
  .allowExcessArguments(false)
  .action(async (opts: { profile?: string; webUi?: boolean }) => {
    await runServiceStatus({ profile: opts.profile, webUi: opts.webUi });
  });

program
  .command('unregister')
  .description('Remove the OS service registration (bootout + delete plist)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'target the supervisor service instead of a per-profile one')
  .allowExcessArguments(false)
  .action(async (opts: { profile?: string; webUi?: boolean }) => {
    await runServiceUnregister({ profile: opts.profile, webUi: opts.webUi });
  });

const secrets = program
  .command('secrets')
  .description('Manage the bridge\'s encrypted secret keystore (~/.lark-channel/secrets.enc)');

secrets
  .command('get')
  .description('Exec-provider protocol: read JSON request from stdin, write JSON response to stdout. Used by lark-cli config bind --source lark-channel.')
  .action(async () => {
    await runSecretsGet();
  });

secrets
  .command('set')
  .description('Encrypt and store an App Secret. Prompts for the secret without echoing.')
  .requiredOption('--app-id <id>', 'App ID (e.g. cli_xxxxxxxxxxxx)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { appId: string; profile?: string }) => {
    await runSecretsSet(opts.appId, { profile: opts.profile });
  });

secrets
  .command('list')
  .description('List the IDs of secrets in the encrypted keystore (no secrets shown)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { profile?: string }) => {
    await runSecretsList({ profile: opts.profile });
  });

secrets
  .command('remove')
  .description('Delete an entry from the encrypted keystore')
  .requiredOption('--app-id <id>', 'App ID to remove')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { appId: string; profile?: string }) => {
    await runSecretsRemove(opts.appId, { profile: opts.profile });
  });

// Profile-first form: `lark-channel-bridge <profile> [command] [args...]`
// (e.g. `lark-channel-bridge m3book`, `lark-channel-bridge m3book status`).
// Rewritten to `<command> --profile <profile>`; a lone profile means `run`.
const SUBCOMMANDS = new Set([
  'run', 'migrate', 'profile', 'ui', 'ps', 'kill', 'attach', 'spawn', 'notify',
  'session-start', 'detach', 'sessions', 'start', 'stop', 'restart', 'status',
  'unregister', 'secrets', 'help',
]);
{
  const argv = process.argv.slice(2);
  const first = argv[0];
  if (first && !first.startsWith('-') && !SUBCOMMANDS.has(first)) {
    const rest = argv.slice(1);
    const next = rest[0];
    const cmd = next && !next.startsWith('-') ? next : 'run';
    const restArgs = next && !next.startsWith('-') ? rest.slice(1) : rest;
    process.argv = [process.argv[0]!, process.argv[1]!, cmd, '--profile', first, ...restArgs];
  }
}

program.parseAsync(process.argv).catch((err: unknown) => {
  const diagnostic = getAgentPreflightDiagnostic(err);
  if (diagnostic) {
    console.error(formatAgentPreflightDiagnostic(diagnostic));
    process.exit(1);
  }
  if (err instanceof Error) {
    if (err.name === 'UserCancelledError') {
      console.log(err.message);
      process.exit(0);
    }
    console.error(`Error: ${err.message}`);
  } else {
    console.error(err);
  }
  process.exit(1);
});
