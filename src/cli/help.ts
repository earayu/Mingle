import { VERSION } from "../version.ts";

/**
 * `mingle --help` is the map; `mingle <group> --help` the exact usage of one group (docs/spec.md
 * 5.3). The guide injected into sessions names the groups only, so it stays short.
 */

export const HELP = `mingle ${VERSION}

For the owner:
  mingle start [--port 7419] [--no-open]   run Mingle in this terminal and open the console
  mingle open                              open the console of the running Mingle
  mingle status                            agents and their connections
  mingle agent ...                         create, configure, pause, reset and delete agents
  mingle harnesses [--all] | harness ...   brains: list, models, usage, install, upgrade, sign in
  mingle connections | connect | disconnect | reconnect | claim
                                           the chat apps each agent is on
  mingle ssh ...                           Remote SSH hosts that run agents
  mingle handoff <agent>                   hand it what another conversation knows, on standard input
  mingle handoff prompt <agent>            the prompt to give that conversation
  mingle proxy [system|off|set <url>]      show or change outbound network proxy settings
  mingle telemetry [on|off|status]         the anonymous daily usage ping and exactly what it sends
  mingle log [--agent <agent>] [--lines 200]
                                           the end of Mingle's log, optionally only what mentions an agent

For agents (inside a session):
  mingle message reply <msg> | send --to <chat|contact> | read <chat> | search <words>
  mingle chat list | info <chat> | hear <chat> --every 1h | --mute | --default
  mingle chat alias <chat> add|remove <name>
  mingle contact list [name] | info <user> | name <user> "name" | link <user> <user> | unlink <user> | note <user>
  mingle file get <file>
  mingle task create | run | tell | status | done | list | update | show | retry
  mingle reminder set | list | snooze | cancel
  mingle whoami | manual

Settings, inside a session for the agent itself, or for any agent with --agent <agent>:
  mingle avatar <image> | --clear          the agent's picture
  mingle task show | retry <task>          a task in full; start work that stopped with an error again
  mingle task tell <task> --agent <agent>  the owner adds something to a task's work (standard input)
  mingle agent info | rename               who it is and what it runs on
  mingle chat listen | tier | stand-in | progress | bot-limit
                                           a group's settings
  mingle access list | allow | decline | revoke
                                           who may reach the agent
  mingle message needs | retry | ignore    messages that failed or went unanswered

Run "mingle <group> --help" for the exact usage of a group. Add --json for machine-readable output.`;

