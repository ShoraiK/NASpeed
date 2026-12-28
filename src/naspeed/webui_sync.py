# SPDX-FileCopyrightText: 2026 NASpeed contributors
# SPDX-License-Identifier: GPL-3.0-only
"""Synchronize the platform-served webui/ folder from webui.bz2 on startup.

The TOS platform unpacks ``webui.bz2`` only on a fresh install, so upgrades
would otherwise keep serving stale frontend files. Running this helper from
``ExecStartPre=-+`` refreshes ``webui/`` idempotently after upgrades without
writing to the install path from Debian maintainer scripts.
"""

from __future__ import annotations

import os
import shutil
import tarfile
import tempfile

MAX_ARCHIVE_BYTES = 5 * 1024 * 1024
MAX_FILE_BYTES = 5 * 1024 * 1024
MAX_FILES = 128


def _read_archive(archive_path: str) -> dict[str, bytes] | None:
    try:
        if os.path.islink(archive_path) or not os.path.isfile(archive_path):
            return None
        if os.path.getsize(archive_path) > MAX_ARCHIVE_BYTES:
            return None
        expected: dict[str, bytes] = {}
        with tarfile.open(archive_path, "r:bz2") as archive:
            for member in archive:
                if member.isdir():
                    continue
                if not member.isfile():
                    return None
                name = member.name
                while name.startswith("./"):
                    name = name[2:]
                if (
                    not name
                    or "/" in name
                    or "\\" in name
                    or "\x00" in name
                    or name in (".", "..")
                    or member.size < 0
                    or member.size > MAX_FILE_BYTES
                    or len(expected) >= MAX_FILES
                ):
                    return None
                handle = archive.extractfile(member)
                if handle is None:
                    return None
                data = handle.read(MAX_FILE_BYTES + 1)
                if len(data) > MAX_FILE_BYTES:
                    return None
                expected[name] = data
    except (OSError, tarfile.TarError, EOFError):
        return None
    if "index.html" not in expected:
        return None
    return expected


def _is_up_to_date(webui_dir: str, expected: dict[str, bytes]) -> bool:
    try:
        entries = set(os.listdir(webui_dir))
        if entries != set(expected):
            return False
        for name, data in expected.items():
            path = os.path.join(webui_dir, name)
            if os.path.islink(path) or not os.path.isfile(path):
                return False
            if os.path.getsize(path) != len(data):
                return False
            with open(path, "rb") as handle:
                if handle.read(MAX_FILE_BYTES + 1) != data:
                    return False
    except OSError:
        return False
    return True


def refresh_webui(app_dir: str = ".") -> bool:
    """Refresh ``webui/`` from ``webui.bz2`` when they differ.

    Returns ``True`` if files were replaced, or ``False`` on fresh installs
    (when ``webui/`` does not exist yet), when already up to date, or if
    validation fails.
    """
    root = os.path.realpath(app_dir)
    webui_dir = os.path.join(root, "webui")
    archive_path = os.path.join(root, "webui.bz2")

    if os.path.islink(webui_dir) or not os.path.isdir(webui_dir):
        return False
    expected = _read_archive(archive_path)
    if expected is None:
        return False
    if _is_up_to_date(webui_dir, expected):
        return False

    staging = ""
    try:
        staging = tempfile.mkdtemp(prefix=".webui.", dir=root)
        for name, data in expected.items():
            dst = os.path.join(staging, name)
            with open(dst, "wb") as handle:
                handle.write(data)
            # naspeed.service runs with UMask=0077; TOS nginx must read webui/.
            os.chmod(dst, 0o644)
        for entry in os.listdir(webui_dir):
            if entry in expected:
                continue
            full = os.path.join(webui_dir, entry)
            if os.path.islink(full) or os.path.isfile(full):
                os.unlink(full)
        for name in expected:
            os.replace(os.path.join(staging, name), os.path.join(webui_dir, name))
        return True
    except OSError:
        return False
    finally:
        if staging:
            shutil.rmtree(staging, ignore_errors=True)


def main(argv=None) -> int:
    args = list(argv or ())
    app_dir = args[0] if args else "."
    refresh_webui(app_dir)
    return 0
