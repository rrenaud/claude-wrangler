# Claude Wrangler

See what your Claude Code sessions are doing across hosts: which ones need you,
which are working, and how your long jobs (cw-job, gpuq, Tinker) are progressing.
Click a session to jump to its tmux pane in WezTerm.

![Claude Wrangler](docs/screenshot.png)

- `wrangler-app`: the GTK window, with notifications when a session needs you or a job ends
- `claude-wrangler`: CLI (`list`, `snapshot`, `jobs`, `open`, `new`); reads hosts from `~/.config/claude-wrangler/config.json`
- `probe.py`: run on each host (locally or over ssh) to report live sessions
- `cw-job`: launch long jobs so they show up with progress and ETAs
- `extension/`: GNOME Shell panel extension
