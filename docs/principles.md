# Design Rules and Working Rules

Two parts. The design rules constrain the plugin; the working rules constrain the
person doing the work. Each rule has to stand on its own, so the text carries no
file names, line numbers or current state of the code; the examples only make a
rule concrete.

## What may be written here

Three tests, all at once:

1. The answer does not change when the implementation changes.
2. It is met or broken, with nothing in between.
3. A concrete behaviour can be named that breaks it.

Two format rules: no file names, line numbers or current data; no repetition of
another rule.

**Good example.** Depend only on Pi and Node.js built-ins: whatever the
underlying transport, the requirement holds; failing to start when `tmux` is
absent breaks it.

**Bad example.** The console must be clean and easy to use: change how it is
presented and the verdict changes, so it fails the first test; "clean" has no
boundary, so it fails the second.

Whether a change is needed at all is working rule 1; this section only answers
whether a sentence qualifies as a rule.

## Part one: design rules

### 1. Depend only on Pi and Node.js built-ins; assume nothing else

**Rule.** The plugin depends only on Pi and Node.js built-ins. It requires no
external tools, neither depends on nor special-cases any other plugin, and
registers no global keyboard shortcuts.

**Comment.** There is no way to know a user's operating system, terminal setup,
keybindings or installed plugins. Requiring an external tool breaks portability;
special-casing another plugin fails or deadlocks wherever that plugin differs or
is absent; registering global shortcuts collides with user bindings or other
plugins.

**Good examples.** Spawning, viewing and controlling subagents on native Windows
without a terminal multiplexer. Opening the console through a slash command with
no global keybinding. Forwarding any child extension's interactive requests
through Pi's standard UI protocol.

**Bad examples.** Refusing to run when `tmux` is missing. Reading or stripping a
third-party permission plugin's environment variable. Registering a global
shortcut to open the panel.

### 2. Isolate by process and context; contain failures in the child

**Rule.** Every subagent runs in its own operating-system process with its own
conversation context. A child crash, hang, exit or stderr output cannot harm the
parent session, and a managed subagent cannot spawn nested subagents.

**Comment.** Running in-process lets an out-of-memory error, uncaught exception
or runaway loop take down the parent. Piping child stderr directly to the parent
terminal corrupts the parent display. Allowing recursive spawns lets runaway work
multiply without bound.

**Good examples.** Killing a child process leaves the parent responsive and marks
the child as exited. A hung child tool call can be aborted or stopped without
restarting the parent. Managed subagents expose no subagent tool or command.

**Bad examples.** Instantiating a subagent session inside the parent process.
Forwarding child stderr straight into the parent's stderr stream. Allowing a
subagent to spawn another subagent.

### 3. Inherit faithfully by default; isolate only what is asked

**Rule.** Unless explicitly overridden or stripped by the caller, a subagent
inherits the parent session's provider, model, thinking level, working directory,
tools and Pi resources. When a request cannot be satisfied, fail explicitly;
never substitute silently and never advertise parameter semantics that are not
implemented.

**Comment.** Silently substituting a model or hardcoding a default tool list
gives the caller an unexpected execution environment without notice. Documenting
parameter semantics that the implementation does not perform misleads both users
and models.

**Good examples.** Omitting the tools parameter keeps the user's configured
default tools (including PowerShell on Windows). Passing a read-only work-tool
list restricts work tools to that exact set (keeping the documented parent
communication tool in interactive sessions). Failing before launch when the
parent has no selected model and no override was given.

**Bad examples.** Hardcoding a default tool list when the caller omitted tools.
Silently falling back to another model when the requested model is unavailable.
Advertising `@`-reference file expansion when files are not expanded that way.

### 4. Observe and steer live without interruption; never hang without a UI

**Rule.** In an interactive terminal, the user can inspect any running or idle
subagent's live progress, send instructions (prompt, steer or follow-up), abort
it and respond to its standard extension UI requests without stopping the child
or disrupting an active parent wait. When the parent has no interactive UI, any
blocking child UI request must finish immediately rather than hang.

**Comment.** Requiring a child to stop before viewing interrupts long work.
Blocking inspection while the parent waits defeats live observability. Evicting
pending UI requests whenever any single tool call finishes drops live prompts
belonging to sibling parallel tools. Leaving blocking prompts unanswered in
non-interactive modes stalls the run until timeout.

**Good examples.** Opening the console while the parent is blocked in `wait`,
watching streaming output and tool calls, steering the child and closing the
console while `wait` continues to receive the final result. Immediately replying
with cancellation to a blocking child dialog when the parent runs in print mode.

**Bad examples.** Requiring the child to become idle or abort its turn before the
user can view output. Making the console command unavailable during a parent
wait. Clearing all pending dialogs when one of two parallel tool calls ends.

### 5. Tie lifecycle to the parent session; leave no orphans and touch nothing foreign

**Rule.** A subagent belongs only to the parent session that spawned it: it
survives extension reload without losing events; it suspends with its history
when a persistent parent quits or switches sessions, restores its record when
that parent resumes and relaunches on demand; it writes no run files to disk
when the parent has no session file; explicit stop or configured idle-turn
reclamation terminates the entire process tree and removes the run permanently
from active use (it cannot be resumed afterwards), while persistent runs retain
their read-only transcript on disk for traceability (never entering parent LLM
context) until confirmed parent removal deletes its storage; and nothing
belonging to live parents or unrecognised versions is ever deleted.

**Comment.** Persistent and ephemeral sessions need a sharp boundary: writing
ephemeral runs to disk leaks both history and storage. With multiple windows
open, a new session's file may not exist on disk yet, so pruning solely on a
missing path destroys live runs. Killing only the immediate child process leaves
grandchild shell commands orphaned in the background.

