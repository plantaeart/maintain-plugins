import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { discoverPlugins } from "../src/core/plugin-registry";
import { cachePathFor, continuePathFor, detectHost, pluginDirFor } from "../src/core/paths";
import { RUNNING_VERSION, reloadPending } from "../src/core/self";
import { uninstallPlugin } from "../src/core/uninstall";
import { SELF_NAME, applyUpdates, buildUpdatePlan } from "../src/core/updater";
import { armRestart, restartCommand } from "../src/core/restart";
import { checkVersions, type CheckResult } from "../src/core/version-check";
import { clearContinue, consumeContinue, markContinue } from "../src/ports/continue.port";
import { lookupNpmVersion } from "../src/ports/registry.port";
import { HostPlatform } from "../src/core/types/host-platform.type";
import { isUpdateAvailable, type PluginRecord } from "../src/core/types/plugin-record.type";
import {
	EXTENSION_COMMAND_CATALOG,
	ExtensionCommand,
	ExtensionEventType,
} from "../src/core/types/extension-command.type";
import { boxBanner } from "../src/core/banner";
import { createChecklist } from "../src/core/multi-select";

/** Widget slot for the update progress row; cleared when the run ends. */
const PROGRESS_WIDGET_KEY = "maintain-plugins-progress";

/**
 * Widget slot for the session-start notice; cleared on the first message.
 *
 * A widget, not ctx.ui.notify(): notify("info") lands on a status line that the
 * host *replaces* rather than appends, so two plugins notifying at startup
 * silently clobber each other and the loser's message is simply never seen.
 * This extension's check is asynchronous, so it cannot win that race by
 * ordering alone. A widget is its own render layer and cannot be overwritten.
 */
const NOTICE_WIDGET_KEY = "maintain-plugins-notice";

/**
 * How long the notice may stay up when nothing observable dismisses it.
 *
 * Host built-in commands — `/plugin`, `/model`, `/help` — fire no event an
 * extension can observe. There is no hook for them: extensions are notified
 * about the agent loop, not about the host's own commands. Without a deadline
 * the banner would sit above the editor for the whole session after `/plugin`.
 *
 * ponytail: 20s, not a configurable setting. It only has to outlive the
 * startup burst long enough to be read; if it ever proves too short, the
 * dismissal on the first message already covers the common case.
 */
const NOTICE_TTL_MS = 20_000;

/**
 * The host's own spinner frames, reused so the progress row matches it.
 *
 * From `examples/extensions/working-indicator.ts` in the host package: the
 * host's default indicator cannot be borrowed directly, because
 * `setWorkingIndicator()` and `setWorkingMessage()` only draw while
 * `activeStatusIndicator?.kind === "working"` - that is, only while the agent
 * is streaming. A command handler runs between turns, so both are silent here.
 * A widget re-renders on every `setWidget` call, which a timer can drive.
 */
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_INTERVAL_MS = 80;

/**
 * How long a continue marker stays meaningful. It is written just before a
 * reload and read by the session that starts straight after, so anything older
 * is not that reload.
 */
const CONTINUE_MAX_AGE_MS = 10 * 60_000;

