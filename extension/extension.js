// SPDX-License-Identifier: MIT
// Claude Wrangler: Claude Code sessions across hosts in the top bar.
// Polls `claude-wrangler snapshot`; clicking a session runs `claude-wrangler open`,
// which focuses its tmux pane in a terminal. Patterned on the gpuq extension.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

const CLI = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'claude-wrangler']);
const REFRESH_SECONDS = 5;
const TIMEOUT_SECONDS = 25;
const MAX_IDLE_SHOWN = 12;

const STATES = {
    ask: { glyph: '?', label: 'Waiting on you', style: 'cw-ask' },
    done: { glyph: '!', label: 'Finished, unread', style: 'cw-done' },
    busy: { glyph: '~', label: 'Working', style: 'cw-busy' },
    idle: { glyph: '·', label: 'Idle', style: 'cw-idle' },
};

function ago(seconds) {
    seconds = Math.max(0, Math.round(seconds));
    if (seconds < 90) return `${seconds}s`;
    if (seconds < 5400) return `${Math.round(seconds / 60)}m`;
    if (seconds < 172800) return `${Math.round(seconds / 3600)}h`;
    return `${Math.round(seconds / 86400)}d`;
}

function clip(text, n) {
    text = (text ?? '').replace(/\s+/g, ' ').trim();
    return text.length > n ? `${text.slice(0, n - 1)}…` : text;
}

function run(argv, cancellable = null) {
    return new Promise((resolve, reject) => {
        let proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        let timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, TIMEOUT_SECONDS, () => {
            timer = 0;
            proc.force_exit();
            return GLib.SOURCE_REMOVE;
        });
        proc.communicate_utf8_async(null, cancellable, (p, res) => {
            if (timer)
                GLib.source_remove(timer);
            try {
                let [, stdout, stderr] = p.communicate_utf8_finish(res);
                if (!p.get_successful())
                    throw new Error((stderr || '').trim().split('\n').pop() || 'command failed');
                resolve(stdout);
            } catch (e) {
                reject(e);
            }
        });
    });
}

// One session: a title line plus dim detail lines; activating it opens the session.
const SessionItem = GObject.registerClass(
class SessionItem extends PopupMenu.PopupBaseMenuItem {
    _init(session, now, onActivate) {
        super._init({ style_class: 'cw-item' });
        let state = STATES[session.state];
        let box = new St.BoxLayout({ vertical: true, x_expand: true });
        let tmux = session.tmux ? `${session.tmux.session}:${session.tmux.window_index}` : 'no tmux';
        let head = new St.BoxLayout();
        head.add_child(new St.Label({ text: `${state.glyph} `, style_class: state.style }));
        head.add_child(new St.Label({
            text: clip(session.title || session.name || session.session_id.slice(0, 8), 60),
            style_class: 'cw-title', x_expand: true,
        }));
        head.add_child(new St.Label({
            text: `  ${session.host} · ${tmux} · ${ago(now - (session.status_at || now))}`,
            style_class: 'cw-where',
        }));
        box.add_child(head);
        for (let line of this._details(session))
            box.add_child(new St.Label({ text: `    ${line}`, style_class: 'cw-detail' }));
        this.add_child(box);
        this.connect('activate', () => onActivate(session));
    }

    _details(session) {
        let lines = [];
        if (session.prompt?.length)
            lines.push(...session.prompt.slice(0, 5).map(l => clip(l, 100)));
        else if (session.state === 'done' && session.last_assistant)
            lines.push(clip(session.last_assistant, 110));
        else if (session.state === 'busy' && session.last_user)
            lines.push(`you: ${clip(session.last_user, 100)}`);
        for (let child of session.children.slice(0, 3))
            lines.push(`$ ${clip(child.cmd, 90)}  (${ago(child.age)})`);
        if (session.shells && !session.children.length)
            lines.push(`${session.shells} background shell${session.shells > 1 ? 's' : ''}`);
        for (let job of session.jobs.slice(0, 3))
            lines.push(`↳ job ${job.id}${job.host ? ` @${job.host}` : ''}`);
        return lines;
    }
});

