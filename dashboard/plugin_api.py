"""Projects Hub backend API — mounted by Hermes at /api/plugins/projects-hub.

Provides Claude Desktop Projects feature parity + Hermes-native upgrades:
- Project Instructions synced to real .hermes.md / AGENTS.md / CLAUDE.md files
- Project-scoped Memory (.hermes-project/MEMORY.md + account memory toggle)
- Project Knowledge Base (.hermes-project/knowledge/ + pinned repo files + token meter)
- Local RAG / full-text search across project knowledge, memory, and instructions
- Reference Links (.hermes-project/project.json)
- Starred/pinned projects & overview metadata (git status, counts)
- Kanban task listing & quick-creation linked to project
"""
from __future__ import annotations

import json
import os
import re
import secrets
import subprocess
import time
from dataclasses import asdict
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, Query
from fastapi.responses import JSONResponse

router = APIRouter()

# Read order matches Hermes's project-context discovery (references/project-context-files.md).
# The first match wins; only the first two are written by this hub.
CONTEXT_FILES = (".hermes.md", "HERMES.md", "AGENTS.md", "CLAUDE.md", ".cursorrules")
WRITABLE_CONTEXT_FILES = (".hermes.md", "HERMES.md")
INSTRUCTION_CHAR_LIMIT = 20_000
CONTEXT_BUDGET_TOKENS = 200_000
RAG_THRESHOLD_RATIO = 0.40
MAX_KNOWLEDGE_BYTES = 2 * 1024 * 1024  # 2 MB per file


def _hermes_home() -> Path:
    try:
        from hermes_constants import get_hermes_home
        return Path(get_hermes_home())
    except Exception:
        env = os.environ.get("HERMES_HOME")
        if env:
            return Path(env)
        return Path.home() / ".hermes"


def _plugin_data_dir() -> Path:
    d = _hermes_home() / "plugin-data" / "projects-hub"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _global_meta_path() -> Path:
    return _plugin_data_dir() / "meta.json"


def _read_global_meta() -> dict[str, Any]:
    p = _global_meta_path()
    if not p.exists():
        return {"starred": [], "prefs": {}}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            data.setdefault("starred", [])
            data.setdefault("prefs", {})
            return data
    except Exception:
        pass
    return {"starred": [], "prefs": {}}


def _write_global_meta(data: dict[str, Any]) -> None:
    p = _global_meta_path()
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
    tmp.replace(p)


def _get_project(project_id: str) -> dict[str, Any] | None:
    from hermes_cli import projects_db as pdb
    with pdb.connect_closing() as conn:
        proj = pdb.get_project(conn, project_id)
        return proj.to_dict() if proj else None


def _list_projects() -> list[dict[str, Any]]:
    from hermes_cli import projects_db as pdb
    with pdb.connect_closing() as conn:
        return [p.to_dict() for p in pdb.list_projects(conn, include_archived=True)]


def _project_root(proj: dict[str, Any]) -> Path | None:
    raw = proj.get("primary_path")
    if not raw:
        folders = proj.get("folders") or []
        if folders:
            raw = folders[0].get("path")
    if not raw:
        return None
    p = Path(raw)
    return p if p.exists() and p.is_dir() else None


def _project_store_dir(proj: dict[str, Any]) -> Path:
    """Where .hermes-project/ lives: inside primary_path if present, else plugin-data/<id>."""
    root = _project_root(proj)
    if root is not None:
        d = root / ".hermes-project"
    else:
        d = _plugin_data_dir() / "workspaces" / str(proj["id"])
    return d


def _ensure_store_dir(proj: dict[str, Any]) -> Path:
    d = _project_store_dir(proj)
    d.mkdir(parents=True, exist_ok=True)
    if _project_root(proj) is not None:
        gi = d / ".gitignore"
        if not gi.exists():
            gi.write_text("*\n", encoding="utf-8")
    return d


