"""Report the live Claude Code sessions on this host as JSON.

Standard library only; runs locally or piped over `ssh host python3 - < probe.py`.
For each running session (~/.claude/sessions/<pid>.json whose pid is alive) it
reports Claude's own status, where it lives in tmux, whether a prompt on screen
is blocking it, what processes it has running, and the last exchange from its
transcript. Also lists recently used working directories, for "new session".
"""
import glob
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

HOME = Path.home()
CLAUDE = HOME / '.claude'
TITLE = re.compile(r'^[✳⠀-⣿✻✽✶✢·*]\s*(.+)$')
# A selection prompt Claude is blocked on: permission dialogs and AskUserQuestion.
PROMPT_MARKERS = re.compile(r'Do you want to|Would you like to|Enter to select|Esc to cancel|\(y/n\)', re.I)
OPTION = re.compile(r'^\s*(?:❯\s*)?\d+\.\s+\S')
SHELLS = re.compile(r'(\d+) shells?\b')
ANSI = re.compile(r'\x1b\[[0-9;?]*[A-Za-z]')
WRAPPER_EVAL = re.compile(r"&& eval '(.*)' < /dev/null", re.S)
CLK_TCK = os.sysconf('SC_CLK_TCK')


def tmux(*args):
    try:
        proc = subprocess.run(['tmux', *args], capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return proc.stdout if proc.returncode == 0 else None


def boot_time():
    with open('/proc/stat') as f:
        for line in f:
            if line.startswith('btime '):
                return int(line.split()[1])
    return 0


def process_table():
    """{pid: (ppid, start_epoch, argv)} for every process we can read."""
    btime = boot_time()
    table = {}
    for entry in os.listdir('/proc'):
        if not entry.isdigit():
            continue
        try:
            with open(f'/proc/{entry}/stat') as f:
                stat = f.read()
            with open(f'/proc/{entry}/cmdline', 'rb') as f:
                argv = [a.decode(errors='replace') for a in f.read().split(b'\0') if a]
        except OSError:
            continue
        fields = stat[stat.rfind(')') + 2:].split()
        table[int(entry)] = (int(fields[1]), btime + int(fields[19]) / CLK_TCK, argv)
    return table


def children_of(pid, table, claude_start):
    """Commands the session has running: its tool calls and background shells, not MCP servers."""
    kids = []
    now = time.time()
    for child, (ppid, start, argv) in table.items():
        if ppid != pid or not argv:
            continue
        line = ' '.join(argv)
        match = WRAPPER_EVAL.search(line)
        if match:
            cmd = match.group(1).replace("'\"'\"'", "'")
        elif start - claude_start < 20:
            continue  # started with the session: an MCP server or helper
        else:
            cmd = line
        cmd = ' '.join(cmd.split())
        kids.append({'pid': child, 'cmd': cmd[:300], 'age': round(now - start)})
    return sorted(kids, key=lambda k: k['age'])


def tmux_state():
    panes = {}
    out = tmux('list-panes', '-a', '-F',
               '#{pane_id}\t#{session_name}\t#{window_id}\t#{window_index}\t#{window_name}\t'
               '#{window_active}\t#{session_attached}\t#{pane_title}\t#{@st}')
    for line in (out or '').splitlines():
        parts = line.split('\t')
        if len(parts) == 9:
            pane, session, wid, widx, wname, active, attached, title, st = parts
            panes[pane] = {'pane': pane, 'session': session, 'window_id': wid, 'window_index': int(widx),
                           'window_name': wname, 'window_active': active == '1',
                           'session_attached': int(attached or 0), 'pane_title': title, 'st': st}
    clients = {}
    out = tmux('list-clients', '-F', '#{client_session}\t#{client_activity}')
    for line in (out or '').splitlines():
        if '\t' in line:
            session, activity = line.split('\t')
            clients[session] = max(clients.get(session, 0), int(activity or 0))
    return panes, clients


def draft_text(lines):
    """Text typed into Claude's input box but not sent: the lines between its last two rules."""
    plain = [ANSI.sub('', l).strip() for l in lines]
    rules = [i for i, l in enumerate(plain) if l and set(l) <= set('─━')]
    if len(rules) < 2:
        return None
    raw = [l.strip() for l in lines[rules[-2] + 1:rules[-1]]]
    box = [ANSI.sub('', l).strip() for l in raw]
    if not box or not box[0].startswith('❯'):
        return None
    text = ' '.join([box[0][1:].strip()] + box[1:]).strip()
    if not text:
        return None
    # Claude's own prompt suggestion is drawn dim (SGR 2); what you typed is not.
    suggested = bool(re.match(r'(\x1b\[[0-9;]*m)*❯\s*(\x1b\[[0-9;]*m)*\x1b\[2m', raw[0].replace('\xa0', ' ')))
    return {'text': text[:300], 'suggestion': suggested}


def screen(pane):
    """(blocking prompt lines or None, background shell count, unsent draft) from the pane's visible text."""
    styled = [l.rstrip() for l in (tmux('capture-pane', '-e', '-p', '-t', pane) or '').splitlines()]
    styled = [l for l in styled if ANSI.sub('', l).strip()][-30:]
    tail = [ANSI.sub('', l) for l in styled]
    shells = 0
    for line in tail[-3:]:
        match = SHELLS.search(line)
        if match:
            shells = int(match.group(1))
    prompt = None
    if any(PROMPT_MARKERS.search(l) for l in tail[-12:]) and any(OPTION.match(l) for l in tail[-12:]):
        first = next(i for i, l in enumerate(tail) if OPTION.match(l))
        keep = [l.strip() for l in tail[max(0, first - 4):first + 4] if not set(l.strip()) <= set('─━═│ ')]
        prompt = keep[-8:]
    return prompt, shells, draft_text(styled)


def transcript(session_id):
    paths = glob.glob(str(CLAUDE / 'projects' / '*' / f'{session_id}.jsonl'))
    if not paths:
        return {}
    path = max(paths, key=os.path.getmtime)
    size = os.path.getsize(path)
    with open(path, 'rb') as f:
        f.seek(max(0, size - 768 * 1024))
        lines = f.read().decode(errors='replace').splitlines()
    out = {'mtime': os.path.getmtime(path)}
    for line in reversed(lines):
        if 'last_user' in out and 'last_assistant' in out and 'title' in out:
            break
        if '"custom-title"' in line or '"ai-title"' in line:
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            title = entry.get('customTitle') or entry.get('aiTitle')
            if title and 'title' not in out:
                out['title'] = title
            continue
        if '"type":"user"' not in line and '"type":"assistant"' not in line:
            continue
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if entry.get('isMeta') or entry.get('isSidechain'):
            continue
        content = (entry.get('message') or {}).get('content')
        if isinstance(content, str):
            texts = [content]
        elif isinstance(content, list):
            texts = [c.get('text', '') for c in content if isinstance(c, dict) and c.get('type') == 'text']
        else:
            continue
        text = ' '.join(t.strip() for t in texts if t.strip())
        if not text:
            continue
        key = 'last_user' if entry.get('type') == 'user' else 'last_assistant'
        if key == 'last_user' and text.startswith('<'):
            continue  # command echoes, system reminders, task notifications
        if key not in out:
            out[key] = text[:600]
            out[key + '_at'] = entry.get('timestamp')
    return out


def recent_dirs(limit=12):
    files = sorted(glob.glob(str(CLAUDE / 'projects' / '*' / '*.jsonl')), key=os.path.getmtime, reverse=True)
    dirs = []
    for path in files[:60]:
        try:
            with open(path, errors='replace') as f:
                for _, line in zip(range(40), f):
                    match = re.search(r'"cwd":"([^"]+)"', line)
                    if match:
                        if match.group(1) not in dirs and os.path.isdir(match.group(1)):
                            dirs.append(match.group(1))
                        break
        except OSError:
            continue
        if len(dirs) >= limit:
            break
    return dirs


def main():
    table = process_table()
    panes, clients = tmux_state()
    sessions = []
    for path in (CLAUDE / 'sessions').glob('*.json'):
        try:
            info = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        pid = info.get('pid')
        if pid not in table:
            continue
        started = info.get('startedAt', 0) / 1000
        session = {
            'session_id': info.get('sessionId'), 'pid': pid, 'name': info.get('name'),
            'cwd': info.get('cwd'), 'kind': info.get('kind'), 'status': info.get('status'),
            'status_at': (info.get('statusUpdatedAt') or info.get('updatedAt') or 0) / 1000,
            'started_at': started, 'tmux': None, 'prompt': None, 'shells': 0, 'draft': None,
            'children': children_of(pid, table, table[pid][1]),
        }
        pane_id = (info.get('tmux') or '').rsplit('.', 1)[-1]
        pane = panes.get(pane_id)
        if pane:
            # You are looking at it if its window is the active one in a session a client is attached to.
            pane['viewed_at'] = clients.get(pane['session'], 0) if pane['window_active'] else 0
            session['tmux'] = pane
            session['prompt'], session['shells'], session['draft'] = screen(pane_id)
            match = TITLE.match(pane['pane_title'])
            if match:
                session['title'] = match.group(1).strip()
        tx = transcript(session['session_id'])
        session['title'] = session.get('title') or tx.get('title')
        session.update({k: v for k, v in tx.items() if k != 'title'})
        sessions.append(session)
    json.dump({'host': os.uname().nodename, 'now': time.time(), 'sessions': sessions,
               'recent_dirs': recent_dirs()}, sys.stdout)


main()
