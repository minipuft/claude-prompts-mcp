"""Every location variable the hooks read is one `conftest` removes before each test.

A hook test that inherits one resolves the developer's own folders: `CLAUDE_PLUGIN_ROOT` set in a
shell pointed hook tests at another checkout's `server/runtime-state`.
"""

import re
from pathlib import Path

from conftest import _AMBIENT_LOCATION_VARS

HOOKS_DIR = Path(__file__).parent.parent
# A quoted variable name that says it holds a folder or a file.
LOCATION_NAME = re.compile(r'"((?:[A-Z]+_)+(?:ROOT|PATH|DIR|DATA|WORKSPACE)|extensionPath)"')


def test_every_location_variable_the_hooks_name_is_scrubbed():
    sources = [*HOOKS_DIR.glob("*.py"), *(HOOKS_DIR / "lib").glob("*.py")]
    named = {name for source in sources for name in LOCATION_NAME.findall(source.read_text(encoding="utf-8"))}

    # Positive control: the scan reads the module that resolves the folders.
    assert "CLAUDE_PLUGIN_ROOT" in named
    assert named - set(_AMBIENT_LOCATION_VARS) == set()