def _sanitize_links(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    clean: list[dict[str, Any]] = []
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        url = entry.get("url")
        if not isinstance(url, str) or not re.match(r"^https?://", url.strip(), re.I):
            continue
        clean.append(entry)
    return clean


def _read_project_json(proj: dict[str, Any]) -> dict[str, Any]:
    p = _project_store_dir(proj) / "project.json"
    default = {"use_account_memory": True, "links": [], "pinned_files": []}
    if not p.exists():
        return default
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            merged = {**default, **data}
            merged["links"] = _sanitize_links(merged.get("links"))
            if not isinstance(merged.get("pinned_files"), list):
                merged["pinned_files"] = []
            return merged
    except Exception:
        pass
    return default


def _write_project_json(proj: dict[str, Any], data: dict[str, Any]) -> None:
    d = _ensure_store_dir(proj)
    p = d / "project.json"
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
    tmp.replace(p)


def _est_tokens(text: str) -> int:
    return max(1, len(text) // 4) if text else 0


def _safe_rel_path(root: Path, rel: str) -> Path | None:
    try:
        target = (root / rel).resolve()
        root_res = root.resolve()
        target.relative_to(root_res)
        return target
    except Exception:
        return None


def _read_instructions(proj: dict[str, Any]) -> dict[str, Any]:
    root = _project_root(proj)
    found: list[dict[str, Any]] = []
    active_file = None
    active_content = ""
    active_mtime = None
    if root is not None:
        for fname in CONTEXT_FILES:
            fp = root / fname
            if fp.is_file():
                try:
                    txt = fp.read_text(encoding="utf-8", errors="replace")
                    st = fp.stat()
                    found.append({
                        "name": fname,
                        "size": st.st_size,
                        "chars": len(txt),
                        "updated_at": int(st.st_mtime),
                    })
                    if active_file is None:
                        active_file = fname
                        active_content = txt
                        active_mtime = int(st.st_mtime)
                except Exception:
                    pass
    else:
        fp = _project_store_dir(proj) / "instructions.md"
        if fp.is_file():
            active_file = "instructions.md"
            active_content = fp.read_text(encoding="utf-8", errors="replace")
            active_mtime = int(fp.stat().st_mtime)
            found.append({"name": active_file, "size": fp.stat().st_size, "chars": len(active_content), "updated_at": active_mtime})

    return {
        "active_file": active_file or ".hermes.md",
        "exists": active_file is not None,
        "content": active_content,
        "chars": len(active_content),
        "char_limit": INSTRUCTION_CHAR_LIMIT,
        "est_tokens": _est_tokens(active_content),
        "updated_at": active_mtime,
        "found_files": found,
        "has_folder": root is not None,
    }


def _read_memory(proj: dict[str, Any], pjson: dict[str, Any]) -> dict[str, Any]:
    fp = _project_store_dir(proj) / "MEMORY.md"
    content = ""
    updated_at = None
    if fp.is_file():
        content = fp.read_text(encoding="utf-8", errors="replace")
        updated_at = int(fp.stat().st_mtime)
    return {
        "path": str(fp),
        "exists": fp.is_file(),
        "content": content,
        "chars": len(content),
        "est_tokens": _est_tokens(content),
        "updated_at": updated_at,
        "use_account_memory": bool(pjson.get("use_account_memory", True)),
    }


def _read_knowledge(proj: dict[str, Any], pjson: dict[str, Any]) -> dict[str, Any]:
    items: list[dict[str, Any]] = []
    total_tokens = 0
    total_bytes = 0

    kdir = _project_store_dir(proj) / "knowledge"
    if kdir.is_dir():
        for fp in sorted(kdir.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True):
            if not fp.is_file():
                continue
            st = fp.stat()
            if st.st_size > MAX_KNOWLEDGE_BYTES:
                continue
            try:
                txt = fp.read_text(encoding="utf-8", errors="replace")
            except Exception:
                txt = ""
            toks = _est_tokens(txt)
            total_tokens += toks
            total_bytes += st.st_size
            items.append({
                "id": f"k:{fp.name}",
                "name": fp.name,
                "kind": "snippet",
                "rel_path": fp.name,
                "size_bytes": st.st_size,
                "est_tokens": toks,
                "updated_at": int(st.st_mtime),
                "preview": txt[:180].replace("\n", " ").strip(),
            })

    root = _project_root(proj)
    for rel in pjson.get("pinned_files") or []:
        if not root or not isinstance(rel, str):
            continue
        fp = _safe_rel_path(root, rel)
        if not fp or not fp.is_file():
            continue
        st = fp.stat()
        if st.st_size > MAX_KNOWLEDGE_BYTES:
            continue
        try:
            txt = fp.read_text(encoding="utf-8", errors="replace")
        except Exception:
            txt = ""
        toks = _est_tokens(txt)
        total_tokens += toks
        total_bytes += st.st_size
        items.append({
            "id": f"p:{rel}",
            "name": fp.name,
            "kind": "pinned",
            "rel_path": rel,
            "size_bytes": st.st_size,
            "est_tokens": toks,
            "updated_at": int(st.st_mtime),
            "preview": txt[:180].replace("\n", " ").strip(),
        })

    ratio = min(1.0, total_tokens / CONTEXT_BUDGET_TOKENS) if CONTEXT_BUDGET_TOKENS else 0.0
    return {
        "items": items,
        "count": len(items),
        "total_bytes": total_bytes,
        "total_tokens": total_tokens,
        "budget_tokens": CONTEXT_BUDGET_TOKENS,
        "usage_pct": round(ratio * 100, 1),
        "rag_mode": ratio >= RAG_THRESHOLD_RATIO,
    }


def _git_info(root: Path | None) -> dict[str, Any]:
    if root is None or not (root / ".git").exists():
        return {"is_repo": False, "branch": None, "dirty": 0}
    try:
        br = subprocess.run(
            ["git", "-C", str(root), "rev-parse", "--abbrev-ref", "HEAD"],
            capture_output=True, text=True, timeout=2,
        )
        branch = br.stdout.strip() if br.returncode == 0 else None
        st = subprocess.run(
            ["git", "-C", str(root), "status", "--porcelain"],
            capture_output=True, text=True, timeout=2,
        )
        dirty = len([ln for ln in st.stdout.splitlines() if ln.strip()]) if st.returncode == 0 else 0
        return {"is_repo": True, "branch": branch, "dirty": dirty}
    except Exception:
        return {"is_repo": True, "branch": None, "dirty": 0}


def _load_kanban_rows() -> tuple[bool, list[dict[str, Any]]]:
    try:
        from hermes_cli import kanban_db as kdb
        from hermes_cli import kanban_db_connect as kdbc
    except Exception:
        return False, []
    try:
        with kdbc.connect_closing() as conn:
            tasks = kdb.list_tasks(conn, limit=200, order_by="created-desc")
        return True, [asdict(t) for t in tasks]
    except Exception:
        return False, []


def _is_within_root(root_path: Path | None, candidate: str) -> bool:
    if root_path is None or not candidate:
        return False
    try:
        return Path(candidate).resolve().is_relative_to(root_path)
    except Exception:
        return False


def _read_kanban_tasks(proj: dict[str, Any], preloaded: tuple[bool, list[dict[str, Any]]] | None = None) -> dict[str, Any]:
    avail, rows = preloaded if preloaded is not None else _load_kanban_rows()
    if not avail:
        return {"available": False, "tasks": [], "total": 0, "counts": {}}
    slug = str(proj.get("slug") or "").lower()
    pid = str(proj.get("id") or "")
    board_slug = str(proj.get("board_slug") or "").lower()
    primary_raw = str(proj.get("primary_path") or "").strip()
    try:
        root_path = Path(primary_raw).resolve() if primary_raw else None
    except Exception:
        root_path = None

    matched = []
    counts: dict[str, int] = {}
    for d in rows:
        t_proj = str(d.get("project_id") or d.get("project") or "").lower()
        t_tenant = str(d.get("tenant") or "").lower()
        t_ws = str(d.get("workspace_path") or "").strip()
        if (
            (pid and t_proj == pid.lower())
            or (slug and (t_proj == slug or t_tenant == slug))
            or (board_slug and t_tenant == board_slug)
            or _is_within_root(root_path, t_ws)
        ):
            st = str(d.get("status") or "todo")
            counts[st] = counts.get(st, 0) + 1
            matched.append({
                "id": d.get("id"),
                "title": d.get("title"),
                "status": st,
                "assignee": d.get("assignee"),
                "priority": d.get("priority"),
                "updated_at": d.get("completed_at") or d.get("started_at") or d.get("created_at"),
            })
    return {"available": True, "tasks": matched[:30], "total": len(matched), "counts": counts}


@router.get("/meta")
def get_meta():
    meta = _read_global_meta()
    projects = _list_projects()
    kanban_rows = _load_kanban_rows()
    summaries = {}
    for proj in projects:
        pid = proj["id"]
        root = _project_root(proj)
        pjson = _read_project_json(proj)
        instr = _read_instructions(proj)
        mem = _read_memory(proj, pjson)
        know = _read_knowledge(proj, pjson)
        git = _git_info(root)
        kb = _read_kanban_tasks(proj, preloaded=kanban_rows)
        summaries[pid] = {
            "has_instructions": instr["exists"],
            "instruction_file": instr["active_file"],
            "has_memory": mem["exists"] and bool(mem["content"].strip()),
            "knowledge_count": know["count"],
            "knowledge_tokens": know["total_tokens"],
            "usage_pct": know["usage_pct"],
            "rag_mode": know["rag_mode"],
            "links_count": len(pjson.get("links") or []),
            "git": git,
            "kanban_open": sum(v for k, v in (kb.get("counts") or {}).items() if k != "done"),
        }
    return {"starred": meta.get("starred", []), "summaries": summaries}


@router.post("/workspace/{project_id}/star")
def toggle_star(project_id: str, body: dict = Body(default={})):
    meta = _read_global_meta()
    starred = list(meta.get("starred") or [])
    want = body.get("starred")
    if want is None:
        want = project_id not in starred
    if want and project_id not in starred:
        starred.append(project_id)
    elif not want and project_id in starred:
        starred.remove(project_id)
    meta["starred"] = starred
    _write_global_meta(meta)
    return {"starred": starred, "is_starred": project_id in starred}


@router.get("/workspace/{project_id}")
def get_workspace(project_id: str):
    proj = _get_project(project_id)
    if not proj:
        return JSONResponse({"error": {"code": "not_found", "message": "Project not found"}}, status_code=404)
    meta = _read_global_meta()
    pjson = _read_project_json(proj)
    root = _project_root(proj)
    return {
        "project": proj,
        "is_starred": project_id in (meta.get("starred") or []),
        "instructions": _read_instructions(proj),
        "memory": _read_memory(proj, pjson),
        "knowledge": _read_knowledge(proj, pjson),
        "links": pjson.get("links") or [],
        "git": _git_info(root),
        "kanban": _read_kanban_tasks(proj),
    }


@router.post("/workspace/{project_id}/instructions")
def save_instructions(project_id: str, body: dict = Body(...)):
    """Save the project's standing instructions.

    Only Hermes' own context files are written here. Context files belonging to
    other agent tools (AGENTS.md, CLAUDE.md, .cursorrules) are read for display
    but never rewritten by this hub, so a repository shared with other tools
    keeps its own text untouched.
    """
    proj = _get_project(project_id)
    if not proj:
        return JSONResponse({"error": {"code": "not_found", "message": "Project not found"}}, status_code=404)
    content = str(body.get("content") or "")
    if len(content) > INSTRUCTION_CHAR_LIMIT:
        return JSONResponse(
            {"error": {"code": "invalid_input", "message": f"Instructions exceed {INSTRUCTION_CHAR_LIMIT:,} character limit"}},
            status_code=400,
        )
    filename = str(body.get("filename") or ".hermes.md").strip()
    if filename not in WRITABLE_CONTEXT_FILES:
        return JSONResponse(
            {"error": {"code": "invalid_input", "message": f"Only {', '.join(WRITABLE_CONTEXT_FILES)} can be saved from this hub"}},
            status_code=400,
        )
    root = _project_root(proj)
    if root is not None:
        target = root / filename
    else:
        d = _project_store_dir(proj)
        d.mkdir(parents=True, exist_ok=True)
        target = d / "instructions.md"
    target.write_text(content, encoding="utf-8")
    return {"ok": True, "instructions": _read_instructions(proj)}


@router.post("/workspace/{project_id}/memory")
def save_memory(project_id: str, body: dict = Body(...)):
    proj = _get_project(project_id)
    if not proj:
        return JSONResponse({"error": {"code": "not_found", "message": "Project not found"}}, status_code=404)
    pjson = _read_project_json(proj)
    if "use_account_memory" in body:
        pjson["use_account_memory"] = bool(body["use_account_memory"])
        _write_project_json(proj, pjson)
    if "content" in body:
        d = _ensure_store_dir(proj)
        (d / "MEMORY.md").write_text(str(body.get("content") or ""), encoding="utf-8")
    return {"ok": True, "memory": _read_memory(proj, pjson)}


@router.get("/workspace/{project_id}/knowledge/read")
def read_knowledge_item(project_id: str, item_id: str = Query(...)):
    proj = _get_project(project_id)
    if not proj:
        return JSONResponse({"error": {"code": "not_found", "message": "Project not found"}}, status_code=404)
    if item_id.startswith("k:"):
        fname = Path(item_id[2:]).name
        fp = _project_store_dir(proj) / "knowledge" / fname
    elif item_id.startswith("p:"):
        root = _project_root(proj)
        fp = _safe_rel_path(root, item_id[2:]) if root else None
    else:
        fp = None
    if not fp or not fp.is_file():
        return JSONResponse({"error": {"code": "not_found", "message": "Knowledge item not found"}}, status_code=404)
    content = fp.read_text(encoding="utf-8", errors="replace")
    return {"id": item_id, "name": fp.name, "content": content, "est_tokens": _est_tokens(content)}


@router.post("/workspace/{project_id}/knowledge/add")
def add_knowledge_item(project_id: str, body: dict = Body(...)):
    proj = _get_project(project_id)
    if not proj:
        return JSONResponse({"error": {"code": "not_found", "message": "Project not found"}}, status_code=404)
    kind = str(body.get("kind") or "snippet")
    pjson = _read_project_json(proj)
    if kind == "pinned":
        rel = str(body.get("rel_path") or "").strip()
        root = _project_root(proj)
        fp = _safe_rel_path(root, rel) if root and rel else None
        if not fp or not fp.is_file():
            return JSONResponse({"error": {"code": "not_found", "message": f"File not found in project: {rel}"}}, status_code=404)
        pinned = list(pjson.get("pinned_files") or [])
        norm = str(fp.relative_to(root.resolve())).replace("\\", "/")
        if norm not in pinned:
            pinned.append(norm)
        pjson["pinned_files"] = pinned
        _write_project_json(proj, pjson)
    else:
        raw_name = str(body.get("name") or "note.md").strip()
        safe_name = re.sub(r"[^a-zA-Z0-9._-]+", "-", Path(raw_name).name).strip(".-") or "note.md"
        if "." not in safe_name:
            safe_name += ".md"
        content = str(body.get("content") or "")
        if len(content.encode("utf-8")) > MAX_KNOWLEDGE_BYTES:
            return JSONResponse({"error": {"code": "invalid_input", "message": "Content exceeds 2 MB limit"}}, status_code=400)
        kdir = _ensure_store_dir(proj) / "knowledge"
        kdir.mkdir(parents=True, exist_ok=True)
        (kdir / safe_name).write_text(content, encoding="utf-8")
    return {"ok": True, "knowledge": _read_knowledge(proj, pjson)}


@router.post("/workspace/{project_id}/knowledge/delete")
def delete_knowledge_item(project_id: str, body: dict = Body(...)):
    proj = _get_project(project_id)
    if not proj:
        return JSONResponse({"error": {"code": "not_found", "message": "Project not found"}}, status_code=404)
    item_id = str(body.get("item_id") or "")
    pjson = _read_project_json(proj)
    if item_id.startswith("k:"):
        fname = Path(item_id[2:]).name
        fp = _project_store_dir(proj) / "knowledge" / fname
        if fp.is_file():
            fp.unlink()
    elif item_id.startswith("p:"):
        rel = item_id[2:]
        pjson["pinned_files"] = [x for x in (pjson.get("pinned_files") or []) if x != rel]
        _write_project_json(proj, pjson)
    return {"ok": True, "knowledge": _read_knowledge(proj, pjson)}


@router.get("/workspace/{project_id}/knowledge/search")
def search_knowledge(project_id: str, q: str = Query("")):
    """Local RAG search across project knowledge, pinned files, MEMORY.md, and instructions."""
    proj = _get_project(project_id)
    if not proj:
        return JSONResponse({"error": {"code": "not_found", "message": "Project not found"}}, status_code=404)
    query = q.strip().lower()
    if not query:
        return {"query": q, "hits": []}
    terms = [t for t in re.split(r"\s+", query) if len(t) >= 2]
    if not terms:
        terms = [query]

    sources: list[tuple[str, str, str]] = []
    pjson = _read_project_json(proj)
    instr = _read_instructions(proj)
    if instr["content"]:
        sources.append((f"instructions:{instr['active_file']}", instr["active_file"], instr["content"]))
    mem = _read_memory(proj, pjson)
    if mem["content"]:
        sources.append(("memory:MEMORY.md", "MEMORY.md", mem["content"]))
    kdir = _project_store_dir(proj) / "knowledge"
    if kdir.is_dir():
        for fp in kdir.iterdir():
            if fp.is_file() and fp.stat().st_size <= MAX_KNOWLEDGE_BYTES:
                sources.append((f"k:{fp.name}", fp.name, fp.read_text(encoding="utf-8", errors="replace")))
    root = _project_root(proj)
    for rel in pjson.get("pinned_files") or []:
        fp = _safe_rel_path(root, rel) if root else None
        if fp and fp.is_file() and fp.stat().st_size <= MAX_KNOWLEDGE_BYTES:
            sources.append((f"p:{rel}", rel, fp.read_text(encoding="utf-8", errors="replace")))

    hits = []
    for src_id, name, text in sources:
        lines = text.splitlines()
        last_hit_line = -10
        for idx, line in enumerate(lines, 1):
            low = line.lower()
            score = sum(low.count(t) for t in terms)
            if score > 0:
                if idx - last_hit_line <= 3 and hits and hits[-1]["source_id"] == src_id:
                    if score > hits[-1]["score"]:
                        hits[-1]["score"] = score
                    continue
                last_hit_line = idx
                start = max(0, idx - 2)
                end = min(len(lines), idx + 2)
                snippet = "\n".join(lines[start:end])[:400]
                hits.append({
                    "source_id": src_id,
                    "name": name,
                    "line": idx,
                    "score": score,
                    "snippet": snippet,
                })
    hits.sort(key=lambda h: h["score"], reverse=True)
    return {"query": q, "hits": hits[:30]}


@router.post("/workspace/{project_id}/links")
def add_link(project_id: str, body: dict = Body(...)):
    proj = _get_project(project_id)
    if not proj:
        return JSONResponse({"error": {"code": "not_found", "message": "Project not found"}}, status_code=404)
    url = str(body.get("url") or "").strip()
    label = str(body.get("label") or url).strip()
    if not url or not re.match(r"^https?://" , url, re.I):
        return JSONResponse({"error": {"code": "invalid_input", "message": "URL must start with http:// or https://"}}, status_code=400)
    pjson = _read_project_json(proj)
    links = list(pjson.get("links") or [])
    links.append({
        "id": secrets.token_hex(4),
        "label": label[:120],
        "url": url[:2048],
        "note": str(body.get("note") or "").strip()[:240],
        "added_at": int(time.time()),
    })
    pjson["links"] = links
    _write_project_json(proj, pjson)
    return {"ok": True, "links": links}


@router.post("/workspace/{project_id}/links/delete")
def delete_link(project_id: str, body: dict = Body(...)):
    proj = _get_project(project_id)
    if not proj:
        return JSONResponse({"error": {"code": "not_found", "message": "Project not found"}}, status_code=404)
    lid = str(body.get("id") or "")
    pjson = _read_project_json(proj)
    links = [x for x in _sanitize_links(pjson.get("links")) if x.get("id") != lid]
    pjson["links"] = links
    _write_project_json(proj, pjson)
    return {"ok": True, "links": links}


@router.get("/workspace/{project_id}/files")
def list_project_files(project_id: str, subdir: str = Query("")):
    """Quick directory browser inside project root for pinning files to Knowledge Base."""
    proj = _get_project(project_id)
    if not proj:
        return JSONResponse({"error": {"code": "not_found", "message": "Project not found"}}, status_code=404)
    root = _project_root(proj)
    if not root:
        return {"entries": [], "subdir": ""}
    target = _safe_rel_path(root, subdir) if subdir else root.resolve()
    if not target or not target.is_dir():
        return {"entries": [], "subdir": subdir}
    skip = {".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build", ".hermes-project"}
    entries = []
    try:
        for p in sorted(target.iterdir(), key=lambda x: (not x.is_dir(), x.name.lower())):
            if p.name in skip:
                continue
            rel = str(p.relative_to(root.resolve())).replace("\\", "/")
            entries.append({
                "name": p.name,
                "rel_path": rel,
                "is_dir": p.is_dir(),
                "size": p.stat().st_size if p.is_file() else 0,
            })
    except Exception:
        pass
    return {"entries": entries[:200], "subdir": subdir}


@router.post("/workspace/{project_id}/kanban/create")
def create_project_kanban_task(project_id: str, body: dict = Body(...)):
    proj = _get_project(project_id)
    if not proj:
        return JSONResponse({"error": {"code": "not_found", "message": "Project not found"}}, status_code=404)
    title = str(body.get("title") or "").strip()
    if not title:
        return JSONResponse({"error": {"code": "invalid_input", "message": "Title is required"}}, status_code=400)
    assignee = str(body.get("assignee") or "default").strip()
    task_body = str(body.get("body") or "").strip()
    try:
        from hermes_cli import kanban_db as kdb
        from hermes_cli import kanban_db_connect as kdbc
        with kdbc.connect_closing() as conn:
            task_id = kdb.create_task(
                conn,
                title=title,
                assignee=assignee,
                body=task_body,
                tenant=proj.get("slug"),
                project_id=proj.get("id"),
            )
        return {"ok": True, "task_id": task_id, "kanban": _read_kanban_tasks(proj)}
    except Exception as exc:
        return JSONResponse({"error": {"code": "kanban_error", "message": str(exc)}}, status_code=500)


PROJECT_MARKERS = (".git", "package.json", "pyproject.toml", "Cargo.toml", "CMakeLists.txt", "go.mod")
DISCOVER_SKIP = {
    "AppData", "Application Data", "Contacts", "Cookies", "Desktop", "Documents", "Downloads",
    "Favorites", "Links", "Local Settings", "Music", "My Documents", "NetHood", "NTUSER.DAT",
    "OneDrive", "Pictures", "PrintHood", "Recent", "Saved Games", "Searches", "SendTo",
    "Start Menu", "Templates", "Videos", "node_modules", "_retired", "__pycache__", "dist", "build",
}


def _norm_path(p: str | Path) -> str:
    try:
        return str(Path(p).resolve()).lower().rstrip("\\/")
    except Exception:
        return str(p).lower().rstrip("\\/")


def _detect_markers(d: Path) -> list[str]:
    found = []
    for m in PROJECT_MARKERS:
        if (d / m).exists():
            found.append(m)
    return found


@router.get("/discover")
def discover_local_repos(roots: str = Query("")):
    """Scan common local project directories for unregistered git repos / codebases."""
    existing_paths: set[str] = set()
    for proj in _list_projects():
        if proj.get("primary_path"):
            existing_paths.add(_norm_path(proj["primary_path"]))
        for f in proj.get("folders") or []:
            if f.get("path"):
                existing_paths.add(_norm_path(f["path"]))

    home = Path.home()
    scan_dirs: list[Path] = []
    if roots.strip():
        for raw in roots.split(","):
            p = Path(raw.strip()).expanduser()
            if p.is_dir():
                scan_dirs.append(p)
    else:
        for rel in ("projects", "Projects", "source/repos", "code", "dev", "workspace", "repos"):
            cand = home / rel
            if cand.is_dir():
                scan_dirs.append(cand)
        scan_dirs.append(home)

    seen: set[str] = set()
    candidates: list[dict[str, Any]] = []
    for base in scan_dirs:
        try:
            children = sorted(base.iterdir(), key=lambda x: x.name.lower())
        except Exception:
            continue
        for child in children:
            if not child.is_dir():
                continue
            if child.name.startswith(".") or child.name in DISCOVER_SKIP:
                continue
            norm = _norm_path(child)
            if norm in existing_paths or norm in seen:
                continue
            markers = _detect_markers(child)
            if not markers:
                continue
            seen.add(norm)
            git = _git_info(child) if ".git" in markers else {"is_repo": False, "branch": None, "dirty": 0}
            instr = next((f for f in CONTEXT_FILES if (child / f).is_file()), None)
            candidates.append({
                "name": child.name,
                "path": str(child.resolve()),
                "is_repo": git["is_repo"],
                "branch": git["branch"],
                "markers": [m for m in markers if m != ".git"],
                "instruction_file": instr,
            })
            if len(candidates) >= 100:
                break
        if len(candidates) >= 100:
            break

    candidates.sort(key=lambda c: (not c["is_repo"], c["name"].lower()))
    return {"candidates": candidates, "scanned": [str(d) for d in scan_dirs]}


@router.post("/discover/import")
def import_discovered_repos(body: dict = Body(...)):
    """Register one or more local directories into projects.db."""
    raw_paths = body.get("paths") or []
    if isinstance(raw_paths, str):
        raw_paths = [raw_paths]
    if not raw_paths:
        return JSONResponse({"error": {"code": "invalid_input", "message": "paths is required"}}, status_code=400)

    from hermes_cli import projects_db as pdb

    registered: set[str] = set()
    for proj in _list_projects():
        if proj.get("primary_path"):
            registered.add(_norm_path(proj["primary_path"]))
        for f in proj.get("folders") or []:
            if f.get("path"):
                registered.add(_norm_path(f["path"]))

    created = []
    skipped = []
    with pdb.connect_closing() as conn:
        for raw in raw_paths[:50]:
            p = Path(str(raw)).expanduser()
            if not p.is_dir():
                skipped.append({"path": str(raw), "reason": "not_a_directory"})
                continue
            resolved = str(p.resolve())
            norm = _norm_path(resolved)
            if norm in registered:
                skipped.append({"path": resolved, "reason": "already_registered"})
                continue
            try:
                pid = pdb.create_project(conn, name=p.name, folders=[resolved], primary_path=resolved)
                registered.add(norm)
                created.append({"id": pid, "name": p.name, "path": resolved})
            except Exception as exc:
                skipped.append({"path": resolved, "reason": str(exc)[:160]})
    return {"ok": True, "created": created, "skipped": skipped}
