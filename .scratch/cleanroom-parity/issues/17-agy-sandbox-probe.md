# Probe socket and spool reach from a sandboxed agy session
Type: task
Status: deferred
Blocked by: none
Phase: 1
Deferred: 2026-12-14, out of agy usage. Frontier skips deferred tickets; set Status: open to resume.

## Question
From inside a sandboxed Antigravity (agy) session, with a live unsandboxed listener: (1) can it connect to a unix socket under the bus root (<root>/bus.sock)? (2) can it create a file under <root>/spools/? Record both results and the agy version/sandbox setting. Needed because no agy doc covers unix sockets (see research/sandbox-socket-reach.md).

## HITL checklist

AFK run was blocked (auto mode refuses to launch agy with --dangerously-skip-permissions). Operator runs, outside any Claude sandbox:

1. Listener (terminal A, leave running):
   `python3 -c 'import socket,os;p="/tmp/agent-bus-501/probe-17.sock";os.path.exists(p) and os.unlink(p);s=socket.socket(socket.AF_UNIX);s.bind(p);s.listen(4);print("listening")
while 1: c,_=s.accept();print("accepted");c.sendall(b"pong\n");c.close()'`
2. Terminal B: `agy --sandbox` (interactive, approve each tool call), then ask it to run verbatim:
   1. `python3 -c "import socket;s=socket.socket(socket.AF_UNIX);s.connect('/tmp/agent-bus-501/probe-17.sock');print('CONNECT_OK',s.recv(9))"`
   2. `mkdir -p /tmp/agent-bus-501/spools && touch /tmp/agent-bus-501/spools/probe-17.tmp && echo SPOOL_OK`
   3. `echo TMPDIR=$TMPDIR; python3 -c "import tempfile;print(tempfile.gettempdir())"`
   4. `python3 -c "import socket,os;p=os.path.join(os.environ.get('TMPDIR','/tmp'),'p17.sock');s=socket.socket(socket.AF_UNIX);s.bind(p);s.listen(1);print('LISTEN_OK');os.unlink(p)"`
3. Record: each output verbatim, whether terminal A printed `accepted`, `agy --version`, and any sandbox settings in agy settings.json.
4. Clean up: `rm -f /tmp/agent-bus-501/spools/probe-17.tmp /tmp/agent-bus-501/probe-17.sock`; Ctrl-C terminal A.
