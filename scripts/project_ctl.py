#!/usr/bin/env python3
"""CLI helper for Hermes Projects Hub (.hermes-project/ + .hermes.md + projects.db)."""
from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import sqlite3
import sys
import time
from pathlib import Path

CONTEXT_FILES = (".hermes.md", "HERMES.md", "AGENTS.md", "CLAUDE.md", ".cursorrules")
WRITABLE_CONTEXT_FILES = (".hermes.md", "HERMES.md")
INSTRUCTION_CHAR_LIMIT = 20_000


def hermes_home() -> Path:
    try:
        from hermes_constants import get_hermes_home
        return Path(get_hermes_home())
    except Exception:
        env = os.environ.get("HERMES_HOME")
        if env:
            return Path(env)
        return Path.home() / ".hermes"


def db_conn() -> sqlite3.Connection:
    p = hermes_home() / "projects.db"
    conn = sqlite3.connect(str(p))
    conn.row_factory = sqlite3.Row
    return conn


def find_project(key: str) -> dict:
    with db_conn() as conn:
        row = conn.execute(
            "SELECT * FROM projects WHERE id = ? OR slug = ? OR lower(name) = lower(?)",
            (key, key, key),
        ).fetchone()
    if not row:
        sys.exit(f"Project not found: {key}")
    return dict(row)


def store_dir(proj: dict) -> Path:
    root = proj.get("primary_path")
    if root and Path(root).is_dir():
        return Path(root) / ".hermes-project"
    return hermes_home() / "plugin-data" / "projects-hub" / "workspaces" / proj["id"]


def ensure_store_dir(proj: dict) -> Path:
    d = store_dir(proj)
    d.mkdir(parents=True, exist_ok=True)
    root = proj.get("primary_path")
    if root and Path(root).is_dir():
        gi = d / ".gitignore"
        if not gi.exists():
            gi.write_text("*\n", encoding="utf-8")
    return d


def read_pjson(proj: dict) -> dict:
    p = store_dir(proj) / "project.json"
    base = {"use_account_memory": True, "links": [], "pinned_files": []}
    if p.is_file():
        try:
            return {**base, **json.loads(p.read_text(encoding="utf-8"))}
        except Exception:
            pass
    return base


def write_pjson(proj: dict, data: dict) -> None:
    d = ensure_store_dir(proj)
    (d / "project.json").write_text(json.dumps(data, indent=2), encoding="utf-8")


def cmd_list(_args) -> None:
    with db_conn() as conn:
        rows = [dict(r) for r in conn.execute("SELECT * FROM projects WHERE archived = 0 ORDER BY created_at DESC").fetchall()]
    for p in rows:
        root = Path(p["primary_path"]) if p.get("primary_path") else None
        instr = next((f for f in CONTEXT_FILES if root and (root / f).is_file()), "-")
        sd = store_dir(p)
        mem = "yes" if (sd / "MEMORY.md").is_file() else "-"
        kdir = sd / "knowledge"
        kcount = len([x for x in kdir.iterdir() if x.is_file()]) if kdir.is_dir() else 0
        pjson = read_pjson(p)
        kcount += len(pjson.get("pinned_files") or [])
        lcount = len(pjson.get("links") or [])
        print(f"{p['slug']:22} instr={instr:10} mem={mem:3} knowledge={kcount:2} links={lcount:2}  {p.get('primary_path') or ''}")


def cmd_show(args) -> None:
    p = find_project(args.project)
    sd = store_dir(p)
    pjson = read_pjson(p)
    root = Path(p["primary_path"]) if p.get("primary_path") else None
    instr_file = next((f for f in CONTEXT_FILES if root and (root / f).is_file()), None)
    print(json.dumps({
        "project": p,
        "instruction_file": instr_file,
        "memory_exists": (sd / "MEMORY.md").is_file(),
        "knowledge_snippets": [x.name for x in (sd / "knowledge").iterdir() if x.is_file()] if (sd / "knowledge").is_dir() else [],
        "pinned_files": pjson.get("pinned_files") or [],
        "links": pjson.get("links") or [],
    }, indent=2))


