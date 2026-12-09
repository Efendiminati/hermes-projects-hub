/**
 * Projects Hub — Claude Desktop Projects feature-parity + Hermes-native upgrades.
 *
 * Features:
 * - Sidebar 'Projects' tab + /projects route + Cmd/Ctrl+K palette + Alt+Mod+P keybind + Statusbar chip
 * - Projects grid: search, filter (All / Starred / Active / Archived), sort, star/pin, git branch & dirty badges
 * - Project detail 2-column workspace (Claude layout):
 *   - Left: Inline 'New chat in project' composer (creates session in project cwd + submits prompt + opens chat),
 *           Project Chats list, Local RAG Knowledge Search, linked Kanban tasks + quick-create
 *   - Right: Project Instructions (synced to real .hermes.md / AGENTS.md / CLAUDE.md),
 *            Project Memory (.hermes-project/MEMORY.md + account memory toggle),
 *            Project Knowledge Base (snippets + pinned repo files + context capacity meter + RAG badge),
 *            Attached Folders (multi-folder + set primary + reveal), Reference Links
 *
 * Plain ESM, uncompiled — uses jsx()/jsxs() from react/jsx-runtime.
 */

import {
  Badge,
  Button,
  Checkbox,
  cn,
  Codicon,
  ColorSwatches,
  compactNumber,
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  ErrorState,
  GlyphSpinner,
  haptic,
  host,
  Input,
  KEYBINDS_AREA,
  PALETTE_AREA,
  PROFILE_SWATCHES,
  profileColor,
  queryClient,
  ROUTES_AREA,
  ScrollArea,
  SearchField,
  Separator,
  SIDEBAR_NAV_AREA,
  STATUSBAR_AREAS,
  Switch,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
  Tip,
  useQuery,
  useValue,
  atom
} from '@hermes/plugin-sdk'
import { useEffect, useMemo, useState } from 'react'
import { Fragment, jsx, jsxs } from 'react/jsx-runtime'

const ID = 'projects-hub'
const ROUTE = '/projects'
const $selectedProjectId = atom(null)
const $openCreateModal = atom(false)
let pluginCtx = null

// ---------------------------------------------------------------------------
// Data & Backend helpers
// ---------------------------------------------------------------------------

async function backendFetch(path, opts = {}) {
  if (!pluginCtx?.rest) return null
  try {
    const res = await pluginCtx.rest(path, { timeoutMs: 12000, ...opts })
    if (res?.error) throw new Error(res.error.message || String(res.error))
    return res
  } catch (err) {
    const msg = String(err?.message || err || '')
    if (msg.includes('404') || msg.includes('not found') || msg.includes('Not Found')) {
      return { _backendOffline: true }
    }
    throw err
  }
}

function projectAccent(proj) {
  return proj?.color || profileColor(proj?.slug || proj?.name || 'project')
}

function invalidateAll() {
  queryClient.invalidateQueries({ queryKey: [ID] })
}