const GROUPS: Record<string, string> = {
  agent: `mingle agent: create and configure agents. <agent> is an ID or slug from "mingle status".

  mingle agent create --name <n> --harness <id> [--model <m>] [--effort <level>] [--role <text> | --role-file <path>]
  mingle agent list
  mingle agent info [<agent>]              name, picture, brain, model, effort, status, switches, home
                                           (inside a session, without <agent>: the agent itself)
  mingle agent rename [<agent>] "<name>"   (inside a session, without <agent>: the agent itself)
  mingle agent avatar <agent> <image>      PNG, JPEG or WebP under 2 MB; --clear for the initial again
  mingle agent harness <agent> <harness-id> [--model <model|default>] [--effort <level|default>]
                                           switch its brain; the model goes back to the default unless given
  mingle agent model <agent> <model|default>
  mingle agent effort <agent> <level|default>
                                           "mingle harness models <id>" lists models and their levels
  mingle agent tidy <agent> on|off         the daily memory tidy-up
  mingle agent ask-all <agent> on|off      ask before anyone new reaches it, on every chat app
  mingle agent order <agent> <agent> ...   the order in the console's sidebar
  mingle agent env <agent> list            names only; values are never shown
  mingle agent env <agent> set <NAME>      the value on standard input, so it stays out of shell history
  mingle agent env <agent> delete <NAME>
  mingle agent role <agent>                replace ROLE.md from standard input
  mingle agent stop | pause | resume | reset <agent>
  mingle agent diagnostics <agent> [--prompt]
  mingle agent delete <agent> [--remove-home]`,

  avatar: `mingle avatar: the agent's picture in the Mingle console and its private chat.

  mingle avatar <image-path>               PNG, JPEG or WebP under 2 MB
  mingle avatar --clear                    back to the generated initial
  Inside a session this changes the agent itself; elsewhere add --agent <agent>.`,

  chat: `mingle chat: chats and their settings. Inside a session, about the agent's own chats; add
--agent <agent> to manage another agent's (or from a terminal).

  mingle chat list
  mingle chat info <chat>                  details, members and every setting below
  mingle chat hear <chat> --every 1h | --mute | --default
                                           how often a group that hears everything reaches the agent
                                           (with --agent: --default only)
  mingle chat alias <chat> add|remove <name>
  mingle chat listen <chat> on|off         hear everything said in the group, or only what is for the agent
  mingle chat tier <chat> save|balanced|fast|default
                                           how quickly it keeps up with a conversation; default follows group size
  mingle chat stand-in <chat> on|off [--wait 15s|10m|2h] [--mode ask|answer]
                                           handle what @-mentions the owner there when they do not answer;
                                           --wait or --mode alone change it while on
  mingle chat progress <chat> on|off       short progress messages in the group while work runs
  mingle chat bot-limit <chat> <1-100>     consecutive bot turns before Mingle stops an exchange`,

  access: `mingle access: who may reach the agent. Inside a session, the agent itself; elsewhere --agent <agent>.

  mingle access list                       people and groups waiting, let in and turned away
  mingle access allow <contact-or-chat>    let them in; what they sent meanwhile reaches the agent
  mingle access decline <contact-or-chat>  turn them away
  mingle access revoke <contact-or-chat>   turn away someone let in before`,

  message: `mingle message: talk in chats, and handle messages that need attention.

  mingle message reply <msg>               the text on standard input
  mingle message send --to <chat|contact>  the text on standard input
  mingle message read <chat> [--limit 30] [--before <msg> | --since <msg> | --around <msg>]
  mingle message search <words> [--in <chat>] [--limit 20]
  mingle message needs                     messages that failed, went unanswered or wait to be retried
  mingle message retry <msg> ... | --all   try them again
  mingle message ignore <msg> ...          stop counting them as needing attention
  needs, retry and ignore: inside a session for the agent itself; elsewhere add --agent <agent>.`,

  task: `mingle task: track work, and hand work that takes a while to a session of its own.

  mingle task create "<title>" [--from <msg>]
                                           a task that is only a note
  mingle task run "<title>" --from <msg>   start work that takes a while; the brief on standard input
  mingle task tell <task> [--from <msg>]   pass a message, or a note on standard input, on to that work
  mingle task status "<one line>"          (the work's own session) say how far it is, for the console
  mingle task done <task>                  (the work's own session) finish; the summary on standard input
  mingle task list [--all]                 open tasks; --all with finished ones
  mingle task update <task> --status todo|in_progress|done|closed
  mingle task show <task>                  the task in full: what was asked, the steps taken, what was
                                           said, the summary or the error
  mingle task retry <task>                 start work that stopped with an error again
  mingle task tell <task> --agent <agent>  the owner adds something to the work (standard input); the
                                           work hears it, the agent's conversation is not interrupted
  show and retry: inside a session for the agent itself; elsewhere add --agent <agent>.`,

  harness: `mingle harness: the brains that drive agents.

  mingle harnesses [--all]                 installed brains; --all every brain Mingle knows, with
                                           installed, signed-in and update state
  mingle harness models <harness-id>       models, the default, and their reasoning effort levels
  mingle harness usage <harness-id>        the signed-in account's usage limits and when they reset
  mingle harness install <harness-id> [--plan]
                                           install it; --plan shows what would run, and runs nothing
  mingle harness upgrade <harness-id>      update it to the latest version
  mingle harness sign-in <harness-id>      sign in: prints the link or code; type answers when asked`,

  connect: `mingle connect: put an agent on a chat app.

  mingle connections [<agent>]             connections: ID, chat app, bot, state, owner
  mingle connect <agent> <platform>        platforms: wechat, wecom, feishu, dingtalk, qq, slack,
                                           discord, telegram, github, imessage
    chat apps that take keys: a JSON object on standard input, e.g.
      echo '{"clientId":"...","clientSecret":"..."}' | mingle connect alex dingtalk
    or one value when the app takes one key (echo "$BOT_TOKEN" | mingle connect alex telegram);
    --set key=value adds a key that is not secret. A wrong or missing key names the keys it takes.
    chat apps that sign in by QR code or device code: prints the link or code and waits until done;
    --manual uses keys instead where the chat app also takes them (Feishu)
  mingle disconnect <connection>
  mingle reconnect <connection>            try an offline bot again now
  mingle claim <connection>                a new six-digit code: send it to the bot to become its owner`,

  ssh: `mingle ssh: Remote SSH hosts, where agents run on another computer.

  mingle ssh list                          hosts, reachability and Mingle version there
  mingle ssh config                        candidate hosts from ~/.ssh/config
  mingle ssh add <host> [--home ~/.mingle-remote]
                                           use a host that already has Mingle
  mingle ssh install <host|ssh-id> [--home ~/.mingle-remote]
                                           install Mingle there, then add it
  mingle ssh reconnect <ssh-id>            open a fresh SSH connection now
  mingle ssh remove <ssh-id>               forget the host here; Mingle there keeps running`,
};

GROUPS.harnesses = GROUPS.harness as string;
GROUPS.connections = GROUPS.connect as string;
GROUPS.disconnect = GROUPS.connect as string;
GROUPS.reconnect = GROUPS.connect as string;
GROUPS.claim = GROUPS.connect as string;

export function groupHelp(group: string): string | undefined {
  return GROUPS[group];
}