def cmd_set_instructions(args) -> None:
    if args.file not in WRITABLE_CONTEXT_FILES:
        sys.exit(f"set-instructions only writes {', '.join(WRITABLE_CONTEXT_FILES)} (got {args.file!r})")
    if len(args.text) > INSTRUCTION_CHAR_LIMIT:
        sys.exit(f"Instructions exceed {INSTRUCTION_CHAR_LIMIT:,} character limit")
    p = find_project(args.project)
    root = Path(p["primary_path"]) if p.get("primary_path") else store_dir(p)
    root.mkdir(parents=True, exist_ok=True)
    target = root / args.file
    target.write_text(args.text, encoding="utf-8")
    print(f"Wrote {target} ({len(args.text)} chars)")


def cmd_add_memory(args) -> None:
    p = find_project(args.project)
    sd = ensure_store_dir(p)
    fp = sd / "MEMORY.md"
    existing = fp.read_text(encoding="utf-8") if fp.is_file() else "# Project Memory\n"
    stamp = time.strftime("%Y-%m-%d")
    updated = existing.rstrip() + f"\n- [{stamp}] {args.note}\n"
    fp.write_text(updated, encoding="utf-8")
    print(f"Appended to {fp}")


def cmd_add_knowledge(args) -> None:
    p = find_project(args.project)
    kdir = ensure_store_dir(p) / "knowledge"
    kdir.mkdir(parents=True, exist_ok=True)
    name = re.sub(r"[^a-zA-Z0-9._-]+", "-", Path(args.name).name)
    fp = kdir / name
    fp.write_text(args.text, encoding="utf-8")
    print(f"Saved {fp}")


def cmd_pin(args) -> None:
    p = find_project(args.project)
    root = Path(p["primary_path"])
    target = (root / args.rel_path).resolve()
    target.relative_to(root.resolve())
    if not target.is_file():
        sys.exit(f"Not a file: {target}")
    rel = str(target.relative_to(root.resolve())).replace("\\", "/")
    pjson = read_pjson(p)
    pinned = list(pjson.get("pinned_files") or [])
    if rel not in pinned:
        pinned.append(rel)
    pjson["pinned_files"] = pinned
    write_pjson(p, pjson)
    print(f"Pinned {rel}")


def _safe_rel_path(root: Path, rel: str) -> Path | None:
    if not isinstance(rel, str) or not rel:
        return None
    try:
        target = (root / rel).resolve()
        target.relative_to(root.resolve())
        return target
    except Exception:
        return None


def cmd_add_link(args) -> None:
    url = str(args.url or "").strip()
    if not url or not re.match(r"^https?://", url, re.I):
        sys.exit("URL must start with http:// or https://")
    p = find_project(args.project)
    pjson = read_pjson(p)
    raw_links = pjson.get("links")
    links = list(raw_links) if isinstance(raw_links, list) else []
    links.append({"id": secrets.token_hex(4), "label": args.label, "url": url, "added_at": int(time.time())})
    pjson["links"] = links
    write_pjson(p, pjson)
    print(f"Added link {args.label} -> {url}")


def cmd_search(args) -> None:
    p = find_project(args.project)
    sd = store_dir(p)
    pjson = read_pjson(p)
    root = Path(p["primary_path"]) if p.get("primary_path") else None
    terms = [t for t in re.split(r"\s+", args.query.lower()) if len(t) >= 2] or [args.query.lower()]
    sources = []
    if root:
        for f in CONTEXT_FILES:
            if (root / f).is_file():
                sources.append((f, (root / f).read_text(encoding="utf-8", errors="replace")))
                break
    if (sd / "MEMORY.md").is_file():
        sources.append(("MEMORY.md", (sd / "MEMORY.md").read_text(encoding="utf-8", errors="replace")))
    if (sd / "knowledge").is_dir():
        for fp in (sd / "knowledge").iterdir():
            if fp.is_file():
                sources.append((f"knowledge/{fp.name}", fp.read_text(encoding="utf-8", errors="replace")))
    for rel in pjson.get("pinned_files") or []:
        fp = _safe_rel_path(root, rel) if root else None
        if fp and fp.is_file():
            sources.append((rel, fp.read_text(encoding="utf-8", errors="replace")))
    hits = []
    for name, text in sources:
        lines = text.splitlines()
        for i, ln in enumerate(lines, 1):
            sc = sum(ln.lower().count(t) for t in terms)
            if sc > 0:
                hits.append((sc, name, i, "\n".join(lines[max(0, i-2):min(len(lines), i+2)])))
    hits.sort(key=lambda x: x[0], reverse=True)
    for sc, name, i, snip in hits[:15]:
        print(f"[{sc}] {name}:{i}\n{snip}\n---")