**Good examples.** Reloading extensions keeps an active subagent running with no
missed state transitions or output. Starting Pi in no-session mode keeps subagent
state purely in memory and leaves nothing on disk after exit. Stopping a subagent
terminates its spawned command tree as well as the child process. Startup pruning
skips directories whose parent process is still alive or whose schema version is
unrecognised.

**Bad examples.** Killing live subagents on reload. Persisting subagent
transcripts on disk during a no-session parent run. Deleting another live
window's subagent because its parent session file has not been flushed yet.
Force-killing only the child process and leaving background shell commands alive.

### 6. Control prompt exposure strictly without making the tool unreachable

**Rule.** Whether the tool declaration enters the system prompt follows the
configured exposure mode (`direct`, `codemode` or `deferred`, defaulting to
`direct`), without ever mutating Pi's global configuration. Whenever a non-direct
mode's required invocation carrier is inactive, the plugin declares the tool
automatically so it remains callable.

**Comment.** Defaulting to `direct` keeps a fresh installation working out of the
box. When a user opts into a lower-overhead mode, tool declarations or extra
prompt text must not leak back in. Each non-direct mode relies on its own
carrier; treating a different mechanism as equivalent leaves the tool invisible
to the model.

**Good examples.** With no config file, `direct` exposes the tool. With
`codemode` configured and active, the tool declaration stays out of the system
prompt. With `codemode` configured while only another search tool is active and
`codemode` is off, the tool is declared automatically.

**Bad examples.** Injecting extra prompt text in `codemode` or `deferred` mode.
Treating any tool-search mechanism as a valid carrier for `codemode` exposure so
the model sees no mention of the tool. Editing Pi's global configuration file to
enable a mode.

### 7. Enforce guarantees at runtime; never substitute prompts for mechanisms

**Rule.** Every behavioural boundary, state constraint and lifecycle guarantee
the plugin promises is enforced by runtime code, never by prompt text or caller
discipline. Removing or ignoring prompt instructions must not break the
guarantee.

**Comment.** Prompts can explain how to use a tool, not hold up a boundary in
place of code. Low-overhead exposure modes omit tool declarations from the
system prompt altogether, and a model may ignore instructions at any time.

**Good examples.** Reclaiming a one-shot subagent automatically through an
explicit runtime lifecycle option rather than relying on the model to stop it
afterwards. Enforcing declared tool and mode restrictions at runtime regardless
of caller phrasing.

**Bad examples.** Leaving one-shot cleanup to a prompt reminder ("remember to
stop it when done"), so ignoring the reminder leaks live subagents. Warning
against an invalid call only in prose while runtime lets it through.

## Part two: working rules

### 1. Three questions before a plan

**Rule.** Before a plan is proposed, and again before it is settled, answer three
questions about every part of it: what problem does it solve; does that problem
really exist; does it fit the design rules.

**Comment.** The questions cover motive, fact and fit. A part that fails one of
them is dropped, not reworded. Asking before proposing keeps an unfinished plan
from leaving the room; asking again before settling keeps a later edit from
moving the conclusion.

**Good examples.** Before proposing in-memory-only runs for ephemeral parents,
state that it prevents disk leaks and orphan directories, verify that no-session
parents have no session file, and check it against design rule 5.

**Bad examples.** Proposing an action with no problem behind it, such as adding a
separate native-terminal handoff path "just in case". Answering only the first
question, guessing at the second, and skipping the third.

### 2. A claim comes with its evidence

**Rule.** A conclusion or a plan comes with the evidence behind it.

**Comment.** The evidence is a repeatable command with its output, or a place in
the code. What has not been checked is marked as unchecked. Evidence stays out of
the rule text, because the rule has to stand on its own and the evidence changes
with the code.

**Good examples.** Claiming a slash command runs during a parent wait, with the
code location or test output. Claiming a line reader breaks JSON framing, with
the exact characters that trigger it.

**Bad examples.** Concluding with "should", "probably" or "usually". Writing an
unchecked behaviour as the current state. Putting line numbers or one-time
measurements into the rules themselves.

### 3. A change names what it moves

**Rule.** A plan is settled only when each part of it names what moves: a
behavioural boundary of the plugin, a shipped default, a document, a config a
user wrote, a file the plugin leaves on disk, or what the change asks of the code
that carries it — a dependency, an extra process launch. A part that names none
is a move, and says so.

**Comment.** A diff records what was edited; what people live with is what moved.

**Good examples.** Changing the default exposure names what a user with no config
now gets in the system prompt and tool list. Adding auto-resume names that
resuming a session now spawns child processes immediately. Bumping the storage
schema names that older directories are ignored rather than deleted.

**Bad examples.** "This is purely additive, nothing else changes", while changing
default behaviour for unconfigured users. "Docs are updated", which names an
artifact and nothing that moves.

### 4. Fix the failing condition, not a single surface trigger

**Rule.** When fixing a defect or handling a boundary, the plan must first name
the underlying condition that failed and cover every path that enters it. If
varying only the surface form (another error wording, another entry point or
another timing that reaches the same state) still reproduces the failure, the
plan does not stand.

**Comment.** Blocking only the one wording or timing seen today leaves the root
condition open. Every new phrasing or entry point then demands another special
case, and the gaps never close.

**Good examples.** Before fixing a send race during a transition, naming the
"session cannot accept input while transitioning" condition and covering every
event that enters that state. Detecting an unavailable capability or failure
kind through structured contracts rather than a single human-readable error
phrase.

**Bad examples.** Guarding a send race in one lifecycle hook while another hook
entering the same busy state still races. Matching one specific error string
with a regex so another wording of the same failure slips past. Proposing "add
a special case for X" without naming the condition or checking sibling entry
points.
