#!/usr/bin/env python3
"""one_shot.py - find what a one-shot video request points at, then edit it.

A request like

  Create a video using the One Shot Video skill. The video is about Skydive.
  You can find the footage in my Videos folder and the storyboard in the Space
  that Jason and I share.

names places instead of paths. This resolves them the way a person would
look: the usual folders for footage, the shared/cloud folders for a
storyboard, the workspace, and any folder named after the people mentioned.
It never invents a path: a place it could not find is reported, with what it
searched, so the agent can ask one short question.

Commands
  locate "<request>" [--workspace DIR] [--home DIR] [--json]
      what the request points at: subject, footage folders, storyboard, music
  build "<request>" [--workspace DIR] [--engine PATH] [--aspect 16:9]
        [--title T] [--fast] [--out DIR]
      locate, then run the video-edit engine (ve.py auto) with the storyboard

Nothing is modified: the engine reads the footage and writes under <folder>/out/.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys

VIDEO_EXT = {".mov", ".mp4", ".m4v", ".mkv", ".webm", ".avi", ".mts", ".m2ts"}
BOARD_EXT = {".md", ".markdown", ".txt", ".json", ".csv", ".pdf", ".rtf"}
BOARD_WORDS = ("storyboard", "story board", "shot list", "shotlist", "shots", "beats",
               "treatment", "script", "scene list", "edit plan", "outline")
BOARD_RE = re.compile(r"story[\s_-]?board|shot[\s_-]?list|shots|beats|treatment|script|scene[\s_-]?list|edit[\s_-]?plan|outline", re.I)

# The words people use for a folder, and where it really is (first that exists).
PLACES = {
    "videos": ["Videos", "Movies"],
    "video": ["Videos", "Movies"],
    "movies": ["Movies", "Videos"],
    "movie": ["Movies", "Videos"],
    "footage": ["Videos", "Movies", "Desktop"],
    "clips": ["Videos", "Movies"],
    "desktop": ["Desktop"],
    "downloads": ["Downloads"],
    "documents": ["Documents"],
    "pictures": ["Pictures"],
    "photos": ["Pictures"],
    "music": ["Music"],
}


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def home_dirs(home: str, names: list[str]) -> list[str]:
    return [os.path.join(home, n) for n in names if os.path.isdir(os.path.join(home, n))]


def video_files(folder: str, depth: int = 1) -> list[str]:
    """Video files directly in a folder (and one level down)."""
    out: list[str] = []
    try:
        for e in os.scandir(folder):
            if e.is_file() and os.path.splitext(e.name)[1].lower() in VIDEO_EXT:
                out.append(e.path)
            elif e.is_dir() and depth > 0:
                out += video_files(e.path, depth - 1)
    except OSError:
        pass
    return out


def named_places(text: str, home: str) -> list[str]:
    """Folders the request names in ordinary words ("my Videos folder")."""
    t = text.lower()
    found: list[str] = []
    for word, names in PLACES.items():
        if re.search(rf"\b{re.escape(word)}\b", t):
            for d in home_dirs(home, names):
                if d not in found:
                    found.append(d)
            break
    return found


def shared_roots(home: str, workspace: str) -> list[str]:
    """Where a shared Space plausibly lives: cloud drives, shared folders, the workspace."""
    roots = []
    if workspace and os.path.isdir(workspace):
        roots.append(workspace)
    for p in (
        os.path.join(home, "Library", "CloudStorage"),
        os.path.join(home, "Library", "Mobile Documents", "com~apple~CloudDocs"),
        os.path.join(home, "Dropbox"),
        os.path.join(home, "Documents"),
        os.path.join(home, "Desktop"),
        os.path.join(home, "Downloads"),
    ):
        if os.path.isdir(p):
            roots.append(p)
    return roots


def find_storyboard(text: str, roots: list[str], footage: list[str], max_depth: int = 5) -> tuple[str | None, list[str]]:
    """The storyboard file the request means, and every board-ish file seen."""
    seen: list[str] = []
    people = re.findall(r"\b([A-Z][a-z]{2,15})\b", text)
    people = [p for p in people if p.lower() not in {"create", "video", "one", "shot", "skill", "the", "you", "can", "find", "and", "space", "that", "share", "my", "folder", "about"}]
    all_roots = list(dict.fromkeys(roots + footage + [os.path.dirname(f) for f in footage]))
    for root in all_roots:
        base_depth = root.rstrip(os.sep).count(os.sep)
        for dirpath, dirnames, filenames in os.walk(root):
            if dirpath.count(os.sep) - base_depth >= max_depth:
                dirnames[:] = []
                continue
            dirnames[:] = [d for d in dirnames if not d.startswith(".") and d not in ("node_modules", "out")]
            for name in filenames:
                stem, ext = os.path.splitext(name)
                if ext.lower() not in BOARD_EXT:
                    continue
                if BOARD_RE.search(stem):
                    seen.append(os.path.join(dirpath, name))
    # A file inside a folder named after the people mentioned wins.
    if people:
        tagged = [f for f in seen if any(p.lower() in f.lower() for p in people)]
        if tagged:
            return sorted(tagged, key=lambda f: (BOARD_RE.search(os.path.basename(f)) is None, len(f)))[0], seen
    if not seen:
        return None, seen
    return sorted(seen, key=lambda f: (BOARD_RE.search(os.path.basename(f)) is None, len(f)))[0], seen


def subject_of(text: str) -> str:
    m = re.search(r"(?i)\b(?:video|film|clip|edit)\s+(?:is\s+)?about\s+([^.,;\n]+)", text)
    if not m:
        m = re.search(r"(?i)\babout\s+([^.,;\n]+)", text)
    if not m:
        return ""
    sub = m.group(1).strip().strip("\"'")
    return sub[:80]


def locate(text: str, workspace: str, home: str) -> dict:
    places = named_places(text, home)
    footage: list[str] = []
    for d in places:
        if video_files(d):
            footage.append(d)
    if not footage and workspace and video_files(workspace):
        footage.append(workspace)
    roots = shared_roots(home, workspace)
    board, seen = find_storyboard(text, roots, footage)
    unresolved = []
    if not footage:
        unresolved.append("footage folder: none of the usual folders has video files" + (f" (looked in {', '.join(places) or home})" if places else ""))
    if not board:
        unresolved.append("storyboard: no storyboard/shot-list file found in " + (", ".join(roots) or "the usual folders"))
    return {
        "subject": subject_of(text),
        "footage": footage,
        "storyboard": board,
        "storyboardCandidates": seen[:20],
        "searched": roots,
        "unresolved": unresolved,
    }


def print_human(found: dict) -> None:
    print(f"Subject: {found['subject'] or '(not stated)'}")
    if found["footage"]:
        for d in found["footage"]:
            print(f"Footage: {d} ({len(video_files(d))} video file(s))")
    if found["storyboard"]:
        print(f"Storyboard: {found['storyboard']}")
    elif found["storyboardCandidates"]:
        print("Storyboard candidates (ask which):")
        for f in found["storyboardCandidates"]:
            print(f"  - {f}")
    for u in found["unresolved"]:
        print(f"Not found: {u}")


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(prog="one_shot.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("locate", "build"):
        p = sub.add_parser(name)
        p.add_argument("request")
        p.add_argument("--workspace", default=os.getcwd())
        p.add_argument("--home", default=os.path.expanduser("~"))
        p.add_argument("--json", action="store_true")
        if name == "build":
            p.add_argument("--engine", help="path to ve.py (default: this repo's video-edit skill)")
            p.add_argument("--aspect", default="16:9")
            p.add_argument("--title")
            p.add_argument("--out")
            p.add_argument("--fast", action="store_true")
    a = ap.parse_args(argv)
    found = locate(a.request, a.workspace, a.home)
    if a.cmd == "locate":
        print(json.dumps(found, indent=1) if a.json else "", end="")
        if not a.json:
            print_human(found)
        return 0
    if not found["footage"]:
        print_human(found)
        log("No footage folder found: say what was searched and ask where the clips are.")
        return 2
    engine = a.engine
    if not engine:
        here = os.path.dirname(os.path.abspath(__file__))
        engine = os.path.normpath(os.path.join(here, "..", "..", "video-edit", "scripts", "ve.py"))
    if not os.path.isfile(engine):
        log(f"ve.py not found at {engine}; pass --engine.")
        return 2
    folder = found["footage"][0]
    brief = found["subject"] or os.path.basename(folder)
    cmd = [sys.executable, engine, "auto", folder, "--brief", brief, "--aspect", a.aspect]
    if found["storyboard"]:
        cmd += ["--storyboard", found["storyboard"]]
    if a.title:
        cmd += ["--title", a.title]
    if a.out:
        cmd += ["--out", a.out]
    if a.fast:
        cmd += ["--fast"]
    log("running: " + " ".join(cmd))
    return subprocess.call(cmd)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
