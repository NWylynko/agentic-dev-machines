#!/usr/bin/env python3
"""Runs a command in a pseudo-terminal and answers its questions.

Usage: pty-dialogue.py DIALOGUE_JSON -- COMMAND...
DIALOGUE_JSON is a list of [expected text, answer] pairs: wait until the output
shows the text, then type the answer. Prints everything the command wrote and
exits with its exit code. Fails (exit 99) when an expected text never comes.
"""
import json
import os
import pty
import select
import sys
import time

dialogue = json.loads(sys.argv[1])
command = sys.argv[sys.argv.index("--") + 1:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(command[0], command)

output = b""


def read_some(deadline):
    global output
    remaining = None if deadline is None else max(0.0, deadline - time.time())
    ready, _, _ = select.select([fd], [], [], remaining)
    if not ready:
        return False
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        return None
    if not chunk:
        return None
    output += chunk
    return True


seen = 0
for expected, answer in dialogue:
    deadline = time.time() + 20
    while True:
        index = output.find(expected.encode(), seen)
        if index != -1:
            seen = index + len(expected)
            break
        if time.time() > deadline or read_some(deadline) is None:
            sys.stdout.write(output.decode(errors="replace"))
            sys.stdout.write(f"\n[pty-dialogue: never saw {expected!r}]\n")
            os.kill(pid, 9)
            sys.exit(99)
    os.write(fd, answer.encode())

# Until the command closes the terminal, however long it takes: its last lines
# say why it failed.
while read_some(None):
    pass
_, status = os.waitpid(pid, 0)
sys.stdout.write(output.decode(errors="replace"))
sys.exit(os.waitstatus_to_exitcode(status))