def cmd_discover(_args) -> None:
    with db_conn() as conn:
        existing = {str(Path(r["primary_path"]).resolve()).lower() for r in conn.execute("SELECT primary_path FROM projects WHERE primary_path IS NOT NULL").fetchall()}
    home = Path.home()
    markers = (".git", "package.json", "pyproject.toml", "Cargo.toml", "CMakeLists.txt", "go.mod")
    skip = {"AppData", "Documents", "Downloads", "Desktop", "OneDrive", "Pictures", "Music", "Videos", "node_modules", "_retired"}
    found = []
    for base in [home / r for r in ("projects", "Projects", "source/repos", "code", "dev") if (home / r).is_dir()] + [home]:
        for child in sorted(base.iterdir(), key=lambda x: x.name.lower()):
            if not child.is_dir() or child.name.startswith(".") or child.name in skip:
                continue
            res = str(child.resolve())
            if res.lower() in existing or any(p == res for _, p in found):
                continue
            if any((child / m).exists() for m in markers):
                found.append((child.name, res))
    for name, path in found:
        print(f"{name:24} {path}")


def cmd_discover_import(args) -> None:
    """Register local folders as projects through Hermes core (skips duplicates)."""
    try:
        from hermes_cli import projects_db as pdb
    except Exception as exc:
        sys.exit(f"projects-hub import needs Hermes's Python (hermes_cli not importable): {exc}")
    with pdb.connect_closing() as conn:
        for raw in args.paths:
            p = Path(raw).expanduser()
            if not p.is_dir():
                print(f"skip {raw}: not a directory")
                continue
            resolved = p.resolve()
            if pdb.find_by_primary_path(conn, str(resolved), include_archived=True) is not None:
                print(f"skip {resolved}: already registered")
                continue
            try:
                pid = pdb.create_project(conn, name=p.name, folders=[str(resolved)], primary_path=str(resolved))
                print(f"imported {p.name} -> {resolved} ({pid})")
            except Exception as exc:
                print(f"skip {resolved}: {exc}")


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list").set_defaults(fn=cmd_list)
    s = sub.add_parser("show"); s.add_argument("project"); s.set_defaults(fn=cmd_show)
    s = sub.add_parser("set-instructions"); s.add_argument("project"); s.add_argument("--file", default=".hermes.md"); s.add_argument("--text", required=True); s.set_defaults(fn=cmd_set_instructions)
    s = sub.add_parser("add-memory"); s.add_argument("project"); s.add_argument("note"); s.set_defaults(fn=cmd_add_memory)
    s = sub.add_parser("add-knowledge"); s.add_argument("project"); s.add_argument("name"); s.add_argument("--text", required=True); s.set_defaults(fn=cmd_add_knowledge)
    s = sub.add_parser("pin"); s.add_argument("project"); s.add_argument("rel_path"); s.set_defaults(fn=cmd_pin)
    s = sub.add_parser("add-link"); s.add_argument("project"); s.add_argument("label"); s.add_argument("url"); s.set_defaults(fn=cmd_add_link)
    s = sub.add_parser("search"); s.add_argument("project"); s.add_argument("query"); s.set_defaults(fn=cmd_search)
    sub.add_parser("discover").set_defaults(fn=cmd_discover)
    s = sub.add_parser("import"); s.add_argument("paths", nargs="+"); s.set_defaults(fn=cmd_discover_import)
    args = ap.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