const WranglerButton = GObject.registerClass(
class WranglerButton extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'Claude Wrangler');
        this._cancellable = new Gio.Cancellable();
        this._states = null;  // key -> state, from the previous refresh
        this._view = null;

        let box = new St.BoxLayout();
        box.add_child(new St.Label({ text: '✳', y_align: Clutter.ActorAlign.CENTER, style_class: 'cw-logo' }));
        this._counts = {};
        for (let state of ['ask', 'done', 'busy']) {
            let label = new St.Label({ text: '', y_align: Clutter.ActorAlign.CENTER, style_class: `cw-count ${STATES[state].style}` });
            this._counts[state] = label;
            box.add_child(label);
        }
        this._error = new St.Label({ text: '', y_align: Clutter.ActorAlign.CENTER, style_class: 'cw-count cw-ask' });
        box.add_child(this._error);
        this.add_child(box);

        // Rebuild only on open: rebuilding an open menu would collapse submenus under the pointer.
        this.menu.connect('open-state-changed', (menu, open) => {
            if (open)
                this._render();
        });
        this._refresh();
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, REFRESH_SECONDS, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    async _refresh() {
        if (this._busy)
            return;
        this._busy = true;
        try {
            this._view = JSON.parse(await run([CLI, 'snapshot'], this._cancellable));
            this._failure = null;
        } catch (e) {
            this._failure = e.message;
        }
        this._busy = false;
        if (this._cancellable.is_cancelled())
            return;
        this._notifyChanges();
        this._panel();
    }

    _panel() {
        let counts = this._view?.counts ?? {};
        for (let [state, label] of Object.entries(this._counts)) {
            let n = counts[state] ?? 0;
            label.text = n ? ` ${STATES[state].glyph}${n}` : '';
        }
        let down = (this._view?.hosts ?? []).filter(h => h.error).length;
        this._error.text = this._failure || down ? ' ⚠' : '';
    }

    _notifyChanges() {
        if (!this._view)
            return;
        let states = new Map(this._view.sessions.map(s => [s.key, s.state]));
        if (this._states) {
            for (let session of this._view.sessions) {
                let before = this._states.get(session.key);
                if ((session.state === 'ask' || session.state === 'done') && before && before !== session.state)
                    this._notify(session);
            }
        }
        this._states = states;
    }

    _notify(session) {
        if (!this._source) {
            this._source = new MessageTray.Source({ title: 'Claude Wrangler', iconName: 'utilities-terminal-symbolic' });
            this._source.connect('destroy', () => {
                this._source = null;
            });
            Main.messageTray.add(this._source);
        }
        let ask = session.state === 'ask';
        let body = ask ? (session.prompt ?? []).join('\n') || 'Waiting for your answer'
            : clip(session.last_assistant, 300);
        let notification = new MessageTray.Notification({
            source: this._source,
            title: `${ask ? 'Needs you' : 'Done'}: ${clip(session.title || session.name, 60)} (${session.host})`,
            body,
            urgency: ask ? MessageTray.Urgency.HIGH : MessageTray.Urgency.NORMAL,
        });
        notification.connect('activated', () => this._open(session));
        this._source.addNotification(notification);
    }

    _open(session) {
        run([CLI, 'open', session.host, session.session_id]).catch(e =>
            Main.notifyError('Claude Wrangler', `Could not open session: ${e.message}`));
        this._refreshSoon();
    }

    _refreshSoon() {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
            this._refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    _header(text) {
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem(text));
    }

    _render() {
        this.menu.removeAll();
        let view = this._view;
        if (this._failure)
            this._note(`⚠ ${this._failure}`, 'cw-ask');
        if (!view) {
            this._note('Loading…', 'cw-idle');
            return;
        }
        let now = GLib.get_real_time() / 1e6;
        for (let host of view.hosts.filter(h => h.error))
            this._note(`⚠ ${host.host}: ${clip(host.error, 80)}`, 'cw-ask');

        let idle = view.sessions.filter(s => s.state === 'idle');
        for (let state of ['ask', 'done', 'busy']) {
            let group = view.sessions.filter(s => s.state === state);
            if (!group.length)
                continue;
            this._header(`${STATES[state].label} (${group.length})`);
            for (let session of group)
                this.menu.addMenuItem(new SessionItem(session, now, s => this._open(s)));
        }
        if (idle.length) {
            let sub = new PopupMenu.PopupSubMenuMenuItem(`Idle (${idle.length})`);
            for (let session of idle.slice(0, MAX_IDLE_SHOWN))
                sub.menu.addMenuItem(new SessionItem(session, now, s => this._open(s)));
            this.menu.addMenuItem(sub);
        }
        if (!view.sessions.length)
            this._note('No Claude sessions running', 'cw-idle');

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        let fresh = new PopupMenu.PopupSubMenuMenuItem('New Claude session…');
        for (let host of view.hosts.filter(h => !h.error)) {
            for (let dir of host.recent_dirs.slice(0, 8)) {
                let short = dir.replace(GLib.get_home_dir(), '~').replace(/^\/home\/[^/]+/, '~');
                let item = new PopupMenu.PopupMenuItem(`${host.host}: ${short}`);
                item.connect('activate', () => {
                    run([CLI, 'new', host.host, dir]).catch(e =>
                        Main.notifyError('Claude Wrangler', `Could not start Claude: ${e.message}`));
                    this._refreshSoon();
                });
                fresh.menu.addMenuItem(item);
            }
        }
        this.menu.addMenuItem(fresh);
        if (view.counts.done) {
            let seen = new PopupMenu.PopupMenuItem('Mark all as read');
            seen.connect('activate', () => run([CLI, 'seen']).then(() => this._refresh()));
            this.menu.addMenuItem(seen);
        }
    }

    _note(text, style) {
        let item = new PopupMenu.PopupMenuItem(text, { reactive: false });
        item.label.add_style_class_name(style);
        this.menu.addMenuItem(item);
    }

    destroy() {
        this._cancellable.cancel();
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
        this._source?.destroy();
        super.destroy();
    }
});

export default class ClaudeWranglerExtension extends Extension {
    enable() {
        this._button = new WranglerButton();
        Main.panel.addToStatusArea(this.uuid, this._button, 0, 'right');
    }

    disable() {
        this._button?.destroy();
        this._button = null;
    }
}