function ageLabel(fromMs) {
  const ms = Math.max(0, Date.now() - fromMs)
  const MIN = 60000
  const HOUR = 3600000
  const DAY = 86400000
  if (ms < MIN) return 'now'
  if (ms < HOUR) return `${Math.floor(ms / MIN)}m ago`
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h ago`
  return `${Math.floor(ms / DAY)}d ago`
}

function flattenTreeSessions(treeNode) {
  if (!treeNode) return []
  const out = []
  const seen = new Set()
  const push = (s) => {
    if (!s?.id || seen.has(s.id)) return
    seen.add(s.id)
    out.push(s)
  }
  // Backend `projects.project_sessions` wire shape: project.repos[].groups[].sessions
  // plus project.previewSessions. Older/alternate keys kept for forward-compat.
  for (const s of treeNode.sessions || []) push(s)
  for (const s of treeNode.previewSessions || []) push(s)
  for (const s of treeNode.preview || []) push(s)
  for (const repo of treeNode.repos || []) {
    for (const s of repo.sessions || []) push(s)
    for (const lane of repo.lanes || repo.groups || []) {
      for (const s of lane.sessions || []) push(s)
    }
  }
  for (const lane of treeNode.lanes || []) {
    for (const s of lane.sessions || []) push(s)
  }
  out.sort((a, b) => (b.last_active || b.started_at || 0) - (a.last_active || a.started_at || 0))
  return out
}

// ---------------------------------------------------------------------------
// Status Bar Chip
// ---------------------------------------------------------------------------

function ActiveProjectChip() {
  const profile = useValue(host.state.profile)
  const { data } = useQuery({
    queryKey: [ID, 'list', profile],
    queryFn: () => host.request('projects.list', { profile }),
    refetchInterval: 30000
  })
  const active = (data?.projects || []).find((p) => p.id === data?.active_id)
  if (!active) return null
  const color = projectAccent(active)
  return jsx(Tip, {
    label: `Active project: ${active.name} — click to open Projects Hub`,
    children: jsxs('button', {
      type: 'button',
      className: cn(
        'inline-flex h-full items-center gap-1.5 rounded-none px-2 text-[0.6875rem] transition-colors',
        'text-(--ui-text-tertiary) hover:bg-(--chrome-action-hover) hover:text-foreground'
      ),
      onClick: () => {
        haptic('tap')
        $selectedProjectId.set(active.id)
        host.navigate(ROUTE)
      },
      children: [
        jsx('span', {
          className: 'inline-block size-2 rounded-full shrink-0',
          style: { backgroundColor: color }
        }),
        jsx('span', { className: 'max-w-[140px] truncate', children: active.name })
      ]
    })
  })
}

// ---------------------------------------------------------------------------
// Dialogs: Create / Edit Project
// ---------------------------------------------------------------------------

function ProjectFormDialog({ open, onOpenChange, initial = null, onSaved }) {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [folder, setFolder] = useState('')
  const [color, setColor] = useState(null)
  const [boardSlug, setBoardSlug] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => {
    if (!open) return
    setName(initial?.name || '')
    setDescription(initial?.description || '')
    setFolder(initial?.primary_path || '')
    setColor(initial?.color || null)
    setBoardSlug(initial?.board_slug || '')
    setErr('')
  }, [open, initial])

  const submit = async () => {
    const trimmed = name.trim()
    if (!trimmed) {
      setErr('Project name is required')
      return
    }
    setBusy(true)
    setErr('')
    try {
      const profile = host.state.profile.get()
      if (initial?.id) {
        await host.request('projects.update', {
          profile,
          id: initial.id,
          name: trimmed,
          description: description.trim() || null,
          color: color || null,
          board_slug: boardSlug.trim() || null
        })
        host.notify({ kind: 'success', message: `Updated ${trimmed}` })
        invalidateAll()
        onSaved?.(initial.id)
      } else {
        const folders = folder.trim() ? [folder.trim()] : []
        const res = await host.request('projects.create', {
          profile,
          name: trimmed,
          description: description.trim() || null,
          folders,
          primary_path: folder.trim() || null,
          color: color || null,
          board_slug: boardSlug.trim() || null,
          use: true
        })
        const created = res?.project
        host.notify({ kind: 'success', message: `Created project ${trimmed}` })
        invalidateAll()
        onSaved?.(created?.id || null)
      }
      onOpenChange(false)
    } catch (e) {
      setErr(String(e?.message || e))
    } finally {
      setBusy(false)
    }
  }

  return jsx(Dialog, {
    open,
    onOpenChange,
    children: jsxs(DialogContent, {
      className: 'sm:max-w-[480px]',
      children: [
        jsxs(DialogHeader, {
          children: [
            jsx(DialogTitle, { children: initial ? 'Project Settings' : 'Create Project' }),
            jsx(DialogDescription, {
              children: initial
                ? 'Update project metadata, accent color, and Kanban board link.'
                : 'Create a workspace with its own instructions, memory, knowledge base, and chats.'
            })
          ]
        }),
        jsxs('div', {
          className: 'flex flex-col gap-3 py-2',
          children: [
            jsxs('div', {
              className: 'flex flex-col gap-1',
              children: [
                jsx('label', { className: 'text-xs font-medium text-(--ui-text-secondary)', children: 'Name' }),
                jsx(Input, {
                  value: name,
                  onChange: (e) => setName(e.target.value),
                  placeholder: 'e.g. Lumina Blossom',
                  autoFocus: true
                })
              ]
            }),
            jsxs('div', {
              className: 'flex flex-col gap-1',
              children: [
                jsx('label', { className: 'text-xs font-medium text-(--ui-text-secondary)', children: 'Description / Goal' }),
                jsx(Textarea, {
                  value: description,
                  onChange: (e) => setDescription(e.target.value),
                  placeholder: 'What are you building or working on in this project?',
                  rows: 2
                })
              ]
            }),
            !initial && jsxs('div', {
              className: 'flex flex-col gap-1',
              children: [
                jsx('label', { className: 'text-xs font-medium text-(--ui-text-secondary)', children: 'Primary Folder (optional local repo/directory)' }),
                jsx(Input, {
                  value: folder,
                  onChange: (e) => setFolder(e.target.value),
                  placeholder: 'C:\Users\...\projects\my-repo'
                })
              ]
            }),
            jsxs('div', {
              className: 'flex flex-col gap-1',
              children: [
                jsx('label', { className: 'text-xs font-medium text-(--ui-text-secondary)', children: 'Kanban Board Slug (optional)' }),
                jsx(Input, {
                  value: boardSlug,
                  onChange: (e) => setBoardSlug(e.target.value),
                  placeholder: 'default'
                })
              ]
            }),
            jsxs('div', {
              className: 'flex flex-col gap-1.5',
              children: [
                jsx('label', { className: 'text-xs font-medium text-(--ui-text-secondary)', children: 'Accent Color' }),
                jsx(ColorSwatches, {
                  swatches: PROFILE_SWATCHES,
                  value: color,
                  onChange: setColor,
                  clearLabel: 'Auto color'
                })
              ]
            }),
            err && jsx('div', { className: 'text-xs text-destructive', children: err })
          ]
        }),
        jsxs(DialogFooter, {
          children: [
            jsx(Button, { variant: 'ghost', onClick: () => onOpenChange(false), children: 'Cancel' }),
            jsx(Button, { onClick: submit, disabled: busy, children: busy ? 'Saving...' : initial ? 'Save' : 'Create Project' })
          ]
        })
      ]
    })
  })
}

// ---------------------------------------------------------------------------
// Dialogs: Instructions / Memory / Knowledge / Pin File
// ---------------------------------------------------------------------------

function InstructionsDialog({ open, onOpenChange, projectId, instructions, onSaved }) {
  const [filename, setFilename] = useState('.hermes.md')
  const [content, setContent] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!open) return
    setFilename('.hermes.md')
    setContent(instructions?.content || '')
  }, [open, instructions])

  const save = async () => {
    setBusy(true)
    try {
      await backendFetch(`/workspace/${projectId}/instructions`, {
        method: 'POST',
        body: { filename, content }
      })
      host.notify({ kind: 'success', message: `Saved ${filename}` })
      invalidateAll()
      onSaved?.()
      onOpenChange(false)
    } catch (e) {
      host.notify({ kind: 'error', message: String(e?.message || e) })
    } finally {
      setBusy(false)
    }
  }

  const limit = instructions?.char_limit || 20000
  const over = content.length > limit

  return jsx(Dialog, {
    open,
    onOpenChange,
    children: jsxs(DialogContent, {
      className: 'sm:max-w-[680px]',
      children: [
        jsxs(DialogHeader, {
          children: [
            jsx(DialogTitle, { children: 'Project Instructions' }),
            jsx(DialogDescription, {
              children: 'Standing instructions automatically injected into every Hermes session in this project.'
            })
          ]
        }),
        jsxs('div', {
          className: 'flex flex-col gap-3 py-1',
          children: [
            jsx(Textarea, {
              value: content,
              onChange: (e) => setContent(e.target.value),
              rows: 14,
              className: 'font-mono text-xs leading-relaxed',
              placeholder: '# Project Instructions\n\n- Build & test commands\n- Architectural invariants\n- Style & tone rules\n- Known pitfalls'
            }),
            jsxs('div', {
              className: 'flex items-center justify-between text-xs text-(--ui-text-tertiary)',
              children: [
                jsx('span', { children: 'Saved as .hermes.md in the project folder' }),
                jsx('span', {
                  className: over ? 'text-destructive font-medium' : '',
                  children: `${content.length.toLocaleString()} / ${limit.toLocaleString()} chars`
                })
              ]
            })
          ]
        }),
        jsxs(DialogFooter, {
          children: [
            jsx(Button, { variant: 'ghost', onClick: () => onOpenChange(false), children: 'Cancel' }),
            jsx(Button, { onClick: save, disabled: busy || over, children: busy ? 'Saving...' : 'Save Instructions' })
          ]
        })
      ]
    })
  })
}

function MemoryDialog({ open, onOpenChange, projectId, memory, onSaved }) {
  const [content, setContent] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!open) return
    setContent(memory?.content || '')
  }, [open, memory])

  const save = async () => {
    setBusy(true)
    try {
      await backendFetch(`/workspace/${projectId}/memory`, {
        method: 'POST',
        body: { content }
      })
      host.notify({ kind: 'success', message: 'Saved project MEMORY.md' })
      invalidateAll()
      onSaved?.()
      onOpenChange(false)
    } catch (e) {
      host.notify({ kind: 'error', message: String(e?.message || e) })
    } finally {
      setBusy(false)
    }
  }

  return jsx(Dialog, {
    open,
    onOpenChange,
    children: jsxs(DialogContent, {
      className: 'sm:max-w-[640px]',
      children: [
        jsxs(DialogHeader, {
          children: [
            jsx(DialogTitle, { children: 'Project Memory (MEMORY.md)' }),
            jsx(DialogDescription, {
              children: 'Project-scoped decisions, requirements, and pitfalls shared across sessions in this project.'
            })
          ]
        }),
        jsx(Textarea, {
          value: content,
          onChange: (e) => setContent(e.target.value),
          rows: 13,
          className: 'font-mono text-xs leading-relaxed',
          placeholder: '# Project Memory\n\n- Key architectural decisions\n- Ongoing work & constraints\n- Pitfalls learned in past sessions'
        }),
        jsxs(DialogFooter, {
          children: [
            jsx(Button, { variant: 'ghost', onClick: () => onOpenChange(false), children: 'Cancel' }),
            jsx(Button, { onClick: save, disabled: busy, children: busy ? 'Saving...' : 'Save Memory' })
          ]
        })
      ]
    })
  })
}

function AddKnowledgeDialog({ open, onOpenChange, projectId, onSaved }) {
  const [name, setName] = useState('')
  const [content, setContent] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!open) return
    setName('')
    setContent('')
  }, [open])

  const save = async () => {
    if (!content.trim()) return
    setBusy(true)
    try {
      await backendFetch(`/workspace/${projectId}/knowledge/add`, {
        method: 'POST',
        body: { kind: 'snippet', name: name.trim() || 'note.md', content }
      })
      host.notify({ kind: 'success', message: `Added ${name.trim() || 'note.md'}` })
      invalidateAll()
      onSaved?.()
      onOpenChange(false)
    } catch (e) {
      host.notify({ kind: 'error', message: String(e?.message || e) })
    } finally {
      setBusy(false)
    }
  }

  return jsx(Dialog, {
    open,
    onOpenChange,
    children: jsxs(DialogContent, {
      className: 'sm:max-w-[600px]',
      children: [
        jsxs(DialogHeader, {
          children: [
            jsx(DialogTitle, { children: 'Add Knowledge Snippet' }),
            jsx(DialogDescription, {
              children: 'Stored in .hermes-project/knowledge/ and searchable via local RAG.'
            })
          ]
        }),
        jsxs('div', {
          className: 'flex flex-col gap-3 py-1',
          children: [
            jsx(Input, {
              value: name,
              onChange: (e) => setName(e.target.value),
              placeholder: 'Filename (e.g. api-spec.md, brand-voice.txt)'
            }),
            jsx(Textarea, {
              value: content,
              onChange: (e) => setContent(e.target.value),
              rows: 11,
              className: 'font-mono text-xs',
              placeholder: 'Paste documentation, specs, notes, or code snippets...'
            })
          ]
        }),
        jsxs(DialogFooter, {
          children: [
            jsx(Button, { variant: 'ghost', onClick: () => onOpenChange(false), children: 'Cancel' }),
            jsx(Button, { onClick: save, disabled: busy || !content.trim(), children: busy ? 'Saving...' : 'Add to Knowledge' })
          ]
        })
      ]
    })
  })
}

function PinFileDialog({ open, onOpenChange, projectId, onSaved }) {
  const [subdir, setSubdir] = useState('')
  useEffect(() => {
    if (open) setSubdir('')
  }, [open, projectId])
  const { data, isLoading } = useQuery({
    queryKey: [ID, 'files', projectId, subdir],
    queryFn: () => backendFetch(`/workspace/${projectId}/files?subdir=${encodeURIComponent(subdir)}`),
    enabled: open && Boolean(projectId)
  })

  const pin = async (relPath) => {
    try {
      await backendFetch(`/workspace/${projectId}/knowledge/add`, {
        method: 'POST',
        body: { kind: 'pinned', rel_path: relPath }
      })
      host.notify({ kind: 'success', message: `Pinned ${relPath}` })
      invalidateAll()
      onSaved?.()
    } catch (e) {
      host.notify({ kind: 'error', message: String(e?.message || e) })
    }
  }

  const entries = data?.entries || []
  const parentDir = subdir.includes('/') ? subdir.slice(0, subdir.lastIndexOf('/')) : ''

  return jsx(Dialog, {
    open,
    onOpenChange,
    children: jsxs(DialogContent, {
      className: 'sm:max-w-[560px]',
      children: [
        jsxs(DialogHeader, {
          children: [
            jsx(DialogTitle, { children: 'Pin Project File to Knowledge' }),
            jsx(DialogDescription, {
              children: subdir ? `/${subdir}` : 'Browse project root — pinned files stay live on disk (no duplicate copy).'
            })
          ]
        }),
        jsxs('div', {
          className: 'flex flex-col gap-2',
          children: [
            subdir && jsx(Button, {
              size: 'sm',
              variant: 'ghost',
              className: 'self-start h-7 px-2 text-xs',
              onClick: () => setSubdir(parentDir),
              children: '.. (up)'
            }),
            jsx(ScrollArea, {
              className: 'h-[320px] rounded-md border border-(--ui-stroke-secondary) p-1',
              children: isLoading
                ? jsx('div', { className: 'flex h-full items-center justify-center', children: jsx(GlyphSpinner, {}) })
                : entries.length === 0
                  ? jsx('div', { className: 'p-4 text-xs text-(--ui-text-tertiary)', children: 'No files in this directory.' })
                  : jsx('div', {
                      className: 'flex flex-col gap-0.5',
                      children: entries.map((e) =>
                        jsxs('div', {
                          key: e.rel_path,
                          className: 'flex items-center justify-between rounded px-2 py-1.5 text-xs hover:bg-(--chrome-action-hover)',
                          children: [
                            jsxs('button', {
                              type: 'button',
                              className: 'flex min-w-0 flex-1 items-center gap-2 text-left',
                              onClick: () => (e.is_dir ? setSubdir(e.rel_path) : pin(e.rel_path)),
                              children: [
                                jsx(Codicon, { name: e.is_dir ? 'folder' : 'file', size: '0.85rem' }),
                                jsx('span', { className: 'truncate', children: e.name })
                              ]
                            }),
                            !e.is_dir && jsx(Button, {
                              size: 'sm',
                              variant: 'ghost',
                              className: 'h-6 px-2 text-[11px]',
                              onClick: () => pin(e.rel_path),
                              children: 'Pin'
                            })
                          ]
                        })
                      )
                    })
            })
          ]
        }),
        jsx(DialogFooter, {
          children: jsx(Button, { variant: 'ghost', onClick: () => onOpenChange(false), children: 'Done' })
        })
      ]
    })
  })
}

function ViewKnowledgeDialog({ open, onOpenChange, projectId, item }) {
  const { data, isLoading } = useQuery({
    queryKey: [ID, 'knowledge-read', projectId, item?.id],
    queryFn: () => backendFetch(`/workspace/${projectId}/knowledge/read?item_id=${encodeURIComponent(item.id)}`),
    enabled: open && Boolean(projectId && item?.id)
  })
  return jsx(Dialog, {
    open,
    onOpenChange,
    children: jsxs(DialogContent, {
      className: 'sm:max-w-[700px]',
      children: [
        jsxs(DialogHeader, {
          children: [
            jsx(DialogTitle, { children: item?.name || 'Knowledge File' }),
            jsx(DialogDescription, {
              children: item?.kind === 'pinned'
                ? `Pinned workspace file: ${item.rel_path}`
                : `Knowledge snippet (${compactNumber(data?.est_tokens || item?.est_tokens || 0)} est. tokens)`
            })
          ]
        }),
        jsx(ScrollArea, {
          className: 'h-[400px] rounded-md border border-(--ui-stroke-secondary) p-3',
          children: isLoading
            ? jsx(GlyphSpinner, {})
            : jsx('pre', {
                className: 'whitespace-pre-wrap break-words font-mono text-xs leading-relaxed',
                children: data?.content || ''
              })
        }),
        jsx(DialogFooter, {
          children: jsx(Button, { variant: 'ghost', onClick: () => onOpenChange(false), children: 'Close' })
        })
      ]
    })
  })
}

// ---------------------------------------------------------------------------
// Project Detail View (Claude 2-Column Workspace + Hermes Upgrades)
// ---------------------------------------------------------------------------

function ProjectDetailView({ project, isActive, onBack }) {
  const profile = useValue(host.state.profile)
  const [leftTab, setLeftTab] = useState('chats')
  const [composerText, setComposerText] = useState('')
  const [startingChat, setStartingChat] = useState(false)
  const [chatFilter, setChatFilter] = useState('')
  const [ragQuery, setRagQuery] = useState('')
  const [ragSubmitted, setRagSubmitted] = useState('')

  const [editOpen, setEditOpen] = useState(false)
  const [instrOpen, setInstrOpen] = useState(false)
  const [memOpen, setMemOpen] = useState(false)
  const [addKnowOpen, setAddKnowOpen] = useState(false)
  const [pinFileOpen, setPinFileOpen] = useState(false)
  const [viewKnowItem, setViewKnowItem] = useState(null)
  const [confirmDelete, setConfirmDelete] = useState(false)

  const [newFolderPath, setNewFolderPath] = useState('')
  const [addingFolder, setAddingFolder] = useState(false)
  const [linkLabel, setLinkLabel] = useState('')
  const [linkUrl, setLinkUrl] = useState('')
  const [addingLink, setAddingLink] = useState(false)

  const [kbTitle, setKbTitle] = useState('')
  const [kbBody, setKbBody] = useState('')
  const [kbBusy, setKbBusy] = useState(false)

  const { data: ws, refetch: refetchWs } = useQuery({
    queryKey: [ID, 'workspace', profile, project.id],
    queryFn: () => backendFetch(`/workspace/${project.id}`),
    refetchInterval: 20000
  })

  const { data: sessPayload, isLoading: sessLoading } = useQuery({
    queryKey: [ID, 'sessions', profile, project.id],
    queryFn: () => host.request('projects.project_sessions', { profile, project_id: project.id, session_limit: 80 }),
    refetchInterval: 15000
  })

  const { data: ragData, isFetching: ragLoading } = useQuery({
    queryKey: [ID, 'rag', project.id, ragSubmitted],
    queryFn: () => backendFetch(`/workspace/${project.id}/knowledge/search?q=${encodeURIComponent(ragSubmitted)}`),
    enabled: Boolean(ragSubmitted.trim())
  })

  const backendOffline = Boolean(ws?._backendOffline)
  const sessions = useMemo(() => flattenTreeSessions(sessPayload?.project), [sessPayload])
  const filteredSessions = useMemo(() => {
    const q = chatFilter.trim().toLowerCase()
    if (!q) return sessions
    return sessions.filter((s) =>
      String(s.title || '').toLowerCase().includes(q) ||
      String(s.preview || '').toLowerCase().includes(q)
    )
  }, [sessions, chatFilter])

  const color = projectAccent(project)
  const folders = project.folders || []
  const instr = ws?.instructions
  const memory = ws?.memory
  const knowledge = ws?.knowledge
  const links = ws?.links || []
  const git = ws?.git
  const kanban = ws?.kanban
  const isStarred = Boolean(ws?.is_starred)

  const startProjectChat = async (withPrompt = true) => {
    if (startingChat) return
    const prompt = withPrompt ? composerText.trim() : ''
    if (withPrompt && !prompt) return
    setStartingChat(true)
    try {
      await host.request('projects.set_active', { profile, id: project.id })
      const created = await host.request('session.create', {
        profile,
        cwd: project.primary_path || undefined,
        cwd_explicit: Boolean(project.primary_path),
        source: 'desktop'
      })
      if (prompt && created?.session_id) {
        await host.request('prompt.submit', {
          profile,
          session_id: created.session_id,
          text: prompt
        })
      }
      setComposerText('')
      invalidateAll()
      if (created?.stored_session_id) {
        await host.openSession(created.stored_session_id)
      } else {
        host.newChat(profile)
      }
    } catch (e) {
      host.notify({ kind: 'error', message: `Failed to start chat: ${e?.message || e}` })
    } finally {
      setStartingChat(false)
    }
  }

  const toggleStar = async () => {
    if (backendOffline) return
    haptic('tap')
    await backendFetch(`/workspace/${project.id}/star`, { method: 'POST', body: {} })
    invalidateAll()
  }

  const toggleActive = async () => {
    haptic('tap')
    await host.request('projects.set_active', { profile, id: isActive ? null : project.id })
    invalidateAll()
    host.notify({ kind: 'info', message: isActive ? 'Cleared active project' : `Active project: ${project.name}` })
  }

  const toggleArchive = async () => {
    await host.request('projects.archive', { profile, id: project.id, restore: Boolean(project.archived) })
    invalidateAll()
    host.notify({ kind: 'info', message: project.archived ? 'Restored project' : 'Archived project' })
  }

  const deleteProject = async () => {
    await host.request('projects.delete', { profile, id: project.id })
    invalidateAll()
    host.notify({ kind: 'info', message: `Deleted ${project.name}` })
    onBack()
  }

  const addFolder = async () => {
    const p = newFolderPath.trim()
    if (!p) return
    try {
      await host.request('projects.add_folder', { profile, id: project.id, path: p, is_primary: folders.length === 0 })
      setNewFolderPath('')
      setAddingFolder(false)
      invalidateAll()
    } catch (e) {
      host.notify({ kind: 'error', message: String(e?.message || e) })
    }
  }

  const removeFolder = async (path) => {
    await host.request('projects.remove_folder', { profile, id: project.id, path })
    invalidateAll()
  }

  const setPrimaryFolder = async (path) => {
    await host.request('projects.set_primary', { profile, id: project.id, path })
    invalidateAll()
  }

  const addLink = async () => {
    if (!linkUrl.trim()) return
    try {
      await backendFetch(`/workspace/${project.id}/links`, {
        method: 'POST',
        body: { label: linkLabel.trim() || linkUrl.trim(), url: linkUrl.trim() }
      })
      setLinkLabel('')
      setLinkUrl('')
      setAddingLink(false)
      refetchWs()
    } catch (e) {
      host.notify({ kind: 'error', message: String(e?.message || e) })
    }
  }

  const deleteLink = async (id) => {
    await backendFetch(`/workspace/${project.id}/links/delete`, { method: 'POST', body: { id } })
    refetchWs()
  }

  const deleteKnowledge = async (itemId) => {
    await backendFetch(`/workspace/${project.id}/knowledge/delete`, { method: 'POST', body: { item_id: itemId } })
    refetchWs()
  }

  const toggleAccountMemory = async (checked) => {
    await backendFetch(`/workspace/${project.id}/memory`, { method: 'POST', body: { use_account_memory: checked } })
    refetchWs()
  }

  const createKanbanCard = async () => {
    if (!kbTitle.trim()) return
    setKbBusy(true)
    try {
      await backendFetch(`/workspace/${project.id}/kanban/create`, {
        method: 'POST',
        body: { title: kbTitle.trim(), body: kbBody.trim(), assignee: profile || 'default' }
      })
      setKbTitle('')
      setKbBody('')
      host.notify({ kind: 'success', message: 'Kanban card created' })
      refetchWs()
    } catch (e) {
      host.notify({ kind: 'error', message: String(e?.message || e) })
    } finally {
      setKbBusy(false)
    }
  }

  return jsxs('div', {
    className: 'flex h-full flex-col overflow-hidden',
    children: [
      // Top Header
      jsxs('div', {
        className: 'flex shrink-0 items-center justify-between gap-3 border-b border-(--ui-stroke-secondary) px-5 py-3',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 items-center gap-3',
            children: [
              jsx(Button, {
                variant: 'ghost',
                size: 'sm',
                className: 'h-7 px-2 text-xs',
                onClick: onBack,
                children: jsxs('span', {
                  className: 'inline-flex items-center gap-1',
                  children: [jsx(Codicon, { name: 'arrow-left', size: '0.8rem' }), 'Projects']
                })
              }),
              jsx(Separator, { orientation: 'vertical', className: 'h-4' }),
              jsx('span', {
                className: 'inline-block size-3 rounded-full shrink-0',
                style: { backgroundColor: color }
              }),
              jsxs('div', {
                className: 'min-w-0',
                children: [
                  jsxs('div', {
                    className: 'flex items-center gap-2',
                    children: [
                      jsx('h1', { className: 'truncate text-base font-semibold', children: project.name }),
                      isActive && jsx(Badge, { variant: 'secondary', className: 'text-[10px]', children: 'Active' }),
                      project.archived && jsx(Badge, { variant: 'outline', className: 'text-[10px]', children: 'Archived' }),
                      git?.is_repo && git?.branch && jsxs(Badge, {
                        variant: 'outline',
                        className: 'gap-1 font-mono text-[10px]',
                        children: [
                          jsx(Codicon, { name: 'git-branch', size: '0.7rem' }),
                          git.branch,
                          git.dirty > 0 ? ` (${git.dirty}*)` : ''
                        ]
                      })
                    ]
                  }),
                  project.description && jsx('p', {
                    className: 'truncate text-xs text-(--ui-text-secondary)',
                    children: project.description
                  })
                ]
              })
            ]
          }),
          jsxs('div', {
            className: 'flex shrink-0 items-center gap-1.5',
            children: [
              !backendOffline && jsx(Tip, {
                label: isStarred ? 'Unstar project' : 'Star project',
                children: jsx(Button, {
                  variant: 'ghost',
                  size: 'sm',
                  className: 'h-7 w-7 p-0',
                  onClick: toggleStar,
                  children: jsx(Codicon, {
                    name: isStarred ? 'star-full' : 'star-empty',
                    className: isStarred ? 'text-amber-400' : ''
                  })
                })
              }),
              jsx(Button, {
                variant: isActive ? 'secondary' : 'outline',
                size: 'sm',
                className: 'h-7 text-xs',
                onClick: toggleActive,
                children: isActive ? 'Active' : 'Set Active'
              }),
              project.primary_path && jsx(Tip, {
                label: 'Reveal folder in file manager',
                children: jsx(Button, {
                  variant: 'ghost',
                  size: 'sm',
                  className: 'h-7 w-7 p-0',
                  onClick: () => pluginCtx?.os?.revealPath(project.primary_path),
                  children: jsx(Codicon, { name: 'folder-opened' })
                })
              }),
              jsx(Button, {
                variant: 'ghost',
                size: 'sm',
                className: 'h-7 w-7 p-0',
                onClick: () => setEditOpen(true),
                children: jsx(Codicon, { name: 'settings-gear' })
              }),
              jsx(Button, {
                variant: 'ghost',
                size: 'sm',
                className: 'h-7 text-xs',
                onClick: toggleArchive,
                children: project.archived ? 'Restore' : 'Archive'
              }),
              jsx(Button, {
                variant: 'ghost',
                size: 'sm',
                className: 'h-7 w-7 p-0 text-destructive',
                onClick: () => setConfirmDelete(true),
                children: jsx(Codicon, { name: 'trash' })
              })
            ]
          })
        ]
      }),

      backendOffline && jsxs('div', {
        className: 'mx-5 mt-3 flex items-center justify-between rounded-md border border-(--ui-stroke-secondary) px-3 py-2 text-xs text-(--ui-text-secondary)',
        children: [
          jsx('span', { children: 'Projects backend (/api/plugins/projects-hub) is not mounted yet — restart Hermes gateway once to enable Instructions, Memory, Knowledge & RAG.' }),
          jsx(Button, { size: 'sm', variant: 'outline', className: 'h-6 text-[11px]', onClick: () => refetchWs(), children: 'Retry' })
        ]
      }),

      // 2-Column Main Area (Claude Projects Layout)
      jsxs('div', {
        className: 'grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-12 overflow-hidden',
        children: [
          // LEFT COLUMN: Inline Composer + Chats / RAG / Kanban
          jsxs('div', {
            className: 'flex min-h-0 flex-col border-r border-(--ui-stroke-secondary) lg:col-span-7 xl:col-span-8',
            children: [
              // Claude-style inline New Chat Composer
              jsxs('div', {
                className: 'shrink-0 border-b border-(--ui-stroke-secondary) p-5',
                children: [
                  jsxs('div', {
                    className: 'rounded-xl border border-(--ui-stroke-secondary) p-3 transition-colors focus-within:border-(--ui-accent)',
                    style: { backgroundColor: 'var(--ui-surface-secondary, transparent)' },
                    children: [
                      jsx(Textarea, {
                        value: composerText,
                        onChange: (e) => setComposerText(e.target.value),
                        onKeyDown: (e) => {
                          if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                            e.preventDefault()
                            startProjectChat(true)
                          }
                        },
                        rows: 3,
                        className: 'resize-none border-0 bg-transparent p-0 text-sm shadow-none focus-visible:ring-0',
                        placeholder: `Start a new chat in ${project.name}... (auto-loads ${instr?.active_file || '.hermes.md'})`
                      }),
                      jsxs('div', {
                        className: 'mt-2 flex items-center justify-between gap-2',
                        children: [
                          jsxs('div', {
                            className: 'flex items-center gap-2 text-[11px] text-(--ui-text-tertiary) truncate',
                            children: [
                              jsx(Codicon, { name: 'folder', size: '0.75rem' }),
                              jsx('span', { className: 'truncate font-mono', children: project.primary_path || 'No folder attached' })
                            ]
                          }),
                          jsxs('div', {
                            className: 'flex shrink-0 items-center gap-1.5',
                            children: [
                              jsx(Button, {
                                size: 'sm',
                                variant: 'ghost',
                                className: 'h-7 text-xs',
                                disabled: startingChat,
                                onClick: () => startProjectChat(false),
                                children: 'Blank chat'
                              }),
                              jsxs(Button, {
                                size: 'sm',
                                className: 'h-7 text-xs gap-1',
                                disabled: startingChat || !composerText.trim(),
                                onClick: () => startProjectChat(true),
                                children: [
                                  jsx(Codicon, { name: 'send', size: '0.75rem' }),
                                  startingChat ? 'Starting...' : 'Start chat'
                                ]
                              })
                            ]
                          })
                        ]
                      })
                    ]
                  })
                ]
              }),

              // Tabs: Chats | Knowledge Search (RAG) | Kanban
              jsxs('div', {
                className: 'flex shrink-0 items-center justify-between gap-2 border-b border-(--ui-stroke-secondary) px-5 py-2',
                children: [
                  jsx(Tabs, {
                    value: leftTab,
                    onValueChange: setLeftTab,
                    children: jsxs(TabsList, {
                      className: 'h-7',
                      children: [
                        jsx(TabsTrigger, { value: 'chats', className: 'h-6 px-2.5 text-xs', children: `Chats (${sessions.length})` }),
                        jsx(TabsTrigger, { value: 'rag', className: 'h-6 px-2.5 text-xs', children: 'Knowledge Search' }),
                        jsx(TabsTrigger, {
                          value: 'kanban',
                          className: 'h-6 px-2.5 text-xs',
                          children: `Kanban (${kanban?.total || 0})`
                        })
                      ]
                    })
                  }),
                  leftTab === 'chats' && jsx('div', {
                    className: 'w-52',
                    children: jsx(SearchField, {
                      value: chatFilter,
                      onChange: setChatFilter,
                      placeholder: 'Filter chats...'
                    })
                  })
                ]
              }),

              // Tab Content
              jsx(ScrollArea, {
                className: 'min-h-0 flex-1',
                children: jsx('div', {
                  className: 'p-5',
                  children: leftTab === 'chats'
                    ? (
                        sessLoading
                          ? jsx('div', { className: 'flex justify-center py-10', children: jsx(GlyphSpinner, {}) })
                          : filteredSessions.length === 0
                            ? jsx(EmptyState, {
                                title: 'No chats in this project yet',
                                description: 'Type a prompt above to start a chat rooted in this project folder.'
                              })
                            : jsx('div', {
                                className: 'flex flex-col gap-1.5',
                                children: filteredSessions.map((s) =>
                                  jsxs('button', {
                                    key: s.id,
                                    type: 'button',
                                    onClick: () => {
                                      haptic('tap')
                                      host.openSession(s.id)
                                    },
                                    className: 'group flex flex-col gap-1 rounded-lg border border-(--ui-stroke-secondary) p-3 text-left transition-colors hover:border-(--ui-accent) hover:bg-(--chrome-action-hover)',
                                    children: [
                                      jsxs('div', {
                                        className: 'flex items-center justify-between gap-2',
                                        children: [
                                          jsx('span', {
                                            className: 'truncate text-sm font-medium',
                                            children: s.title || s.preview || 'Untitled chat'
                                          }),
                                          jsx('span', {
                                            className: 'shrink-0 text-[11px] text-(--ui-text-tertiary)',
                                            children: ageLabel((s.last_active || s.started_at || 0) * 1000)
                                          })
                                        ]
                                      }),
                                      s.preview && s.title && jsx('p', {
                                        className: 'line-clamp-1 text-xs text-(--ui-text-secondary)',
                                        children: s.preview
                                      }),
                                      jsxs('div', {
                                        className: 'flex items-center gap-3 text-[11px] text-(--ui-text-tertiary)',
                                        children: [
                                          jsx('span', { children: `${s.message_count || 0} msgs` }),
                                          s.model && jsx('span', { className: 'font-mono', children: s.model }),
                                          s.git_branch && jsxs('span', {
                                            className: 'inline-flex items-center gap-1 font-mono',
                                            children: [jsx(Codicon, { name: 'git-branch', size: '0.65rem' }), s.git_branch]
                                          })
                                        ]
                                      })
                                    ]
                                  })
                                )
                              })
                      )
                    : leftTab === 'rag'
                      ? jsxs('div', {
                          className: 'flex flex-col gap-4',
                          children: [
                            jsxs('div', {
                              className: 'flex items-center gap-2',
                              children: [
                                jsx(Input, {
                                  value: ragQuery,
                                  onChange: (e) => setRagQuery(e.target.value),
                                  onKeyDown: (e) => { if (e.key === 'Enter') setRagSubmitted(ragQuery) },
                                  placeholder: 'Search across instructions, MEMORY.md, snippets & pinned files...'
                                }),
                                jsx(Button, {
                                  size: 'sm',
                                  onClick: () => setRagSubmitted(ragQuery),
                                  disabled: backendOffline || !ragQuery.trim(),
                                  children: 'Search'
                                })
                              ]
                            }),
                            ragLoading && jsx('div', { className: 'flex justify-center py-6', children: jsx(GlyphSpinner, {}) }),
                            ragData?.hits?.length > 0 && jsx('div', {
                              className: 'flex flex-col gap-2',
                              children: ragData.hits.map((h, i) =>
                                jsxs('div', {
                                  key: `${h.source_id}-${h.line}-${i}`,
                                  className: 'rounded-lg border border-(--ui-stroke-secondary) p-3',
                                  children: [
                                    jsxs('div', {
                                      className: 'mb-1.5 flex items-center justify-between text-xs',
                                      children: [
                                        jsx('span', { className: 'font-mono font-medium', children: `${h.name}:${h.line}` }),
                                        jsx(Badge, { variant: 'secondary', className: 'text-[10px]', children: `score ${h.score}` })
                                      ]
                                    }),
                                    jsx('pre', {
                                      className: 'whitespace-pre-wrap break-words font-mono text-[11px] text-(--ui-text-secondary)',
                                      children: h.snippet
                                    })
                                  ]
                                })
                              )
                            }),
                            ragSubmitted && !ragLoading && (!ragData?.hits || ragData.hits.length === 0) && jsx(EmptyState, {
                              title: 'No matching passages',
                              description: `No hits for "${ragSubmitted}" across project knowledge, memory, or instructions.`
                            })
                          ]
                        })
                      : jsxs('div', {
                          className: 'flex flex-col gap-4',
                          children: [
                            jsxs('div', {
                              className: 'flex flex-col gap-2 rounded-lg border border-(--ui-stroke-secondary) p-3',
                              children: [
                                jsxs('div', {
                                  className: 'flex items-center justify-between',
                                  children: [
                                    jsx('span', { className: 'text-xs font-medium', children: 'Quick-add Kanban Task' }),
                                    jsx(Button, {
                                      size: 'sm',
                                      variant: 'ghost',
                                      className: 'h-6 text-[11px]',
                                      onClick: () => host.navigate('/kanban'),
                                      children: 'Open Board →'
                                    })
                                  ]
                                }),
                                jsx(Input, {
                                  value: kbTitle,
                                  onChange: (e) => setKbTitle(e.target.value),
                                  placeholder: 'Task title...'
                                }),
                                jsx(Textarea, {
                                  value: kbBody,
                                  onChange: (e) => setKbBody(e.target.value),
                                  rows: 2,
                                  placeholder: 'Details / acceptance criteria (optional)...'
                                }),
                                jsx('div', {
                                  className: 'flex justify-end',
                                  children: jsx(Button, {
                                    size: 'sm',
                                    disabled: kbBusy || backendOffline || !kbTitle.trim(),
                                    onClick: createKanbanCard,
                                    children: kbBusy ? 'Creating...' : 'Create Card'
                                  })
                                })
                              ]
                            }),
                            (kanban?.tasks || []).length === 0
                              ? jsx(EmptyState, {
                                  title: 'No Kanban tasks linked to this project',
                                  description: `Tasks with project="${project.slug}" or tenant="${project.slug}" appear here.`
                                })
                              : jsx('div', {
                                  className: 'flex flex-col gap-1.5',
                                  children: kanban.tasks.map((t) =>
                                    jsxs('div', {
                                      key: t.id,
                                      className: 'flex items-center justify-between rounded-lg border border-(--ui-stroke-secondary) px-3 py-2 text-xs',
                                      children: [
                                        jsxs('div', {
                                          className: 'min-w-0 flex-1',
                                          children: [
                                            jsx('div', { className: 'truncate font-medium', children: t.title }),
                                            jsx('div', { className: 'text-[11px] text-(--ui-text-tertiary)', children: `${t.id} · ${t.assignee || 'unassigned'}` })
                                          ]
                                        }),
                                        jsx(Badge, { variant: 'outline', className: 'text-[10px] capitalize', children: t.status })
                                      ]
                                    })
                                  )
                                })
                          ]
                        })
                })
              })
            ]
          }),

          // RIGHT COLUMN: Instructions, Memory, Knowledge Base, Folders, Links
          jsx(ScrollArea, {
            className: 'min-h-0 lg:col-span-5 xl:col-span-4',
            children: jsxs('div', {
              className: 'flex flex-col gap-5 p-5',
              children: [
                // 1. Project Instructions
                jsxs('section', {
                  className: 'flex flex-col gap-2',
                  children: [
                    jsxs('div', {
                      className: 'flex items-center justify-between',
                      children: [
                        jsxs('div', {
                          className: 'flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-(--ui-text-secondary)',
                          children: [
                            jsx(Codicon, { name: 'book', size: '0.8rem' }),
                            'Instructions'
                          ]
                        }),
                        jsx(Button, {
                          size: 'sm',
                          variant: 'ghost',
                          className: 'h-6 px-2 text-xs',
                          disabled: backendOffline,
                          onClick: () => setInstrOpen(true),
                          children: instr?.exists ? 'Edit' : '+ Set instructions'
                        })
                      ]
                    }),
                    jsxs('div', {
                      className: 'rounded-lg border border-(--ui-stroke-secondary) p-3 text-xs',
                      children: [
                        instr?.exists
                          ? jsxs(Fragment, {
                              children: [
                                jsxs('div', {
                                  className: 'mb-1.5 flex items-center justify-between text-[11px] text-(--ui-text-tertiary)',
                                  children: [
                                    jsx('span', { className: 'font-mono', children: instr.active_file }),
                                    jsx('span', { children: `${compactNumber(instr.chars)} chars · ~${compactNumber(instr.est_tokens)} tok` })
                                  ]
                                }),
                                jsx('p', {
                                  className: 'line-clamp-4 whitespace-pre-wrap text-(--ui-text-secondary)',
                                  children: instr.content
                                })
                              ]
                            })
                          : jsx('p', {
                              className: 'text-(--ui-text-tertiary)',
                              children: 'No instructions yet. Click "+ Set instructions" to create .hermes.md / AGENTS.md.'
                            })
                      ]
                    })
                  ]
                }),

                // 2. Project Memory
                jsxs('section', {
                  className: 'flex flex-col gap-2',
                  children: [
                    jsxs('div', {
                      className: 'flex items-center justify-between',
                      children: [
                        jsxs('div', {
                          className: 'flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-(--ui-text-secondary)',
                          children: [
                            jsx(Codicon, { name: 'lightbulb', size: '0.8rem' }),
                            'Memory'
                          ]
                        }),
                        jsx(Button, {
                          size: 'sm',
                          variant: 'ghost',
                          className: 'h-6 px-2 text-xs',
                          disabled: backendOffline,
                          onClick: () => setMemOpen(true),
                          children: memory?.exists ? 'Edit' : '+ Add memory'
                        })
                      ]
                    }),
                    jsxs('div', {
                      className: 'flex flex-col gap-2.5 rounded-lg border border-(--ui-stroke-secondary) p-3 text-xs',
                      children: [
                        jsxs('div', {
                          className: 'flex items-center justify-between gap-2',
                          children: [
                            jsx('span', { className: 'text-(--ui-text-secondary)', children: 'Use global account memory' }),
                            jsx(Switch, {
                              checked: memory?.use_account_memory ?? true,
                              disabled: backendOffline,
                              onCheckedChange: toggleAccountMemory
                            })
                          ]
                        }),
                        jsx(Separator, {}),
                        memory?.content?.trim()
                          ? jsx('p', {
                              className: 'line-clamp-4 whitespace-pre-wrap text-(--ui-text-secondary)',
                              children: memory.content
                            })
                          : jsx('p', {
                              className: 'text-(--ui-text-tertiary)',
                              children: 'No project-specific MEMORY.md notes yet.'
                            })
                      ]
                    })
                  ]
                }),

                // 3. Project Knowledge Base (Claude Files + Capacity Meter + RAG)
                jsxs('section', {
                  className: 'flex flex-col gap-2',
                  children: [
                    jsxs('div', {
                      className: 'flex items-center justify-between',
                      children: [
                        jsxs('div', {
                          className: 'flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-(--ui-text-secondary)',
                          children: [
                            jsx(Codicon, { name: 'library', size: '0.8rem' }),
                            `Knowledge (${knowledge?.count || 0})`
                          ]
                        }),
                        jsxs('div', {
                          className: 'flex items-center gap-1',
                          children: [
                            project.primary_path && jsx(Button, {
                              size: 'sm',
                              variant: 'ghost',
                              className: 'h-6 px-2 text-xs',
                              disabled: backendOffline,
                              onClick: () => setPinFileOpen(true),
                              children: '+ Pin file'
                            }),
                            jsx(Button, {
                              size: 'sm',
                              variant: 'ghost',
                              className: 'h-6 px-2 text-xs',
                              disabled: backendOffline,
                              onClick: () => setAddKnowOpen(true),
                              children: '+ Snippet'
                            })
                          ]
                        })
                      ]
                    }),
                    // Capacity meter
                    knowledge && jsxs('div', {
                      className: 'flex flex-col gap-1 rounded-lg border border-(--ui-stroke-secondary) p-2.5 text-[11px]',
                      children: [
                        jsxs('div', {
                          className: 'flex items-center justify-between',
                          children: [
                            jsx('span', {
                              className: 'text-(--ui-text-secondary)',
                              children: `${knowledge.usage_pct || 0}% of context budget (~${compactNumber(knowledge.total_tokens || 0)} tok)`
                            }),
                            knowledge.rag_mode && jsx(Badge, { variant: 'secondary', className: 'text-[10px]', children: 'RAG active' })
                          ]
                        }),
                        jsx('div', {
                          className: 'h-1.5 w-full overflow-hidden rounded-full bg-(--ui-stroke-secondary)',
                          children: jsx('div', {
                            className: 'h-full rounded-full transition-all',
                            style: {
                              width: `${Math.min(100, knowledge.usage_pct || 0)}%`,
                              backgroundColor: color
                            }
                          })
                        })
                      ]
                    }),
                    (knowledge?.items || []).length === 0
                      ? jsx('div', {
                          className: 'rounded-lg border border-dashed border-(--ui-stroke-secondary) p-3 text-xs text-(--ui-text-tertiary)',
                          children: 'Add docs, specs, or pin files from this repo to build project knowledge.'
                        })
                      : jsx('div', {
                          className: 'flex flex-col gap-1.5',
                          children: knowledge.items.map((item) =>
                            jsxs('div', {
                              key: item.id,
                              className: 'flex items-center justify-between gap-2 rounded-lg border border-(--ui-stroke-secondary) px-2.5 py-2 text-xs',
                              children: [
                                jsxs('button', {
                                  type: 'button',
                                  className: 'flex min-w-0 flex-1 items-center gap-2 text-left hover:underline',
                                  onClick: () => setViewKnowItem(item),
                                  children: [
                                    jsx(Codicon, { name: item.kind === 'pinned' ? 'pin' : 'file-text', size: '0.8rem' }),
                                    jsxs('div', {
                                      className: 'min-w-0',
                                      children: [
                                        jsx('div', { className: 'truncate font-medium', children: item.name }),
                                        jsx('div', {
                                          className: 'text-[10px] text-(--ui-text-tertiary)',
                                          children: `${item.kind === 'pinned' ? item.rel_path : 'snippet'} · ~${compactNumber(item.est_tokens)} tok`
                                        })
                                      ]
                                    })
                                  ]
                                }),
                                jsx(Button, {
                                  size: 'sm',
                                  variant: 'ghost',
                                  className: 'h-6 w-6 p-0 text-(--ui-text-tertiary) hover:text-destructive',
                                  onClick: () => deleteKnowledge(item.id),
                                  children: jsx(Codicon, { name: 'close', size: '0.75rem' })
                                })
                              ]
                            })
                          )
                        })
                  ]
                }),

                // 4. Attached Local Folders
                jsxs('section', {
                  className: 'flex flex-col gap-2',
                  children: [
                    jsxs('div', {
                      className: 'flex items-center justify-between',
                      children: [
                        jsxs('div', {
                          className: 'flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-(--ui-text-secondary)',
                          children: [
                            jsx(Codicon, { name: 'folder', size: '0.8rem' }),
                            `Folders (${folders.length})`
                          ]
                        }),
                        jsx(Button, {
                          size: 'sm',
                          variant: 'ghost',
                          className: 'h-6 px-2 text-xs',
                          onClick: () => setAddingFolder((v) => !v),
                          children: addingFolder ? 'Cancel' : '+ Folder'
                        })
                      ]
                    }),
                    addingFolder && jsxs('div', {
                      className: 'flex items-center gap-1.5',
                      children: [
                        jsx(Input, {
                          value: newFolderPath,
                          onChange: (e) => setNewFolderPath(e.target.value),
                          placeholder: 'Absolute folder path...',
                          className: 'h-7 text-xs'
                        }),
                        jsx(Button, { size: 'sm', className: 'h-7 text-xs', onClick: addFolder, children: 'Add' })
                      ]
                    }),
                    folders.length === 0
                      ? jsx('div', { className: 'text-xs text-(--ui-text-tertiary)', children: 'No local folders attached.' })
                      : jsx('div', {
                          className: 'flex flex-col gap-1.5',
                          children: folders.map((f) =>
                            jsxs('div', {
                              key: f.path,
                              className: 'flex items-center justify-between gap-2 rounded-lg border border-(--ui-stroke-secondary) px-2.5 py-1.5 text-xs',
                              children: [
                                jsxs('div', {
                                  className: 'min-w-0 flex-1',
                                  children: [
                                    jsx('div', { className: 'truncate font-mono text-[11px]', children: f.path }),
                                    f.is_primary && jsx('span', { className: 'text-[10px] text-(--ui-text-tertiary)', children: 'Primary workspace' })
                                  ]
                                }),
                                jsxs('div', {
                                  className: 'flex shrink-0 items-center gap-0.5',
                                  children: [
                                    !f.is_primary && jsx(Tip, {
                                      label: 'Set as primary folder',
                                      children: jsx(Button, {
                                        size: 'sm',
                                        variant: 'ghost',
                                        className: 'h-6 w-6 p-0',
                                        onClick: () => setPrimaryFolder(f.path),
                                        children: jsx(Codicon, { name: 'star-empty', size: '0.75rem' })
                                      })
                                    }),
                                    jsx(Button, {
                                      size: 'sm',
                                      variant: 'ghost',
                                      className: 'h-6 w-6 p-0',
                                      onClick: () => pluginCtx?.os?.revealPath(f.path),
                                      children: jsx(Codicon, { name: 'folder-opened', size: '0.75rem' })
                                    }),
                                    jsx(Button, {
                                      size: 'sm',
                                      variant: 'ghost',
                                      className: 'h-6 w-6 p-0 hover:text-destructive',
                                      onClick: () => removeFolder(f.path),
                                      children: jsx(Codicon, { name: 'close', size: '0.75rem' })
                                    })
                                  ]
                                })
                              ]
                            })
                          )
                        })
                  ]
                }),

                // 5. Reference Links (Claude Cowork Projects)
                jsxs('section', {
                  className: 'flex flex-col gap-2',
                  children: [
                    jsxs('div', {
                      className: 'flex items-center justify-between',
                      children: [
                        jsxs('div', {
                          className: 'flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-(--ui-text-secondary)',
                          children: [
                            jsx(Codicon, { name: 'link', size: '0.8rem' }),
                            `Links (${links.length})`
                          ]
                        }),
                        jsx(Button, {
                          size: 'sm',
                          variant: 'ghost',
                          className: 'h-6 px-2 text-xs',
                          disabled: backendOffline,
                          onClick: () => setAddingLink((v) => !v),
                          children: addingLink ? 'Cancel' : '+ Link'
                        })
                      ]
                    }),
                    addingLink && jsxs('div', {
                      className: 'flex flex-col gap-1.5 rounded-lg border border-(--ui-stroke-secondary) p-2',
                      children: [
                        jsx(Input, {
                          value: linkLabel,
                          onChange: (e) => setLinkLabel(e.target.value),
                          placeholder: 'Label (e.g. GitHub Repo, Docs)',
                          className: 'h-7 text-xs'
                        }),
                        jsx(Input, {
                          value: linkUrl,
                          onChange: (e) => setLinkUrl(e.target.value),
                          placeholder: 'https://...',
                          className: 'h-7 text-xs'
                        }),
                        jsx(Button, { size: 'sm', className: 'h-7 text-xs self-end', onClick: addLink, children: 'Save Link' })
                      ]
                    }),
                    links.length > 0 && jsx('div', {
                      className: 'flex flex-col gap-1',
                      children: links.map((l) =>
                        jsxs('div', {
                          key: l.id,
                          className: 'flex items-center justify-between gap-2 rounded-lg border border-(--ui-stroke-secondary) px-2.5 py-1.5 text-xs',
                          children: [
                            jsxs('button', {
                              type: 'button',
                              title: l.url,
                              className: 'flex min-w-0 flex-1 items-center gap-1.5 text-left hover:underline',
                              onClick: () => {
                                const u = String(l.url || '').trim()
                                if (!/^https?:\/\//i.test(u)) {
                                  host.notify({ kind: 'error', message: 'Blocked link with unsupported URL scheme' })
                                  return
                                }
                                pluginCtx?.os?.openExternal(u)
                              },
                              children: [
                                jsx(Codicon, { name: 'link-external', size: '0.75rem' }),
                                jsx('span', { className: 'truncate', children: l.label })
                              ]
                            }),
                            jsx(Button, {
                              size: 'sm',
                              variant: 'ghost',
                              className: 'h-6 w-6 p-0 hover:text-destructive',
                              onClick: () => deleteLink(l.id),
                              children: jsx(Codicon, { name: 'close', size: '0.75rem' })
                            })
                          ]
                        })
                      )
                    })
                  ]
                })
              ]
            })
          })
        ]
      }),

      // Dialogs
      jsx(ProjectFormDialog, { open: editOpen, onOpenChange: setEditOpen, initial: project }),
      jsx(InstructionsDialog, { open: instrOpen, onOpenChange: setInstrOpen, projectId: project.id, instructions: instr, onSaved: refetchWs }),
      jsx(MemoryDialog, { open: memOpen, onOpenChange: setMemOpen, projectId: project.id, memory, onSaved: refetchWs }),
      jsx(AddKnowledgeDialog, { open: addKnowOpen, onOpenChange: setAddKnowOpen, projectId: project.id, onSaved: refetchWs }),
      jsx(PinFileDialog, { open: pinFileOpen, onOpenChange: setPinFileOpen, projectId: project.id, onSaved: refetchWs }),
      jsx(ViewKnowledgeDialog, { open: Boolean(viewKnowItem), onOpenChange: (v) => { if (!v) setViewKnowItem(null) }, projectId: project.id, item: viewKnowItem }),
      jsx(ConfirmDialog, {
        open: confirmDelete,
        onClose: () => setConfirmDelete(false),
        title: `Delete ${project.name}?`,
        description: 'Removes the project record from Hermes. Your local files on disk are NOT deleted.',
        confirmLabel: 'Delete',
        destructive: true,
        onConfirm: deleteProject
      })
    ]
  })
}

function DiscoverReposDialog({ open, onOpenChange, onImported }) {
  const [customRoot, setCustomRoot] = useState('')
  const [submittedRoot, setSubmittedRoot] = useState('')
  const [selected, setSelected] = useState({})
  const [busy, setBusy] = useState(false)

  const { data, isLoading, refetch } = useQuery({
    queryKey: [ID, 'discover', submittedRoot],
    queryFn: () => backendFetch(`/discover${submittedRoot ? `?roots=${encodeURIComponent(submittedRoot)}` : ''}`),
    enabled: open
  })

  useEffect(() => {
    if (!open) return
    setSelected({})
  }, [open])

  const candidates = data?.candidates || []
  const pickedPaths = Object.keys(selected).filter((k) => selected[k])

  const toggle = (path) => setSelected((prev) => ({ ...prev, [path]: !prev[path] }))

  const doImport = async () => {
    if (pickedPaths.length === 0) return
    setBusy(true)
    try {
      const res = await backendFetch('/discover/import', {
        method: 'POST',
        body: { paths: pickedPaths }
      })
      const n = (res?.created || []).length
      host.notify({ kind: 'success', message: `Imported ${n} project${n === 1 ? '' : 's'}` })
      invalidateAll()
      onImported?.()
      onOpenChange(false)
    } catch (e) {
      host.notify({ kind: 'error', message: String(e?.message || e) })
    } finally {
      setBusy(false)
    }
  }

  return jsx(Dialog, {
    open,
    onOpenChange,
    children: jsxs(DialogContent, {
      className: 'sm:max-w-[620px]',
      children: [
        jsxs(DialogHeader, {
          children: [
            jsx(DialogTitle, { children: 'Scan & Import Local Repos' }),
            jsx(DialogDescription, {
              children: 'Unregistered git repos and codebases found on disk. Pick any to register in Hermes Projects.'
            })
          ]
        }),
        jsxs('div', {
          className: 'flex flex-col gap-3',
          children: [
            jsxs('div', {
              className: 'flex items-center gap-2',
              children: [
                jsx(Input, {
                  value: customRoot,
                  onChange: (e) => setCustomRoot(e.target.value),
                  onKeyDown: (e) => { if (e.key === 'Enter') setSubmittedRoot(customRoot.trim()) },
                  placeholder: 'Optional folder to scan (default: ~/projects, ~/source/repos, ~)...',
                  className: 'h-8 text-xs'
                }),
                jsx(Button, {
                  size: 'sm',
                  variant: 'outline',
                  className: 'h-8 text-xs',
                  onClick: () => { setSubmittedRoot(customRoot.trim()); refetch() },
                  children: 'Scan'
                })
              ]
            }),
            jsx(ScrollArea, {
              className: 'h-[320px] rounded-md border border-(--ui-stroke-secondary) p-2',
              children: isLoading
                ? jsx('div', { className: 'flex h-full items-center justify-center', children: jsx(GlyphSpinner, {}) })
                : data?._backendOffline
                  ? jsx('div', { className: 'p-4 text-xs text-(--ui-text-tertiary)', children: 'Projects backend is offline — restart Hermes gateway once to enable repo discovery.' })
                  : candidates.length === 0
                    ? jsx(EmptyState, {
                        title: 'All local repos already imported',
                        description: 'No unregistered git repos or codebases found in scanned folders.'
                      })
                    : jsx('div', {
                        className: 'flex flex-col gap-1',
                        children: candidates.map((c) =>
                          jsxs('label', {
                            key: c.path,
                            className: 'flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-2 text-xs hover:bg-(--chrome-action-hover)',
                            children: [
                              jsx(Checkbox, {
                                checked: Boolean(selected[c.path]),
                                onCheckedChange: () => toggle(c.path)
                              }),
                              jsxs('div', {
                                className: 'min-w-0 flex-1',
                                children: [
                                  jsxs('div', {
                                    className: 'flex items-center gap-1.5',
                                    children: [
                                      jsx('span', { className: 'truncate font-medium', children: c.name }),
                                      c.is_repo && c.branch && jsxs(Badge, {
                                        variant: 'outline',
                                        className: 'gap-1 font-mono text-[10px]',
                                        children: [jsx(Codicon, { name: 'git-branch', size: '0.65rem' }), c.branch]
                                      }),
                                      c.instruction_file && jsx(Badge, { variant: 'secondary', className: 'font-mono text-[10px]', children: c.instruction_file })
                                    ]
                                  }),
                                  jsx('div', { className: 'truncate font-mono text-[10px] text-(--ui-text-tertiary)', children: c.path })
                                ]
                              })
                            ]
                          })
                        )
                      })
            })
          ]
        }),
        jsxs(DialogFooter, {
          children: [
            jsx(Button, { variant: 'ghost', onClick: () => onOpenChange(false), children: 'Cancel' }),
            jsx(Button, {
              disabled: busy || pickedPaths.length === 0,
              onClick: doImport,
              children: busy ? 'Importing...' : `Import (${pickedPaths.length})`
            })
          ]
        })
      ]
    })
  })
}

// ---------------------------------------------------------------------------
// Main Projects Hub Page (Grid View + Detail Drill-in)
// ---------------------------------------------------------------------------

function ProjectsHubPage() {
  const profile = useValue(host.state.profile)
  const selectedId = useValue($selectedProjectId)
  const createOpen = useValue($openCreateModal)
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('active')
  const [sortBy, setSortBy] = useState('recent')
  const [discoverOpen, setDiscoverOpen] = useState(false)

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: [ID, 'list', profile],
    queryFn: () => host.request('projects.list', { profile }),
    refetchInterval: 20000
  })

  const { data: meta } = useQuery({
    queryKey: [ID, 'meta', profile],
    queryFn: () => backendFetch('/meta'),
    refetchInterval: 30000
  })

  const projects = data?.projects || []
  const activeId = data?.active_id || null
  const starredSet = useMemo(() => new Set(meta?.starred || []), [meta])
  const summaries = meta?.summaries || {}

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedId) || null,
    [projects, selectedId]
  )

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    let list = projects.filter((p) => {
      if (filter === 'active' && p.archived) return false
      if (filter === 'archived' && !p.archived) return false
      if (filter === 'starred' && (!starredSet.has(p.id) || p.archived)) return false
      if (!q) return true
      return (
        String(p.name || '').toLowerCase().includes(q) ||
        String(p.slug || '').toLowerCase().includes(q) ||
        String(p.description || '').toLowerCase().includes(q) ||
        String(p.primary_path || '').toLowerCase().includes(q)
      )
    })
    list = [...list].sort((a, b) => {
      const sa = starredSet.has(a.id) ? 1 : 0
      const sb = starredSet.has(b.id) ? 1 : 0
      if (sa !== sb) return sb - sa
      if (sortBy === 'name') return String(a.name).localeCompare(String(b.name))
      return (b.created_at || 0) - (a.created_at || 0)
    })
    return list
  }, [projects, search, filter, sortBy, starredSet])

  const toggleStarCard = async (e, pid) => {
    e.stopPropagation()
    if (meta?._backendOffline) return
    haptic('tap')
    await backendFetch(`/workspace/${pid}/star`, { method: 'POST', body: {} })
    invalidateAll()
  }

  if (selectedProject) {
    return jsx(ProjectDetailView, {
      project: selectedProject,
      isActive: selectedProject.id === activeId,
      onBack: () => $selectedProjectId.set(null)
    })
  }

  return jsxs('div', {
    className: 'flex h-full flex-col overflow-hidden',
    children: [
      // Header
      jsxs('div', {
        className: 'flex shrink-0 items-center justify-between gap-3 border-b border-(--ui-stroke-secondary) px-6 py-4',
        children: [
          jsxs('div', {
            className: 'flex items-center gap-2.5',
            children: [
              jsx(Codicon, { name: 'repo', size: '1.1rem' }),
              jsx('h1', { className: 'text-lg font-semibold', children: 'Projects' }),
              jsx(Badge, { variant: 'secondary', className: 'text-xs', children: projects.filter((p) => !p.archived).length })
            ]
          }),
          jsxs('div', {
            className: 'flex items-center gap-2',
            children: [
              jsxs(Button, {
                size: 'sm',
                variant: 'outline',
                onClick: () => setDiscoverOpen(true),
                className: 'gap-1.5',
                children: [jsx(Codicon, { name: 'search', size: '0.85rem' }), 'Scan repos']
              }),
              jsxs(Button, {
                size: 'sm',
                onClick: () => $openCreateModal.set(true),
                className: 'gap-1.5',
                children: [jsx(Codicon, { name: 'add', size: '0.85rem' }), 'New project']
              })
            ]
          })
        ]
      }),

      // Search + Filter Bar
      jsxs('div', {
        className: 'flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-(--ui-stroke-secondary) px-6 py-2.5',
        children: [
          jsx('div', {
            className: 'w-64',
            children: jsx(SearchField, {
              value: search,
              onChange: setSearch,
              placeholder: 'Search projects...'
            })
          }),
          jsxs('div', {
            className: 'flex items-center gap-2',
            children: [
              ['active', 'starred', 'all', 'archived'].map((f) =>
                jsx(Button, {
                  key: f,
                  size: 'sm',
                  variant: filter === f ? 'secondary' : 'ghost',
                  className: 'h-7 px-2.5 text-xs capitalize',
                  onClick: () => setFilter(f),
                  children: f
                })
              ),
              jsx(Separator, { orientation: 'vertical', className: 'h-4' }),
              jsx(Button, {
                size: 'sm',
                variant: 'ghost',
                className: 'h-7 px-2 text-xs',
                onClick: () => setSortBy((s) => (s === 'recent' ? 'name' : 'recent')),
                children: sortBy === 'recent' ? 'Sort: Recent' : 'Sort: A–Z'
              })
            ]
          })
        ]
      }),

      // Grid Body
      jsx(ScrollArea, {
        className: 'min-h-0 flex-1',
        children: jsx('div', {
          className: 'p-6',
          children: isLoading
            ? jsx('div', { className: 'flex justify-center py-16', children: jsx(GlyphSpinner, {}) })
            : error
              ? jsx(ErrorState, {
                  title: 'Failed to load projects',
                  description: String(error?.message || error),
                  children: jsx(Button, { size: 'sm', variant: 'outline', onClick: () => refetch(), children: 'Retry' })
                })
              : filtered.length === 0
                ? jsx(EmptyState, {
                    title: search ? 'No matching projects' : 'No projects yet',
                    description: search
                      ? 'Try a different search term or filter.'
                      : 'Create a project to organize chats, instructions, memory, and local folders.'
                  })
                : jsx('div', {
                    className: 'grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3',
                    children: filtered.map((p) => {
                      const sum = summaries[p.id]
                      const color = projectAccent(p)
                      const starred = starredSet.has(p.id)
                      const isAct = p.id === activeId
                      return jsxs('div', {
                        key: p.id,
                        role: 'button',
                        tabIndex: 0,
                        onClick: () => {
                          haptic('tap')
                          $selectedProjectId.set(p.id)
                        },
                        onKeyDown: (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            $selectedProjectId.set(p.id)
                          }
                        },
                        className: 'group flex cursor-pointer flex-col justify-between gap-3 rounded-xl border border-(--ui-stroke-secondary) p-4 text-left transition-all hover:border-(--ui-accent) hover:bg-(--chrome-action-hover)',
                        children: [
                          jsxs('div', {
                            className: 'flex flex-col gap-1.5',
                            children: [
                              jsxs('div', {
                                className: 'flex items-start justify-between gap-2',
                                children: [
                                  jsxs('div', {
                                    className: 'flex min-w-0 items-center gap-2',
                                    children: [
                                      jsx('span', {
                                        className: 'inline-block size-2.5 rounded-full shrink-0',
                                        style: { backgroundColor: color }
                                      }),
                                      jsx('span', { className: 'truncate text-sm font-semibold', children: p.name }),
                                      isAct && jsx(Badge, { variant: 'secondary', className: 'text-[10px]', children: 'Active' })
                                    ]
                                  }),
                                  !meta?._backendOffline && jsx('button', {
                                    type: 'button',
                                    className: 'rounded p-1 text-(--ui-text-tertiary) hover:text-amber-400',
                                    onClick: (e) => toggleStarCard(e, p.id),
                                    children: jsx(Codicon, {
                                      name: starred ? 'star-full' : 'star-empty',
                                      size: '0.85rem',
                                      className: starred ? 'text-amber-400' : ''
                                    })
                                  })
                                ]
                              }),
                              jsx('p', {
                                className: 'line-clamp-2 min-h-[2rem] text-xs text-(--ui-text-secondary)',
                                children: p.description || p.primary_path || 'Workspace project'
                              })
                            ]
                          }),
                          jsxs('div', {
                            className: 'flex flex-wrap items-center gap-1.5 text-[11px] text-(--ui-text-tertiary)',
                            children: [
                              sum?.git?.is_repo && sum?.git?.branch && jsxs(Badge, {
                                variant: 'outline',
                                className: 'gap-1 font-mono text-[10px]',
                                children: [
                                  jsx(Codicon, { name: 'git-branch', size: '0.65rem' }),
                                  sum.git.branch,
                                  sum.git.dirty > 0 ? `*` : ''
                                ]
                              }),
                              sum?.has_instructions && jsx(Badge, {
                                variant: 'secondary',
                                className: 'font-mono text-[10px]',
                                children: sum.instruction_file
                              }),
                              sum?.has_memory && jsx(Badge, { variant: 'secondary', className: 'text-[10px]', children: 'Memory' }),
                              (sum?.knowledge_count || 0) > 0 && jsx(Badge, {
                                variant: 'outline',
                                className: 'text-[10px]',
                                children: `${sum.knowledge_count} files`
                              }),
                              (sum?.kanban_open || 0) > 0 && jsx(Badge, {
                                variant: 'outline',
                                className: 'text-[10px]',
                                children: `${sum.kanban_open} tasks`
                              })
                            ]
                          })
                        ]
                      })
                    })
                  })
        })
      }),

      jsx(ProjectFormDialog, {
        open: createOpen,
        onOpenChange: (v) => $openCreateModal.set(v),
        onSaved: (id) => { if (id) $selectedProjectId.set(id) }
      }),
      jsx(DiscoverReposDialog, {
        open: discoverOpen,
        onOpenChange: setDiscoverOpen,
        onImported: () => refetch()
      })
    ]
  })
}

// ---------------------------------------------------------------------------
// Plugin Registration
// ---------------------------------------------------------------------------

export default {
  id: ID,
  name: 'Projects Hub',
  description: 'Claude-style Projects workspace tab — instructions, memory, knowledge base, local RAG search, links, sessions, and Kanban.',
  register(ctx) {
    pluginCtx = ctx

    ctx.onEvent('projects.changed', () => {
      invalidateAll()
    })

    const openProjects = () => host.navigate(ROUTE)
    const openNewProject = () => {
      $selectedProjectId.set(null)
      $openCreateModal.set(true)
      host.navigate(ROUTE)
    }

    ctx.registerMany([
      {
        id: 'page',
        area: ROUTES_AREA,
        data: { path: ROUTE },
        render: () => jsx(ProjectsHubPage, {})
      },
      {
        id: 'nav',
        area: SIDEBAR_NAV_AREA,
        order: 45,
        data: { path: ROUTE, label: 'Projects', codicon: 'repo' }
      },
      {
        id: 'active-chip',
        area: STATUSBAR_AREAS.right,
        order: 75,
        render: () => jsx(ActiveProjectChip, {})
      },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: {
          id: 'projects-hub.open',
          label: 'Open Projects Hub',
          keywords: ['projects', 'workspace', 'claude', 'knowledge', 'instructions'],
          run: openProjects
        }
      },
      {
        id: 'new',
        area: PALETTE_AREA,
        data: {
          id: 'projects-hub.new',
          action: 'projects-hub.new',
          label: 'New Project',
          keywords: ['project', 'new', 'create', 'workspace'],
          run: openNewProject
        }
      },
      {
        id: 'new-keybind',
        area: KEYBINDS_AREA,
        data: {
          id: 'projects-hub.new',
          category: 'view',
          defaults: ['mod+alt+p'],
          label: 'New Project',
          run: openNewProject
        }
      }
    ])

    ctx.onDispose(() => {
      pluginCtx = null
    })
  }
}