export default function maintainPluginsExtension(pi: ExtensionAPI): void {
	const host = detectHost();
	// Resolved once: the host directory does not move while the session runs.
	const pluginDir = pluginDirFor(host);
	const cacheFile = cachePathFor(host);
	const continueFile = continuePathFor(host);

	// Every check asks the registry: a session start, /maint-updates-check and
	// /maint-update-all all want what is published now, not what a cache or an
	// earlier call in this session remembers. The cache file survives only as
	// the offline fallback inside checkVersions.
	async function check(): Promise<CheckResult> {
		try {
			const discovered = await discoverPlugins(host);
			const result = await checkVersions(discovered, {
				lookup: lookupNpmVersion,
				cacheFile,
			});
			// This plugin first everywhere it is listed: it is what updates first.
			result.records.sort((a, b) => Number(b.name === SELF_NAME) - Number(a.name === SELF_NAME));
			return result;
		} catch {
			return { records: [], live: false };
		}
	}

	/** `⬆️ name: installed -> latest` — shared by the notice and both dialogs. */
	function staleRow(update: Pick<PluginRecord, "name" | "installed" | "latest">): string {
		return `⬆️ ${update.name}: ${update.installed} -> ${update.latest}`;
	}

	function formatReport({ records: checked, live, checkedAt }: CheckResult): string {
		if (checked.length === 0) {
			return `No ${host} plugins found under ${pluginDir}`;
		}
		const stale = new Set(checked.filter(isUpdateAvailable));
		const lines = checked.map((record) => {
			// A marker per line rather than a colour: ctx.ui.notify() takes only
			// info|warning|error, so the host paints every one of these the same
			// grey. A glyph is the only way to make a stale plugin scannable.
			const isStale = stale.has(record);
			const target = isStale ? ` -> ${record.latest}` : "";
			const flag = record.enabled ? "" : " (disabled)";
			const state = isStale ? "update available" : "current";
			return `  ${isStale ? "⬆️" : "·"} ${record.name}: ${record.installed}${target}  [${state}${flag}]`;
		});
		const header = `${host} plugins (${checked.length} installed, ${stale.size} update${
			stale.size === 1 ? "" : "s"
		} available)`;
		// A cached answer looks identical to a live one unless it says so, and the
		// user is about to act on it.
		let age = "";
		if (checkedAt !== undefined) {
			const minutes = Math.max(0, Math.round((Date.now() - checkedAt) / 60_000));
			age = ` from ${minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`} ago`;
		}
		const notes = [
			...(live ? [] : [`⚠️ Could not reach the registry for every plugin: showing cached versions${age}.`]),
			...(stale.size === 0 ? [] : [`Run /${ExtensionCommand.UPDATE_ALL} to update.`]),
			...(checked.some((r) => r.name === SELF_NAME && stale.has(r))
				? [`${SELF_NAME} updates first; the rest follow after a ${host === HostPlatform.Omp ? "restart" : "reload"}.`]
				: []),
		];
		return [header, ...lines, ...(notes.length > 0 ? ["", ...notes] : [])].join("\n");
	}

	/**
	 * The startup notice: a boxed title plus one row per stale plugin, capped so
	 * a machine with many stale plugins gets a summary rather than a wall of
	 * text. `formatStale` supplies the rows, so the notice and the update dialog
	 * always read the same.
	 */
	function formatStale(checked: PluginRecord[], cap = 4): string {
		const rows = checked.filter(isUpdateAvailable).map(staleRow);
		return boxBanner(staleTitle(rows.length, cap), [
			...rows.slice(0, cap),
			...(rows.length > cap ? [`… and ${rows.length - cap} more`] : []),
			`Run /${ExtensionCommand.UPDATES_CHECK} for the full list.`,
		]).join("\n");
	}

	function staleTitle(count: number, cap = 4): string {
		const shown = Math.min(count, cap);
		const rest = count > cap ? ` (showing ${shown})` : "";
		return `⬆️ ${count} plugin update${count === 1 ? "" : "s"} available${rest}`;
	}

	// The notice has done its job as soon as the user acts on the session, so it
	// leaves on any use of it: a slash command, a typed message, or a completed
	// update. turn_end only covers messages, and a command never ends a turn, so
	// waiting for it alone left the banner up for the rest of the session.
	// The expiry is cancelled here too, so an explicit dismissal does not race a
	// later clear of a widget that has since been set again.
	let expiry: NodeJS.Timeout | undefined;
	const dismissNotice = (ctx: ExtensionContext): void => {
		if (expiry !== undefined) {
			clearTimeout(expiry);
			expiry = undefined;
		}
		ctx.ui.setWidget(NOTICE_WIDGET_KEY, undefined);
	};

	/** The command that makes new plugin code take effect, per host. */
	const activateCommand = host === HostPlatform.Omp ? "/restart" : "/reload";

	/**
	 * How long after asking omp to shut down its exit still counts as that shutdown.
	 * A later exit is the user quitting after a refused shutdown, not a restart.
	 */
	const RESTART_GRACE_MS = 15_000;

	/**
	 * omp only: restart in place, the way its own `/restart` does.
	 *
	 * omp's `ctx.reload()` merely re-opens the session file and `/reload-plugins`
	 * does not re-run an extension, and neither `/restart` nor `/reload-plugins`
	 * can be sent from an extension (`sendUserMessage` hands the text to the
	 * model; verified in the TUI). What an extension can do is `shutdown()`,
	 * which runs omp's normal teardown and restores the terminal, then replace
	 * the exiting process with the same command line plus `--resume <session>`:
	 * the same pid, the same terminal, the same conversation.
	 *
	 * Undefined when the launch line cannot be rebuilt without guessing, or when
	 * the conversation is not saved and a restart would drop it; the caller then
	 * tells the user to run `/restart` themselves.
	 */
	function ompRestart(ctx: ExtensionContext): (() => void) | undefined {
		// Only the terminal UI: under rpc, print and json shutdown() does not end the
		// host, so a restart there would hang with the new plugin code never loaded.
		if (ctx.mode !== "tui") return undefined;
		const session: typeof ctx.sessionManager & { isSessionOnDisk?: () => boolean } = ctx.sessionManager;
		const unsaved = session.isSessionOnDisk?.() === false;
		const command = restartCommand({
			execPath: process.execPath,
			argv: process.argv,
			execArgv: process.execArgv,
			sessionFile: unsaved ? undefined : session.getSessionFile(),
			// `--no-session` after real chat: there is nothing to resume, so a
			// restart would greet the user with an empty session.
			unsavedConversation: unsaved && session.getEntries().length > 0,
		});
		if (command === undefined) return undefined;
		// The runtime has process.execve (Node and Bun); bun-types does not declare it.
		const runtime = process as unknown as { execve(file: string, args: string[], env: object): never };
		return () => {
			armRestart(command, RESTART_GRACE_MS, {
				now: Date.now,
				onExit: (callback) => process.once("exit", callback),
				exec: (relaunch) => runtime.execve(relaunch[0], relaunch, process.env),
				fail: (message) => process.stderr.write(`${message}\n`),
			});
			// Like omp's own /restart, an agent turn still in flight is abandoned:
			// shutdown() does not finish while it streams or retries.
			ctx.abort();
			ctx.shutdown();
		};
	}

	/**
	 * The whole update flow, shared by the command and by the session that
	 * continues it after this plugin updated itself.
	 *
	 * `reload` is only honoured on pi, whose reload re-runs every extension.
	 */
	async function updateAll(ctx: ExtensionContext, reload?: () => Promise<void>): Promise<void> {
		const { records: checked } = await check();
		const plan = buildUpdatePlan(checked);

		if (plan.updates.length === 0) {
			ctx.ui.notify(`All ${host} plugins are up to date.`, "info");
			return;
		}

		// The disk can be ahead of the code in memory: this plugin updated itself
		// and nobody reloaded. The rest then updates with the old logic, which is
		// exactly what updating itself first was meant to avoid, so say so.
		const ahead = plan.updates.some((u) => u.name === SELF_NAME) ? undefined : reloadPending(checked);
		if (ahead !== undefined) {
			ctx.ui.notify(
				`⚠️ ${SELF_NAME} ${ahead} is installed but ${RUNNING_VERSION} is still running. ` +
					`Run ${activateCommand} so the new update logic is the one in use.`,
				"warning",
			);
		}

		// Every version delta is shown before anything is written: this
		// rewrites the host's plugin manifest, and a plugin pinned for a
		// reason is the user's call, not this plugin's.
		const waitingRows = plan.deferred.map((u) => `  ${staleRow(u)}`);
		const when = host === HostPlatform.Omp ? "restart" : "reload";
		const waiting = plan.deferred.length > 0 ? [`${SELF_NAME} updates first; these follow after the ${when}:`, ...waitingRows] : [];
		// A checklist, every plugin ticked: one that cannot be updated right now
		// (pinned, broken release) is unticked instead of cancelling the whole run.
		// Hosts that cannot draw it get the all-or-nothing confirm. rpc mode
		// still has a ui.custom that returns undefined without calling the
		// factory, which is indistinguishable from Esc, so `shown` tells them apart.
		let selected = checked;
		let shown = false;
		const picked =
			typeof ctx.ui.custom === "function"
				? await ctx.ui.custom<string[] | undefined>((tui, theme, _keybindings, done) => {
						shown = true;
						return createChecklist(
							{
								title: "Update which plugins?",
								rows: plan.updates.map((u) => ({ id: u.name, label: staleRow(u) })),
								note: waiting,
							},
							() => tui.requestRender(),
							theme,
							done,
						);
					})
				: undefined;
		if (shown) {
			if (picked === undefined) {
				ctx.ui.notify("Update cancelled.", "info");
				return;
			}
			if (picked.length === 0) {
				ctx.ui.notify("Nothing selected; no plugin was updated.", "info");
				return;
			}
			// Unticked records are dropped, not flagged: applyUpdates plans again
			// from what it is given, so the self-first rule still holds.
			selected = checked.filter((record) => picked.includes(record.name));
		} else {
			const summary = plan.updates.map((u) => `  ${staleRow(u)}`).join("\n");
			const confirmed = await ctx.ui.confirm(
				"Update all plugins?",
				`${plan.updates.length} plugin(s) will be updated:\n${summary}${waiting.length > 0 ? `\n\n${waiting.join("\n")}` : ""}\n\nA backup of the manifest is kept and restored automatically if an install fails.`,
			);
			if (!confirmed) {
				ctx.ui.notify("Update cancelled.", "info");
				return;
			}
		}

		// A widget above the editor, not setWorkingMessage: the working
		// message only draws while the agent is streaming, and a command
		// handler runs between turns. An install produces no output of its
		// own, so without this a long run is an unexplained pause.
		//
		// The row is re-set on a timer so the spinner animates, because
		// setWidget calls requestRender() on every call. `text` holds the line
		// unprefixed and the glyph is added at paint time — feeding paint() its
		// own output back would prepend a second glyph every tick.
		let frame = 0;
		let text = `⬆️ Updating 0/${plan.updates.length}…`;
		const paint = () => {
			const glyph = SPINNER_FRAMES[frame % SPINNER_FRAMES.length];
			frame++;
			ctx.ui.setWidget(PROGRESS_WIDGET_KEY, [`${glyph} ${text}`]);
		};
		paint();
		const spinner = setInterval(paint, SPINNER_INTERVAL_MS);

		const result = await applyUpdates(selected, {
			pluginDirs: new Map([[host, pluginDir]]),
			onProgress: (update, index, total) => {
				text = `⬆️ Updating ${index}/${total} — ${update.name}`;
				paint();
			},
		});
		clearInterval(spinner);
		ctx.ui.setWidget(PROGRESS_WIDGET_KEY, undefined);

		if (!result.ok) {
			// The manifest has already been rolled back by applyUpdates.
			// A load failure is the actionable case: the install worked, the
			// host cannot run the new code, and the way out is to remove it.
			const unloadable = result.failures.filter((f) => f.kind === "load-failed");
			const hint =
				unloadable.length > 0
					? `\n\nRun /${ExtensionCommand.UNINSTALL_PLUGIN} to remove the plugins that can't work with ${host} anymore.`
					: "";
			ctx.ui.notify(
				`❌ Update failed, plugin manifest restored:\n${result.errors.join("\n")}${hint}`,
				"error",
			);
			return;
		}

		// The startup notice listed exactly what was just applied, so it is now
		// stale itself; leaving it would claim updates that no longer exist.
		// dismissNotice, not a bare clear, so the expiry is cancelled with it.
		dismissNotice(ctx);
		const hotReload = host === HostPlatform.Pi ? reload : undefined;
		const restart = host === HostPlatform.Omp ? ompRestart(ctx) : undefined;
		const activate = hotReload ?? restart;
		// Written when the rest has to wait for new code: the session that starts
		// next carries on with it. On pi that is after the reload below, so it is
		// written there, once the user has said yes; on omp it is written now, so a
		// manual /restart carries on as well as the one offered below.
		if (plan.deferred.length > 0 && !hotReload) await markContinue(continueFile, ctx.cwd);
		ctx.ui.notify(
			`✅ Updated ${result.applied.length} plugin(s):\n` +
				result.applied.map((u) => `  ⬆️ ${u.name} -> ${u.latest}`).join("\n") +
				(activate
					? ""
					: `\n\nRun ${activateCommand} to load ${result.applied.length === 1 ? "it" : "them"}.` +
						(plan.deferred.length > 0
							? ` The remaining ${plan.deferred.length} plugin(s) are offered for update on that start.`
							: "")),
			"info",
		);
		if (!activate) return;

		// The running session still holds the old plugin code: the extension
		// in memory, and every other extension that session started. Only a
		// reload (pi) or a restart (omp) picks up what was just written to disk.
		// The dialog names each plugin, because the whole point of the question
		// is "what am I about to load", and a bare count answers nothing.
		const omp = host === HostPlatform.Omp;
		const reloading = result.applied.map((u) => `  ${staleRow(u)}`).join("\n");
		const next =
			plan.deferred.length > 0
				? `\n\nAfter the ${omp ? "restart" : "reload"}, the remaining ${plan.deferred.length} plugin(s) are offered for update.`
				: "";
		const activateNow = await ctx.ui.confirm(
			omp ? "Restart now?" : "Reload now?",
			`${result.applied.length} plugin(s) updated. ${omp ? "Restarting keeps this session and activates" : "Reloading activates"}:\n${reloading}${next}\n\n` +
				`Or run ${activateCommand} yourself later.`,
		);
		if (!activateNow) return;
		if (hotReload) {
			if (plan.deferred.length > 0) await markContinue(continueFile, ctx.cwd);
			try {
				await hotReload();
			} catch (error) {
				// The reload that would have consumed the marker never happened.
				await clearContinue(continueFile);
				ctx.ui.notify(
					`⚠️ Reload failed (${error instanceof Error ? error.message : String(error)}). Run /reload yourself.`,
					"warning",
				);
			}
		} else {
			restart?.();
		}
	}

	// --- Commands ---

	pi.registerCommand(ExtensionCommand.UPDATES_CHECK, {
		description: EXTENSION_COMMAND_CATALOG[ExtensionCommand.UPDATES_CHECK].description,
		handler: async (_args: string, ctx: ExtensionContext) => {
			// The banner is replaced by this report, so it goes first rather than
			// sitting above the editor while the answer is already on screen.
			dismissNotice(ctx);
			ctx.ui.notify(formatReport(await check()), "info");
		},
	});

	pi.registerCommand(ExtensionCommand.UPDATE_ALL, {
		description: EXTENSION_COMMAND_CATALOG[ExtensionCommand.UPDATE_ALL].description,
		handler: (_args: string, ctx: ExtensionCommandContext) => updateAll(ctx, () => ctx.reload()),
	});

	pi.registerCommand(ExtensionCommand.UNINSTALL_PLUGIN, {
		description: EXTENSION_COMMAND_CATALOG[ExtensionCommand.UNINSTALL_PLUGIN].description,
		handler: async (_args: string, ctx: ExtensionContext) => {
			// Refresh first: the list must reflect what is installed now, not what
			// was found at startup.
			const installed = await discoverPlugins(host);
			if (installed.length === 0) {
				ctx.ui.notify(`No ${host} plugins found under ${pluginDir}.`, "info");
				return;
			}

			// Cancelling the picker is the answer, so there is no separate "never mind".
			const picked = await ctx.ui.select(
				"Remove which plugin?",
				installed.map((record) => `${record.name}@${record.installed}`),
			);
			if (picked === undefined) return;

			// Deleting is not undoable from here, so it always takes a second,
			// explicit step. Nothing is removed on a single keypress.
			const confirmed = await ctx.ui.confirm(
				`Remove ${picked}?`,
				`This runs the host's own uninstaller, which removes ${picked} from the plugin ` +
					`manifest, the lockfile and node_modules.\n\nIt is not backed up here.`,
			);
			if (!confirmed) {
				ctx.ui.notify("Cancelled; nothing was removed.", "info");
				return;
			}

			const result = await uninstallPlugin(host, picked);
			ctx.ui.notify(result.message, result.ok ? "info" : "error");
		},
	});

	// --- Lifecycle ---

	pi.on(ExtensionEventType.SessionStart, (_event: SessionStartEvent, ctx: ExtensionContext) => {
		// Detached and silent: a registry round trip must never delay or block a
		// session, and the notice only appears when something is actually stale.
		void consumeContinue(continueFile, { cwd: ctx.cwd, maxAgeMs: CONTINUE_MAX_AGE_MS })
			.then(async (resume) => {
				// This plugin just updated itself and reloaded: carry on with the
				// rest, now under the new code. The same confirmation as the
				// command, so nothing is written without a yes.
				if (resume) {
					await updateAll(ctx);
					return;
				}
				const { records: checked } = await check();
				if (!checked.some(isUpdateAvailable)) return;
				// Names the stale plugins rather than only counting them: this is the
				// one message shown without the user asking for it, so a bare
				// "1 update available" costs a follow-up command to become useful.
				// One widget holding the whole box, not one per line: separate
				// entries stack vertically and the top and bottom rules would drift
				// apart from the rows between them.
				ctx.ui.setWidget(NOTICE_WIDGET_KEY, formatStale(checked).split("\n"));
				// An expiry, because not every way of using the session is visible
				// to this extension. Host built-in commands (/plugin, /model, /help)
				// fire no event an extension can observe - there is no hook for them -
				// so the dismissal below cannot catch those, and without a deadline
				// the banner would sit above the editor for the whole session.
				expiry = setTimeout(() => {
					expiry = undefined;
					dismissNotice(ctx);
				}, NOTICE_TTL_MS);
			})
			.catch(() => {
				// Never surface a check failure on its own; the command is the
				// place where an error is actionable.
			});
	});

	pi.on(ExtensionEventType.TurnEnd, (_event: unknown, ctx: ExtensionContext) => {
		dismissNotice(ctx);
	});
}

export { HostPlatform };
