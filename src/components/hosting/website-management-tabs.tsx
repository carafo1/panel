'use client'

/**
 * website-management-tabs.tsx
 *
 * Six new website-management tab components for the upgraded Website Deployment
 * module of Apsamo Panel. Each component is a self-contained client UI that
 * consumes the new REST endpoints documented in the API contract:
 *
 *   1. DatabaseTab    — auto-provisioned MySQL/MariaDB/PostgreSQL databases (CRUD + reveal + test)
 *   2. BackupsTab     — project-level backup files (CRUD + blob download + restore)
 *   3. FilesTab       — file manager (navigate/upload/edit/rename/mkdir/delete)
 *   4. TerminalTab    — interactive shell inside the project container
 *   5. ResourcesTab   — live CPU/RAM/Storage/network usage + 24h history charts
 *   6. DomainsTab     — multi-domain management (CRUD + primary + SSL + verify)
 *
 * The components follow the existing patterns in `hosting-panel.tsx`:
 *   - shadcn/ui components only (Card, Button, Input, Label, Select, Dialog, …)
 *   - brand primary (the --primary token) for actions, like the rest of the panel
 *   - lucide-react icons
 *   - toast notifications via sonner
 *   - mobile-first responsive design
 *   - light + dark mode via Tailwind CSS variables
 */

import { useState, useEffect, useCallback, useRef } from 'react'
import { useConfirmDialog } from '@/components/hosting/confirm-dialog'
import { toast } from 'sonner'
import { PROXY_BODY_LIMIT_BYTES, formatMegabytes } from '@/lib/request-limits'
import { InlineError } from '@/components/hosting/site/shared'
import { announceMailboxes, OPEN_MAILBOX_CREATE } from '@/components/hosting/site/mail-events'
import { DomainConnectInstructions } from '@/components/hosting/domain-connect-instructions'
import { normalizeDomainInput, splitHostname } from '@/components/hosting/domain-connect'
import { WORDPRESS_ROOT, WORDPRESS_TERMINAL_EXAMPLES } from '@/lib/wordpress-tools'
import {
  Database as DatabaseIcon,
  HardDrive,
  Archive,
  File as FileIcon,
  Folder,
  FolderOpen,
  FilePlus,
  FolderPlus,
  Upload,
  Download,
  Edit,
  Trash2,
  Eye,
  EyeOff,
  Plus,
  RefreshCw,
  Loader2,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Terminal as TerminalIcon,
  Activity,
  Cpu,
  MemoryStick,
  Network,
  Globe,
  Shield,
  ShieldCheck,
  ShieldAlert,
  Copy,
  ChevronRight,
  Home,
  Clock,
  X,
  ArrowUp,
  Save,
  PlugZap,
  Server,
  Link2,
  CircleAlert,
  TrendingUp,
  Mail,
  AtSign,
  KeyRound,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Cloud,
  CloudOff,
} from 'lucide-react'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'
import { Separator } from '@/components/ui/separator'
import { Switch } from '@/components/ui/switch'
import { Progress } from '@/components/ui/progress'
import { Textarea } from '@/components/ui/textarea'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'

// ─── Shared helpers ──────────────────────────────────────────────────

/** The httpOnly session cookie authenticates same-origin requests. */
function getAuthHeaders(): Record<string, string> {
  return { 'Content-Type': 'application/json' }
}

function timeAgo(dateStr: string): string {
  const seconds = Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000)
  if (seconds < 0) return 'just now'
  if (seconds < 60) return 'just now'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d ago`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months}mo ago`
  return `${Math.floor(months / 12)}y ago`
}

function formatDate(dateStr: string): string {
  try {
    return new Date(dateStr).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return dateStr
  }
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes < 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let n = bytes
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${units[i]}`
}

function formatUptime(seconds: number): string {
  if (!seconds || seconds < 0) return '—'
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const parts: string[] = []
  if (days > 0) parts.push(`${days}d`)
  if (hours > 0) parts.push(`${hours}h`)
  parts.push(`${minutes}m`)
  return parts.join(' ')
}

function maskPassword(value: string): string {
  if (!value) return '—'
  if (value.length <= 4) return '****'
  return `****${value.slice(-4)}`
}

async function copyToClipboard(text: string, label = 'Copied to clipboard') {
  try {
    await navigator.clipboard.writeText(text)
    toast.success(label)
  } catch {
    // Fallback for browsers without clipboard API
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    try {
      document.execCommand('copy')
      toast.success(label)
    } catch {
      toast.error('Failed to copy')
    } finally {
      document.body.removeChild(ta)
    }
  }
}

// Primary action classes: the brand --primary token, as on the rest of the panel.
const primaryBtn = 'bg-primary hover:bg-primary/90 text-primary-foreground'
const primaryText = 'text-indigo-600 dark:text-indigo-400'

// ─── Types ───────────────────────────────────────────────────────────

interface WebsiteDatabase {
  id: string
  name: string
  type: string // mysql | mariadb | postgres | sqlite
  host: string
  port: number
  username: string
  /** Always present: first 2 chars + "****". */
  passwordMasked: string
  /** Plaintext — only populated when the row was fetched with ?reveal=true. */
  passwordPlain?: string
  externalRef?: string | null
  isPrimary: boolean
  createdAt: string
}

/**
 * Shape returned by POST /databases right after provisioning. Distinct from
 * {@link WebsiteDatabase}: the freshly generated password is returned in
 * plaintext exactly once here, so it can be shown for the customer to save.
 */
interface CreatedDatabase {
  name: string
  type: string
  host: string
  port: number
  username: string
  password: string
  externalRef?: string | null
}

interface WebsiteBackup {
  id: string
  filename: string
  sizeBytes: number
  status: string // pending | running | completed | failed
  type: string // manual | scheduled | pre-deploy
  note?: string | null
  createdAt: string
  /** Platform off-site copy: null | pending | uploading | stored | failed */
  offsiteStatus?: string | null
  offsiteAt?: string | null
  /** false when only the off-site copy is left (download/restore still work). */
  localPresent?: boolean
}

/** Small off-site state next to a backup. Nothing when off-site copies are not in use. */
function OffsiteBadge({ b }: { b: WebsiteBackup }) {
  if (b.status !== 'completed' && b.status !== 'partial') return null
  const s = b.offsiteStatus
  if (s === 'stored') {
    return (
      <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400" title={b.offsiteAt ? `Copied off-site ${formatDate(b.offsiteAt)}` : undefined}>
        <Cloud className="size-3" aria-hidden />
        Stored off-site{b.localPresent === false ? ' only' : ''}
      </span>
    )
  }
  if (s === 'pending' || s === 'uploading') {
    return (
      <span className="inline-flex items-center gap-1">
        <Loader2 className="size-3 animate-spin" aria-hidden />
        Uploading off-site
      </span>
    )
  }
  if (s === 'failed') {
    return (
      <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-400" title="The local backup is fine. The off-site copy is retried automatically.">
        <CloudOff className="size-3" aria-hidden />
        Off-site copy failed
      </span>
    )
  }
  return null
}

interface FileEntry {
  name: string
  path: string
  absolutePath?: string
  type: 'file' | 'directory' | 'symlink'
  size: number
  modifiedAt?: string
  permissions?: string
}

interface FileListResponse {
  files: FileEntry[]
  currentPath: string
  parentPath?: string | null
}

interface TerminalSession {
  id: string
  createdAt: string
  lastActivity?: string
  cwd?: string
}

interface TerminalRunResult {
  stdout: string
  stderr: string
  exitCode: number
  cwd: string
  durationMs: number
}

interface ResourceCurrent {
  cpuCores: number
  cpuPercent: number
  ramMB: number
  ramUsedMB: number
  storageGB: number
  storageUsedGB: number
  networkRxBytes: number
  networkTxBytes: number
  uptimeSeconds: number
  status: string
}

interface ResourceHistoryPoint {
  timestamp: string
  cpuPercent: number
  ramUsedMB: number
  storageUsedGB: number
}

interface ResourceResponse {
  current: ResourceCurrent
  history: ResourceHistoryPoint[]
}

interface WebsiteDomain {
  id: string
  domain: string
  isPrimary: boolean
  sslEnabled: boolean
  sslStatus: string // none | pending | issued | failed | renewing
  verified: boolean
  verificationMethod?: string | null
  /** 'nameserver' (default) or 'manual': decides the connection steps shown. */
  connectionMethod?: string
  /** Present only while unverified — the value to publish as TXT. */
  verificationToken?: string | null
  verifiedAt?: string | null
  lastCheckError?: string | null
  lastCheckedAt?: string | null
  /** Server-derived pipeline stage. */
  connection?: {
    stage:
      | 'awaiting_nameservers'
      | 'nameservers_verified'
      | 'configuring_dns'
      | 'installing_ssl'
      | 'live'
      | 'blocked'
    label: string
    detail: string
    percent: number
    needsAction: boolean
  }
  createdAt: string
}

/**
 * The connection pipeline for a custom domain.
 *
 * Every stage reflects something OBSERVED: "Live" means an HTTPS request to
 * the domain succeeded, not that the hostname was written to a config file.
 */
const CONNECTION_STEPS = [
  { key: 'awaiting_nameservers', label: 'Nameservers' },
  { key: 'nameservers_verified', label: 'DNS' },
  { key: 'installing_ssl', label: 'SSL' },
  { key: 'live', label: 'Live' },
] as const

function ConnectionPipeline({ d }: { d: WebsiteDomain }) {
  const conn = d.connection
  if (!conn) return null
  const reached =
    conn.stage === 'live' ? 3
      : conn.stage === 'installing_ssl' ? 2
      : conn.stage === 'nameservers_verified' || conn.stage === 'configuring_dns' ? 1
      : 0
  const blocked = conn.stage === 'blocked'

  return (
    <div className="mt-2 space-y-1.5">
      <div className="flex items-center gap-1">
        {CONNECTION_STEPS.map((step, i) => {
          const done = !blocked && i <= reached
          const current = !blocked && i === reached && conn.stage !== 'live'
          return (
            <div key={step.key} className="flex flex-1 items-center gap-1">
              <div
                className={`h-1.5 flex-1 rounded-full transition-all duration-500 ${
                  blocked
                    ? 'bg-red-500/30'
                    : done
                      ? 'bg-indigo-500'
                      : 'bg-muted'
                }`}
                title={step.label}
              />
              {current && (
                <Loader2 className="size-3 shrink-0 animate-spin text-muted-foreground" />
              )}
            </div>
          )
        })}
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium">
          {CONNECTION_STEPS.map((s) => s.label).join(' → ')}
        </span>
        <span
          className={`text-[11px] ${
            blocked
              ? 'text-red-600 dark:text-red-400'
              : conn.stage === 'live'
                ? 'text-indigo-600 dark:text-indigo-400'
                : 'text-muted-foreground'
          }`}
        >
          {conn.label}
        </span>
      </div>
      <p className="text-[11px] text-muted-foreground">{conn.detail}</p>
    </div>
  )
}

interface EmailMailbox {
  id: string
  address: string
  localPart: string
  domainId: string
  domainName: string | null
  password: string // masked unless just-created
  quota: number // bytes
  /** 'pending': saved while the mail server failed; it does not work yet. */
  status?: 'active' | 'disabled' | 'pending'
  active: boolean
  isDefault: boolean
  mailcowId?: string | null
  dkimEnabled: boolean
  createdAt: string
  updatedAt: string
}

interface EmailDnsRecord {
  type: string
  name: string
  value: string
  priority?: number
}

interface EmailDnsRecordsResponse {
  domain: string
  mailServer: string
  records: {
    mx: EmailDnsRecord
    spf: EmailDnsRecord
    dmarc: EmailDnsRecord
    dkim: EmailDnsRecord
    autodiscover?: EmailDnsRecord
    autoconfig?: EmailDnsRecord
  }
}

// ═══════════════════════════════════════════════════════════════════════
// 1. DatabaseTab
// ═══════════════════════════════════════════════════════════════════════

/** Database names the server accepts (databases POST, INVALID_DATABASE_NAME). */
const DB_NAME_RE = /^[a-z][a-z0-9_]{0,47}$/

export function DatabaseTab({ projectId }: { projectId: string }) {
  const [databases, setDatabases] = useState<WebsiteDatabase[]>([])
  const [loading, setLoading] = useState(true)
  const [revealed, setRevealed] = useState<Record<string, string>>({})
  const [revealing, setRevealing] = useState<Record<string, boolean>>({})
  const [testing, setTesting] = useState<Record<string, boolean>>({})
  const [openingPma, setOpeningPma] = useState<Record<string, boolean>>({})
  const [openingPgAdmin, setOpeningPgAdmin] = useState<Record<string, boolean>>({})
  const [resetPwFor, setResetPwFor] = useState<WebsiteDatabase | null>(null)
  const [resettingPw, setResettingPw] = useState(false)
  const [newPw, setNewPw] = useState<{
    name: string
    username: string
    password: string
  } | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [createType, setCreateType] = useState<'mysql' | 'mariadb' | 'postgres' | 'sqlite'>('mysql')
  const [createName, setCreateName] = useState('')
  /** Shown in the create dialog: name problems under the field, others below. */
  const [createErrors, setCreateErrors] = useState<{ name?: string; form?: string }>({})
  const [creating, setCreating] = useState(false)
  const [createdDb, setCreatedDb] = useState<CreatedDatabase | null>(null)
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)

  const [loadError, setLoadError] = useState<string | null>(null)

  const fetchDatabases = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const res = await fetch(`/api/hosting/${projectId}/databases`, {
        headers: getAuthHeaders(),
      })
      const data = await res.json()
      if (res.ok) {
        setDatabases(data.databases || [])
      } else {
        setLoadError(data.error || `The server answered ${res.status}.`)
      }
    } catch {
      setLoadError('Network error. Check your connection and try again.')
    } finally {
      setLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    fetchDatabases()
  }, [fetchDatabases])

  const handleReveal = async (db: WebsiteDatabase) => {
    if (revealed[db.id]) {
      // Toggle off
      setRevealed((prev) => {
        const next = { ...prev }
        delete next[db.id]
        return next
      })
      return
    }
    setRevealing((p) => ({ ...p, [db.id]: true }))
    try {
      const res = await fetch(
        `/api/hosting/${projectId}/databases/${db.id}?reveal=true`,
        { headers: getAuthHeaders() }
      )
      const data = await res.json()
      const plain = data?.database?.passwordPlain
      if (res.ok && typeof plain === 'string' && plain !== '') {
        setRevealed((prev) => ({ ...prev, [db.id]: plain }))
      } else if (res.ok) {
        // Row exists but the stored secret could not be decrypted (e.g. the
        // ENCRYPTION_KEY changed since it was provisioned). Say so plainly
        // instead of silently showing a blank field.
        toast.error(
          'This password could not be decrypted. Use "Reset password" to generate a new one.'
        )
      } else {
        toast.error(data.error || 'Failed to reveal password')
      }
    } catch {
      toast.error('Network error revealing password')
    } finally {
      setRevealing((p) => ({ ...p, [db.id]: false }))
    }
  }

  const handleTest = async (db: WebsiteDatabase) => {
    setTesting((p) => ({ ...p, [db.id]: true }))
    try {
      const res = await fetch(`/api/hosting/${projectId}/databases/${db.id}`, {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ action: 'test' }),
      })
      const data = await res.json()
      if (res.ok && data.ok) {
        toast.success(data.message || `Connection to ${db.name} successful`)
      } else {
        toast.error(data.message || data.error || `Connection to ${db.name} failed`)
      }
    } catch {
      toast.error('Network error testing connection')
    } finally {
      setTesting((p) => ({ ...p, [db.id]: false }))
    }
  }

  /**
   * Open pgAdmin for a PostgreSQL database via panel SSO. Same popup-blocker
   * dance as phpMyAdmin: claim the tab on the click, fill it in afterwards.
   */
  const handleOpenPgAdmin = async (db: WebsiteDatabase) => {
    const tab = window.open('', '_blank')
    setOpeningPgAdmin((p) => ({ ...p, [db.id]: true }))
    try {
      const res = await fetch(
        `/api/hosting/${projectId}/databases/${db.id}/pgadmin?json=1`,
        { headers: getAuthHeaders() }
      )
      const data = await res.json()
      if (!res.ok || !data.url) {
        throw new Error(data.error || 'Could not start a pgAdmin session')
      }
      if (tab) tab.location.href = data.url
      else window.location.href = data.url
    } catch (err) {
      tab?.close()
      toast.error(err instanceof Error ? err.message : 'Failed to open pgAdmin')
    } finally {
      setOpeningPgAdmin((p) => ({ ...p, [db.id]: false }))
    }
  }

  /**
   * Rotate a database user's password. The new secret comes back once, so we
   * surface it in a dialog for the customer to copy before it is masked again.
   */
  const handleResetPassword = async (db: WebsiteDatabase) => {
    setResettingPw(true)
    try {
      const res = await fetch(`/api/hosting/${projectId}/databases/${db.id}`, {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ action: 'reset-password' }),
      })
      const data = await res.json()
      if (!res.ok || !data.password) {
        throw new Error(data.error || 'Failed to reset password')
      }
      setResetPwFor(null)
      setNewPw({ name: db.name, username: db.username, password: data.password })
      // Show the fresh secret in the row too, so it lines up with the dialog.
      setRevealed((prev) => ({ ...prev, [db.id]: data.password }))
      fetchDatabases()
      toast.success('Database password reset')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to reset password')
    } finally {
      setResettingPw(false)
    }
  }

  /**
   * Open phpMyAdmin for a database via panel SSO. The blank tab is opened up
   * front, while we still have the user's click, so the popup blocker doesn't
   * swallow it while the one-time session is being minted.
   */
  const handleOpenPma = async (db: WebsiteDatabase) => {
    const tab = window.open('', '_blank')
    setOpeningPma((p) => ({ ...p, [db.id]: true }))
    try {
      const res = await fetch(
        `/api/hosting/${projectId}/databases/${db.id}/pma?json=1`,
        { headers: getAuthHeaders() }
      )
      const data = await res.json()
      if (!res.ok || !data.url) {
        throw new Error(data.error || 'Could not start a phpMyAdmin session')
      }
      if (tab) tab.location.href = data.url
      else window.location.href = data.url
    } catch (err) {
      tab?.close()
      toast.error(err instanceof Error ? err.message : 'Failed to open phpMyAdmin')
    } finally {
      setOpeningPma((p) => ({ ...p, [db.id]: false }))
    }
  }

  const handleCreate = async () => {
    const name = createName.trim()
    // Same rule the server applies (INVALID_DATABASE_NAME).
    if (name && !DB_NAME_RE.test(name)) {
      setCreateErrors({
        name: 'Start with a lowercase letter, then use lowercase letters, digits or underscores (up to 48 characters).',
      })
      return
    }
    setCreateErrors({})
    setCreating(true)
    try {
      const res = await fetch(`/api/hosting/${projectId}/databases`, {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({
          type: createType,
          name: createName.trim() || undefined,
        }),
      })
      const data = await res.json()
      if (res.ok && data.database) {
        setCreatedDb(data.database)
        setCreateOpen(false)
        setCreateName('')
        setCreateType('mysql')
        fetchDatabases()
        toast.success('Database provisioned')
      } else if (data.code === 'INVALID_DATABASE_NAME') {
        setCreateErrors({ name: data.error || 'That database name is not allowed.' })
      } else {
        // e.g. 409 NO_SERVER: the server's own explanation, shown in the dialog.
        setCreateErrors({ form: data.error || 'The database could not be created. Try again.' })
      }
    } catch {
      setCreateErrors({ form: 'Network error. Check your connection and try again.' })
    } finally {
      setCreating(false)
    }
  }

  const handleDelete = async () => {
    if (!deleteId) return
    setDeleting(true)
    try {
      const res = await fetch(
        `/api/hosting/${projectId}/databases/${deleteId}`,
        { method: 'DELETE', headers: getAuthHeaders() }
      )
      const data = await res.json()
      if (res.ok) {
        toast.success('Database deleted')
        setRevealed((prev) => {
          const next = { ...prev }
          delete next[deleteId]
          return next
        })
        setDeleteId(null)
        fetchDatabases()
      } else {
        toast.error(data.error || 'Failed to delete database')
      }
    } catch {
      toast.error('Network error deleting database')
    } finally {
      setDeleting(false)
    }
  }

  const dbTypeBadge = (type: string) => {
    const lower = (type || '').toLowerCase()
    if (lower === 'mariadb') {
      return (
        <Badge variant="outline" className="bg-amber-50 text-amber-700 dark:bg-amber-900/20 dark:text-amber-400 border-amber-200 dark:border-amber-900/50">
          MariaDB
        </Badge>
      )
    }
    if (lower === 'postgres' || lower === 'postgresql') {
      return (
        <Badge variant="outline" className="bg-cyan-100 text-cyan-700 dark:bg-cyan-950 dark:text-cyan-300 border-cyan-200 dark:border-cyan-900/50">
          PostgreSQL
        </Badge>
      )
    }
    if (lower === 'sqlite') {
      return (
        <Badge variant="outline" className="bg-gray-50 text-gray-700 dark:bg-gray-800/30 dark:text-gray-400 border-gray-200 dark:border-gray-700">
          SQLite
        </Badge>
      )
    }
    return (
      <Badge variant="outline" className="bg-indigo-50 text-indigo-700 dark:bg-indigo-900/20 dark:text-indigo-400 border-indigo-200 dark:border-indigo-900/50">
        MySQL
      </Badge>
    )
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <CardTitle className="text-lg flex items-center gap-2">
              <DatabaseIcon className={`size-5 ${primaryText}`} />
              Databases
            </CardTitle>
            <CardDescription className="mt-1">
              Auto-provisioned MySQL / MariaDB / PostgreSQL databases for this project.
              Credentials are encrypted at rest.
            </CardDescription>
          </div>
          <Button
            size="sm"
            className={primaryBtn}
            onClick={() => { setCreateErrors({}); setCreateOpen(true) }}
          >
            <Plus className="size-3.5 me-1" />
            Create Database
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="space-y-3">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : loadError ? (
          <InlineError title="Could not load the databases" message={loadError} onRetry={() => fetchDatabases()} />
        ) : databases.length === 0 ? (
          <div className="text-center py-10 text-muted-foreground">
            <DatabaseIcon className="size-10 mx-auto mb-3 opacity-30" />
            <p className="text-sm font-medium">No databases</p>
            <p className="text-xs mt-1">
              Click &ldquo;Create Database&rdquo; to provision one.
            </p>
          </div>
        ) : (
          <div className="max-h-96 overflow-y-auto [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-muted-foreground/20">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Host</TableHead>
                  <TableHead>User</TableHead>
                  <TableHead>Password</TableHead>
                  <TableHead className="text-end">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {databases.map((db) => (
                  <TableRow
                    key={db.id}
                    className="hover:bg-indigo-50/40 dark:hover:bg-indigo-950/10 transition-colors"
                  >
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-sm font-medium">{db.name}</span>
                        {db.isPrimary && (
                          <Badge variant="outline" className="bg-indigo-50 text-indigo-700 dark:bg-indigo-900/20 dark:text-indigo-400 border-indigo-200 dark:border-indigo-900/50 text-[10px] h-5">
                            Primary
                          </Badge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>{dbTypeBadge(db.type)}</TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">
                      {db.host}:{db.port}
                    </TableCell>
                    <TableCell className="font-mono text-xs">{db.username}</TableCell>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs text-muted-foreground">
                          {revealed[db.id] ?? db.passwordMasked}
                        </span>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon" aria-label="Show password"
                              className="size-7"
                              disabled={!!revealing[db.id]}
                              onClick={() => handleReveal(db)}
                            >
                              {revealing[db.id] ? (
                                <Loader2 className="size-3.5 animate-spin" />
                              ) : revealed[db.id] ? (
                                <EyeOff className="size-3.5" />
                              ) : (
                                <Eye className="size-3.5" />
                              )}
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>
                            {revealed[db.id] ? 'Hide password' : 'Reveal password'}
                          </TooltipContent>
                        </Tooltip>
                        {revealed[db.id] && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon" aria-label="Copy password"
                                className="size-7"
                                onClick={() => copyToClipboard(revealed[db.id], 'Password copied')}
                              >
                                <Copy className="size-3.5" />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>Copy password</TooltipContent>
                          </Tooltip>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="text-end">
                      <div className="flex items-center justify-end gap-1">
                        {/* Database Studio speaks MySQL/MariaDB and PostgreSQL;
                            only SQLite is unsupported. */}
                        {['mysql', 'mariadb', 'postgres', 'postgresql'].includes(
                          (db.type || '').toLowerCase()
                        ) && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className={`h-7 text-xs ${primaryText}`}
                            onClick={() =>
                              window.open(`/db-studio/${projectId}/${db.id}`, '_blank')
                            }
                          >
                            <DatabaseIcon className="size-3 me-1" />
                            Studio
                          </Button>
                        )}
                        {['mysql', 'mariadb'].includes((db.type || '').toLowerCase()) && (
                          <>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 text-xs text-[#706FD3] hover:text-[#8888FF] hover:bg-[#706FD3]/10"
                              disabled={!!openingPma[db.id]}
                              onClick={() => handleOpenPma(db)}
                              title="Open phpMyAdmin (signed in automatically)"
                            >
                              {openingPma[db.id] ? (
                                <Loader2 className="size-3 me-1 animate-spin" />
                              ) : (
                                <ExternalLink className="size-3 me-1" />
                              )}
                              phpMyAdmin
                            </Button>
                          </>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 text-xs"
                          disabled={!!testing[db.id]}
                          onClick={() => handleTest(db)}
                        >
                          {testing[db.id] ? (
                            <Loader2 className="size-3 me-1 animate-spin" />
                          ) : (
                            <PlugZap className="size-3 me-1" />
                          )}
                          Test
                        </Button>
                        {['postgres', 'postgresql'].includes((db.type || '').toLowerCase()) && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 text-xs text-[#706FD3] hover:text-[#8888FF] hover:bg-[#706FD3]/10"
                            disabled={!!openingPgAdmin[db.id]}
                            onClick={() => handleOpenPgAdmin(db)}
                            title="Open pgAdmin (signed in automatically)"
                          >
                            {openingPgAdmin[db.id] ? (
                              <Loader2 className="size-3 me-1 animate-spin" />
                            ) : (
                              <ExternalLink className="size-3 me-1" />
                            )}
                            pgAdmin
                          </Button>
                        )}
                        {(db.type || '').toLowerCase() !== 'sqlite' && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 text-xs"
                            onClick={() => setResetPwFor(db)}
                            title="Generate a new password for this database user"
                          >
                            <KeyRound className="size-3 me-1" />
                            Reset password
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 text-xs text-red-600 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950/20"
                          onClick={() => setDeleteId(db.id)}
                        >
                          <Trash2 className="size-3 me-1" />
                          Delete
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>

      {/* Create Database Dialog */}
      <Dialog open={createOpen} onOpenChange={(v) => !v && setCreateOpen(false)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <DatabaseIcon className={`size-5 ${primaryText}`} />
              Create Database
            </DialogTitle>
            <DialogDescription>
              Provision a new database for this project. A random secure
              password will be generated and shown once.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-4">
            <div className="grid gap-2">
              <Label>Type</Label>
              <Select value={createType} onValueChange={(v) => setCreateType(v as 'mysql' | 'mariadb' | 'postgres' | 'sqlite')}>
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Select type" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="mysql">MySQL</SelectItem>
                  <SelectItem value="mariadb">MariaDB</SelectItem>
                  <SelectItem value="postgres">PostgreSQL</SelectItem>
                  <SelectItem value="sqlite">SQLite (local file)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="db-name">Database name (optional)</Label>
              <Input
                id="db-name"
                placeholder="auto-generated if blank"
                value={createName}
                onChange={(e) => {
                  setCreateName(e.target.value)
                  setCreateErrors({})
                }}
                className="font-mono text-sm"
                maxLength={48}
                autoCapitalize="off"
                spellCheck={false}
                aria-invalid={!!createErrors.name}
                aria-describedby={createErrors.name ? 'db-name-error db-name-hint' : 'db-name-hint'}
              />
              {createErrors.name && (
                <p id="db-name-error" role="alert" className="text-xs text-destructive">
                  {createErrors.name}
                </p>
              )}
              <p id="db-name-hint" className="text-xs text-muted-foreground">
                Starts with a lowercase letter; then lowercase letters, numbers and underscores (up to 48).
              </p>
            </div>
            {createErrors.form && (
              <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-2 text-sm text-destructive">
                {createErrors.form}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)} disabled={creating}>
              Cancel
            </Button>
            <Button className={primaryBtn} onClick={handleCreate} disabled={creating}>
              {creating ? (
                <>
                  <Loader2 className="size-4 me-2 animate-spin" />
                  Provisioning...
                </>
              ) : (
                <>
                  <Plus className="size-4 me-2" />
                  Create
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Show password once after creation */}
      <Dialog open={!!createdDb} onOpenChange={(v) => !v && setCreatedDb(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CheckCircle2 className="size-5 text-indigo-600" />
              Database Created
            </DialogTitle>
            <DialogDescription>
              Save these credentials now — the password is masked afterwards.
            </DialogDescription>
          </DialogHeader>
          {createdDb && (
            <div className="grid gap-3 py-2 text-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">Name</span>
                <span className="font-mono">{createdDb.name}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">Host</span>
                <span className="font-mono">{createdDb.host}:{createdDb.port}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">User</span>
                <span className="font-mono">{createdDb.username}</span>
              </div>
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">Password</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() => copyToClipboard(createdDb.password, 'Password copied')}
                  >
                    <Copy className="size-3 me-1" />
                    Copy
                  </Button>
                </div>
                <code className="block w-full rounded-md bg-muted px-3 py-2 font-mono text-xs break-all">
                  {createdDb.password}
                </code>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button className={primaryBtn} onClick={() => setCreatedDb(null)}>
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Confirm password reset */}
      <Dialog open={!!resetPwFor} onOpenChange={(v) => !v && setResetPwFor(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <KeyRound className="size-5 text-amber-500" />
              Reset database password
            </DialogTitle>
            <DialogDescription>
              A new secure password will be generated for{' '}
              <span className="font-mono">{resetPwFor?.username}</span> on{' '}
              <span className="font-mono">{resetPwFor?.name}</span>.
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-md border border-amber-300/60 bg-amber-50 dark:border-amber-900/50 dark:bg-amber-950/20 p-3 text-sm">
            <p className="font-medium text-amber-800 dark:text-amber-300">
              Any app using the old password will stop connecting
            </p>
            <p className="mt-1 text-amber-700 dark:text-amber-400/90">
              If a site (WordPress, Laravel, …) connects to this database, update its
              config with the new password right after resetting.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setResetPwFor(null)}>
              Cancel
            </Button>
            <Button
              className={primaryBtn}
              disabled={resettingPw}
              onClick={() => resetPwFor && handleResetPassword(resetPwFor)}
            >
              {resettingPw ? (
                <>
                  <Loader2 className="size-4 me-2 animate-spin" />
                  Resetting…
                </>
              ) : (
                <>
                  <KeyRound className="size-4 me-2" />
                  Reset password
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Show the newly generated password once */}
      <Dialog open={!!newPw} onOpenChange={(v) => !v && setNewPw(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CheckCircle2 className="size-5 text-indigo-600" />
              New password generated
            </DialogTitle>
            <DialogDescription>
              Copy it now and update any app that connects to{' '}
              <span className="font-mono">{newPw?.name}</span>.
            </DialogDescription>
          </DialogHeader>
          {newPw && (
            <div className="grid gap-3 py-2 text-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">User</span>
                <span className="font-mono">{newPw.username}</span>
              </div>
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">New password</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() => copyToClipboard(newPw.password, 'Password copied')}
                  >
                    <Copy className="size-3 me-1" />
                    Copy
                  </Button>
                </div>
                <code className="block w-full rounded-md bg-muted px-3 py-2 font-mono text-xs break-all">
                  {newPw.password}
                </code>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button className={primaryBtn} onClick={() => setNewPw(null)}>
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete confirmation */}
      <AlertDialog open={!!deleteId} onOpenChange={(v) => !v && setDeleteId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <AlertTriangle className="size-5 text-red-500" />
              Delete Database
            </AlertDialogTitle>
            <AlertDialogDescription>
              This permanently drops the database and all of its data.
              This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDelete}
              disabled={deleting}
              className="bg-red-600 hover:bg-red-700 text-white"
            >
              {deleting ? (
                <>
                  <Loader2 className="size-4 me-2 animate-spin" />
                  Deleting...
                </>
              ) : (
                <>
                  <Trash2 className="size-4 me-2" />
                  Delete
                </>
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  )
}

// ═══════════════════════════════════════════════════════════════════════
// 2. BackupsTab
// ═══════════════════════════════════════════════════════════════════════


// ═══════════════════════════════════════════════════════════════════════
// DriveBackupRow — offered inside Create Backup, where it is relevant
// ═══════════════════════════════════════════════════════════════════════

interface DriveStatus {
  configured: boolean
  reason?: string
  connected: boolean
  destination: {
    id: string
    accountEmail: string | null
    folderName: string
    enabled: boolean
    lastStatus: string | null
    lastError: string | null
    lastSyncAt: string | null
    bytesStored: number
  } | null
}

function DriveBackupRow() {
  const [ask, confirmDialog] = useConfirmDialog()
  const [status, setStatus] = useState<DriveStatus | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/backups/google', { headers: getAuthHeaders() })
      if (res.ok) setStatus(await res.json())
    } catch {
      // Render nothing rather than claim a state we did not read.
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const connect = async () => {
    setBusy(true)
    try {
      const res = await fetch('/api/backups/google', { method: 'POST', headers: getAuthHeaders() })
      const data = await res.json()
      if (!res.ok) {
        toast.error(data.error || 'Could not start the Google connection')
        return
      }
      window.location.href = data.url
    } catch {
      toast.error('Network error starting the Google connection')
    } finally {
      setBusy(false)
    }
  }

  const disconnect = async () => {
    if (!(await ask({ title: 'Disconnect Google Drive?', body: 'Backups already uploaded stay in your Drive. New backups are no longer copied there.', cta: 'Disconnect', destructive: true }))) return
    setBusy(true)
    try {
      const res = await fetch('/api/backups/google', { method: 'DELETE', headers: getAuthHeaders() })
      if (!res.ok) {
        toast.error('Could not disconnect')
        return
      }
      toast.success('Google Drive disconnected.')
      load()
    } catch {
      toast.error('Network error disconnecting')
    } finally {
      setBusy(false)
    }
  }

  // Nothing to offer if the platform has no Google credentials — showing a
  // Connect button that cannot work is worse than showing nothing.
  if (!status || !status.configured) return null

  const d = status.destination
  const broken = Boolean(d && d.lastStatus === 'failed')

  if (broken) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-3">
        <div className="flex items-start gap-2 text-sm">
          <AlertTriangle className="size-4 text-destructive mt-0.5 shrink-0" />
          <div className="min-w-0">
            <p className="font-medium">Backups are not reaching your Google Drive</p>
            <p className="text-muted-foreground mt-0.5 break-words">{d?.lastError}</p>
            <Button size="sm" className="mt-2 h-7 text-xs" onClick={connect} disabled={busy}>
              {busy ? <Loader2 className="size-3 me-1 animate-spin" /> : null}
              Reconnect
            </Button>
          </div>
        </div>
      </div>
    )
  }

  if (d) {
    return (
      <div className="rounded-lg border p-3 flex items-center justify-between gap-3">
        <div className="flex items-start gap-2 text-sm min-w-0">
          <CheckCircle2 className="size-4 text-indigo-600 mt-0.5 shrink-0" />
          <div className="min-w-0">
            <p>A copy also goes to your Google Drive</p>
            <p className="text-xs text-muted-foreground truncate">
              {d.accountEmail || 'Connected'} · {d.folderName}
            </p>
          </div>
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 text-xs shrink-0"
          onClick={disconnect}
          disabled={busy}
        >
          Disconnect
        </Button>
        {confirmDialog}
      </div>
    )
  }

  return (
    <div className="rounded-lg border p-3 flex items-center justify-between gap-3">
      <div className="flex items-start gap-2 text-sm min-w-0">
        <HardDrive className="size-4 text-muted-foreground mt-0.5 shrink-0" />
        <div className="min-w-0">
          <p>Also keep a copy in your Google Drive</p>
          <p className="text-xs text-muted-foreground">
            Backups live on this server. A second copy protects you if it is lost.
          </p>
        </div>
      </div>
      <Button size="sm" className="h-7 text-xs shrink-0" onClick={connect} disabled={busy}>
        {busy ? <Loader2 className="size-3 me-1 animate-spin" /> : null}
        Connect
      </Button>
    </div>
  )
}

export function BackupsTab({ projectId }: { projectId: string }) {
  const [backups, setBackups] = useState<WebsiteBackup[]>([])
  const [loading, setLoading] = useState(true)
  const [createOpen, setCreateOpen] = useState(false)
  const [createType, setCreateType] = useState<'manual' | 'scheduled'>('manual')
  const [createNote, setCreateNote] = useState('')
  const [creating, setCreating] = useState(false)
  const [downloadingId, setDownloadingId] = useState<string | null>(null)
  const [restoreId, setRestoreId] = useState<string | null>(null)
  const [restoring, setRestoring] = useState(false)
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)

  const [loadError, setLoadError] = useState<string | null>(null)
  /** Backups started from this screen, to announce their result. */
  const watching = useRef<Set<string>>(new Set())

  const fetchBackups = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true)
      setLoadError(null)
    }
    try {
      const res = await fetch(`/api/hosting/${projectId}/backups`, {
        headers: getAuthHeaders(),
      })
      const data = await res.json()
      if (res.ok) {
        const list: WebsiteBackup[] = data.backups || []
        setBackups(list)
        for (const id of [...watching.current]) {
          const row = list.find((b) => b.id === id)
          if (!row || row.status === 'running' || row.status === 'pending') continue
          watching.current.delete(id)
          if (row.status === 'completed') toast.success('Backup completed')
          else if (row.status === 'partial') toast.warning(row.note || 'Backup completed without some databases')
          else toast.error(row.note || 'The backup failed')
        }
      } else if (!silent) {
        setLoadError(data.error || `The server answered ${res.status}.`)
      }
    } catch {
      if (!silent) setLoadError('Network error. Check your connection and try again.')
    } finally {
      if (!silent) setLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    fetchBackups()
  }, [fetchBackups])

  // A backup (or its off-site upload) is in progress: poll quietly until it ends.
  const busy = backups.some(
    (b) => b.status === 'running' || b.status === 'pending' || b.offsiteStatus === 'pending' || b.offsiteStatus === 'uploading'
  )
  useEffect(() => {
    if (!busy) return
    const t = setInterval(() => void fetchBackups(true), 4000)
    return () => clearInterval(t)
  }, [busy, fetchBackups])

  const handleCreate = async () => {
    setCreating(true)
    try {
      const res = await fetch(`/api/hosting/${projectId}/backups`, {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ type: createType, note: createNote.trim() || undefined }),
      })
      const data = await res.json()
      if (res.ok && data.backup) {
        toast.success('Backup started. It runs in the background; you can leave this page.')
        if (data.backup.id) watching.current.add(data.backup.id)
        setCreateOpen(false)
        setCreateNote('')
        setCreateType('manual')
        fetchBackups(true)
      } else {
        toast.error(data.error || 'Failed to create backup')
      }
    } catch {
      toast.error('Network error creating backup')
    } finally {
      setCreating(false)
    }
  }

  const handleDownload = async (backup: WebsiteBackup) => {
    setDownloadingId(backup.id)
    try {
      const res = await fetch(
        `/api/hosting/${projectId}/backups/${backup.id}`,
        { headers: getAuthHeaders() }
      )
      if (!res.ok) {
        const data = await res.json().catch(() => null)
        throw new Error(data?.error || 'Download failed')
      }
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = backup.filename || `backup-${backup.id}.tar.gz`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
      toast.success('Download started')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Download failed')
    } finally {
      setDownloadingId(null)
    }
  }

  const handleRestore = async () => {
    if (!restoreId) return
    setRestoring(true)
    try {
      const res = await fetch(
        `/api/hosting/${projectId}/backups/${restoreId}`,
        {
          method: 'POST',
          headers: getAuthHeaders(),
          body: JSON.stringify({ action: 'restore' }),
        }
      )
      const data = await res.json()
      if (res.ok) {
        toast.success(data.message || 'Restore completed')
        setRestoreId(null)
        fetchBackups()
      } else {
        toast.error(data.message || data.error || 'Restore failed')
      }
    } catch {
      toast.error('Network error during restore')
    } finally {
      setRestoring(false)
    }
  }

  const handleDelete = async () => {
    if (!deleteId) return
    setDeleting(true)
    try {
      const res = await fetch(
        `/api/hosting/${projectId}/backups/${deleteId}`,
        { method: 'DELETE', headers: getAuthHeaders() }
      )
      const data = await res.json()
      if (res.ok) {
        toast.success('Backup deleted')
        setDeleteId(null)
        fetchBackups()
      } else {
        toast.error(data.error || 'Failed to delete backup')
      }
    } catch {
      toast.error('Network error deleting backup')
    } finally {
      setDeleting(false)
    }
  }

  const statusBadge = (status: string) => {
    const lower = (status || '').toLowerCase()
    if (lower === 'completed') {
      return (
        <Badge variant="outline" className="bg-indigo-50 text-indigo-700 dark:bg-indigo-900/20 dark:text-indigo-400 border-indigo-200 dark:border-indigo-900/50">
          <CheckCircle2 className="size-3 me-1" />
          Completed
        </Badge>
      )
    }
    if (lower === 'failed') {
      return (
        <Badge variant="outline" className="bg-red-50 text-red-700 dark:bg-red-900/20 dark:text-red-400 border-red-200 dark:border-red-900/50">
          <XCircle className="size-3 me-1" />
          Failed
        </Badge>
      )
    }
    if (lower === 'running' || lower === 'pending') {
      return (
        <Badge variant="outline" className="bg-amber-50 text-amber-700 dark:bg-amber-900/20 dark:text-amber-400 border-amber-200 dark:border-amber-900/50">
          <Loader2 className="size-3 me-1 animate-spin" />
          {lower === 'pending' ? 'Pending' : 'Running'}
        </Badge>
      )
    }
    return <Badge variant="outline">{status}</Badge>
  }

  const typeBadge = (type: string) => {
    const lower = (type || '').toLowerCase()
    if (lower === 'scheduled') {
      return (
        <Badge variant="outline" className="bg-violet-50 text-violet-700 dark:bg-violet-900/20 dark:text-violet-400 border-violet-200 dark:border-violet-900/50 text-xs">
          Scheduled
        </Badge>
      )
    }
    if (lower === 'pre-deploy') {
      return (
        <Badge variant="outline" className="bg-sky-50 text-sky-700 dark:bg-sky-900/20 dark:text-sky-400 border-sky-200 dark:border-sky-900/50 text-xs">
          Before an update
        </Badge>
      )
    }
    return (
      <Badge variant="outline" className="bg-gray-50 text-gray-700 dark:bg-gray-800/30 dark:text-gray-400 border-gray-200 dark:border-gray-700 text-xs">
        Manual
      </Badge>
    )
  }

  return (
    <div className="space-y-4">
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <CardTitle className="text-lg flex items-center gap-2">
              <Archive className={`size-5 ${primaryText}`} />
              Backups
            </CardTitle>
            <CardDescription className="mt-1">
              Database + files snapshots. One-click restore in case of emergency.
            </CardDescription>
          </div>
          <Button size="sm" className={primaryBtn} onClick={() => setCreateOpen(true)} disabled={backups.some((b) => b.status === 'running')}>
            {backups.some((b) => b.status === 'running') ? (
              <Loader2 className="size-3.5 me-1 animate-spin" />
            ) : (
              <Plus className="size-3.5 me-1" />
            )}
            {backups.some((b) => b.status === 'running') ? 'Backup running…' : 'Create Backup'}
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="space-y-3">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : loadError ? (
          <InlineError title="Could not load the backups" message={loadError} onRetry={() => fetchBackups()} />
        ) : backups.length === 0 ? (
          <div className="text-center py-10 text-muted-foreground">
            <Archive className="size-10 mx-auto mb-3 opacity-30" />
            <p className="text-sm font-medium">No backups yet</p>
            <p className="text-xs mt-1">
              Create your first backup to enable one-click restore.
            </p>
          </div>
        ) : (
          /* Rows instead of a 7-column table: on a phone the actions used
             to sit off-screen. Each row wraps, actions stay visible. */
          <ul className="max-h-[32rem] divide-y overflow-y-auto rounded-lg border" aria-label="Backups">
            {backups.map((b) => (
              <li key={b.id} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:gap-4" data-testid="backup-row">
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="font-mono text-xs break-all">{b.filename}</p>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    {typeBadge(b.type)}
                    {statusBadge(b.status)}
                    <span>{formatBytes(b.sizeBytes)}</span>
                    <span aria-hidden>·</span>
                    <span title={formatDate(b.createdAt)}>{timeAgo(b.createdAt)}</span>
                    {b.status === 'running' && (
                      <span className="tabular-nums">· {Math.max(0, Math.round((Date.now() - new Date(b.createdAt).getTime()) / 1000))}s</span>
                    )}
                    <OffsiteBadge b={b} />
                    {b.note && (
                      <>
                        <span aria-hidden>·</span>
                        <span className="max-w-[16rem] truncate" title={b.note}>{b.note}</span>
                      </>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1">
                  {/* A failed or empty backup has no archive: nothing to download or restore. */}
                  {(b.status === 'completed' || b.status === 'partial') && Number(b.sizeBytes) > 0 && (
                  <>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8 text-xs"
                    disabled={downloadingId === b.id}
                    onClick={() => handleDownload(b)}
                    aria-label={`Download ${b.filename}`}
                  >
                    {downloadingId === b.id ? (
                      <Loader2 className="size-3.5 me-1 animate-spin" aria-hidden />
                    ) : (
                      <Download className="size-3.5 me-1" aria-hidden />
                    )}
                    Download
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8 text-xs"
                    onClick={() => setRestoreId(b.id)}
                    aria-label={`Restore ${b.filename}`}
                  >
                    <RotateCwRestore className="size-3.5 me-1" />
                    Restore
                  </Button>
                  </>
                  )}
                  {b.status !== 'running' && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8 text-xs text-red-600 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950/20"
                    onClick={() => setDeleteId(b.id)}
                    aria-label={`Delete ${b.filename}`}
                  >
                    <Trash2 className="size-3.5 me-1" aria-hidden />
                    Delete
                  </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </CardContent>

      {/* Create backup dialog */}
      <Dialog open={createOpen} onOpenChange={(v) => !v && setCreateOpen(false)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Archive className={`size-5 ${primaryText}`} />
              Create Backup
            </DialogTitle>
            <DialogDescription>
              Snapshot the project files and database now.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-4">
            <DriveBackupRow />
            <div className="grid gap-2">
              <Label>Type</Label>
              <Select value={createType} onValueChange={(v) => setCreateType(v as 'manual' | 'scheduled')}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="manual">Manual</SelectItem>
                  <SelectItem value="scheduled">Scheduled</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="bk-note">Note (optional)</Label>
              <Input
                id="bk-note"
                placeholder="e.g. before WordPress upgrade"
                value={createNote}
                onChange={(e) => setCreateNote(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)} disabled={creating}>
              Cancel
            </Button>
            <Button className={primaryBtn} onClick={handleCreate} disabled={creating}>
              {creating ? (
                <>
                  <Loader2 className="size-4 me-2 animate-spin" />
                  Creating...
                </>
              ) : (
                <>
                  <Plus className="size-4 me-2" />
                  Create
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Restore confirmation */}
      <AlertDialog open={!!restoreId} onOpenChange={(v) => !v && setRestoreId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <AlertTriangle className="size-5 text-amber-500" />
              Restore Backup
            </AlertDialogTitle>
            <AlertDialogDescription>
              This will replace current files and database with the contents
              of this backup. This action cannot be undone. Continue?
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={restoring}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleRestore}
              disabled={restoring}
              className="bg-amber-600 hover:bg-amber-700 text-white"
            >
              {restoring ? (
                <>
                  <Loader2 className="size-4 me-2 animate-spin" />
                  Restoring...
                </>
              ) : (
                <>
                  <RotateCwRestore className="size-4 me-2" />
                  Restore Now
                </>
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete confirmation */}
      <AlertDialog open={!!deleteId} onOpenChange={(v) => !v && setDeleteId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <AlertTriangle className="size-5 text-red-500" />
              Delete Backup
            </AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes the backup, including its off-site copy. Continue?
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDelete}
              disabled={deleting}
              className="bg-red-600 hover:bg-red-700 text-white"
            >
              {deleting ? (
                <>
                  <Loader2 className="size-4 me-2 animate-spin" />
                  Deleting...
                </>
              ) : (
                <>
                  <Trash2 className="size-4 me-2" />
                  Delete
                </>
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
    </div>
  )
}

// Small inline restore icon (lucide doesn't have a "RotateCwRestore" export by default)
function RotateCwRestore({ className }: { className?: string }) {
  return <RefreshCw className={className} />
}

// ═══════════════════════════════════════════════════════════════════════
// 3. FilesTab — the file manager lives in ./site/file-manager.tsx
// ═══════════════════════════════════════════════════════════════════════

export { FileManager as FilesTab } from './site/file-manager'

// ═══════════════════════════════════════════════════════════════════════
// 4. TerminalTab
// ═══════════════════════════════════════════════════════════════════════

interface TerminalLine {
  id: number
  kind: 'input' | 'stdout' | 'stderr' | 'system'
  text: string
}

/**
 * What the terminal is for on a WordPress site, with example commands. In the
 * idle state the examples are a list; during a session they fill the input
 * (never run on their own).
 */
function WordPressTerminalHint({ onPick, compact = false }: { onPick?: (command: string) => void; compact?: boolean }) {
  if (compact) {
    return (
      <div className="mb-3 flex flex-wrap items-center gap-1.5" aria-label="Example commands" role="group">
        <span className="text-xs text-muted-foreground me-1">Try:</span>
        {WORDPRESS_TERMINAL_EXAMPLES.map((ex) => (
          <button
            key={ex.command}
            type="button"
            title={ex.description}
            onClick={() => onPick?.(ex.command)}
            className="rounded-md border bg-muted/50 px-2 py-1 font-mono text-[11px] hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {ex.command}
          </button>
        ))}
      </div>
    )
  }
  return (
    <div className="mx-auto mt-5 max-w-lg text-start" data-testid="wordpress-terminal-hint">
      <p className="text-xs text-muted-foreground">
        The terminal opens in your WordPress folder (<span className="font-mono">{WORDPRESS_ROOT}</span>). WP-CLI is
        ready: <span className="font-mono">wp</span> commands run as the web server user, so files they create keep
        the right owner. <span className="font-mono">wp-content</span> holds your themes, plugins and uploads. Plugins,
        themes, users and updates are also in the WordPress tab.
      </p>
      <p className="mt-3 text-xs font-medium">Example commands</p>
      <ul className="mt-1.5 divide-y rounded-lg border">
        {WORDPRESS_TERMINAL_EXAMPLES.map((ex) => (
          <li key={ex.command} className="flex flex-col gap-0.5 px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
            <code className="font-mono text-xs">{ex.command}</code>
            <span className="text-xs text-muted-foreground">{ex.description}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function TerminalTab({ projectId, wordpress = false }: { projectId: string; wordpress?: boolean }) {
  const [sessionId, setSessionId] = useState<string | null>(null)
  // A session starts only when the customer asks for one (opening the tab
  // used to start a shell straight away).
  const [creating, setCreating] = useState(false)
  const [started, setStarted] = useState(false)
  const sessionRef = useRef<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [lines, setLines] = useState<TerminalLine[]>([])
  const [input, setInput] = useState('')
  const [cwd, setCwd] = useState('/app')
  const [running, setRunning] = useState(false)
  const [history, setHistory] = useState<string[]>([])
  const [historyIndex, setHistoryIndex] = useState<number>(-1)
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const lineIdRef = useRef(0)
  const containerNameRef = useRef<string>('container')

  const pushLine = useCallback((kind: TerminalLine['kind'], text: string) => {
    lineIdRef.current += 1
    setLines((prev) => [...prev, { id: lineIdRef.current, kind, text }])
  }, [])

  const createSession = useCallback(async () => {
    setCreating(true)
    setError(null)
    try {
      const res = await fetch(`/api/hosting/${projectId}/terminal`, {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ action: 'create' }),
      })
      const data = await res.json()
      if (res.ok && data.sessionId) {
        setSessionId(data.sessionId)
        sessionRef.current = data.sessionId
        setStarted(true)
        if (data.cwd) setCwd(data.cwd)
        if (data.containerName) containerNameRef.current = data.containerName
        setLines([])
        pushLine('system', `Session ${data.sessionId.slice(0, 8)} started.`)
      } else {
        setError(data.error || data.message || 'Failed to start session')
      }
    } catch {
      setError('Network error starting session')
    } finally {
      setCreating(false)
    }
  }, [projectId, pushLine])

  useEffect(() => {
    return () => {
      // Best-effort cleanup on unmount (the ref holds the live session).
      const id = sessionRef.current
      if (id) {
        fetch(`/api/hosting/${projectId}/terminal?sessionId=${id}`, {
          method: 'DELETE',
          headers: getAuthHeaders(),
        }).catch(() => {})
      }
    }
  }, [projectId])

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }
  }, [lines])

  const runCommand = async (cmd: string) => {
    if (!sessionId || !cmd.trim()) return
    setRunning(true)
    pushLine('input', `${getPrompt()}${cmd}`)
    setHistory((h) => [...h, cmd])
    setHistoryIndex(-1)
    try {
      const res = await fetch(`/api/hosting/${projectId}/terminal`, {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ action: 'run', sessionId, command: cmd }),
      })
      const data: TerminalRunResult & { error?: string; message?: string } = await res.json()
      if (res.ok) {
        if (data.stdout) {
          data.stdout.split('\n').forEach((l) => pushLine('stdout', l))
        }
        if (data.stderr) {
          data.stderr.split('\n').forEach((l) => pushLine('stderr', l))
        }
        if (!data.stdout && !data.stderr) {
          pushLine('system', '(no output)')
        }
        if (data.exitCode !== 0 && data.exitCode != null) {
          pushLine('stderr', `exit ${data.exitCode}`)
        }
        if (data.cwd) setCwd(data.cwd)
      } else {
        pushLine('stderr', data.error || data.message || 'Command failed')
      }
    } catch {
      pushLine('stderr', 'Network error')
    } finally {
      setRunning(false)
      inputRef.current?.focus()
    }
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!input.trim() || running) return
    const cmd = input
    setInput('')
    runCommand(cmd)
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (history.length === 0) return
      const nextIndex = historyIndex === -1 ? history.length - 1 : Math.max(0, historyIndex - 1)
      setHistoryIndex(nextIndex)
      setInput(history[nextIndex])
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (history.length === 0 || historyIndex === -1) return
      const nextIndex = historyIndex + 1
      if (nextIndex >= history.length) {
        setHistoryIndex(-1)
        setInput('')
      } else {
        setHistoryIndex(nextIndex)
        setInput(history[nextIndex])
      }
    }
  }

  const handleClear = () => {
    setLines([])
  }

  const handleClose = async () => {
    if (!sessionId) return
    try {
      await fetch(`/api/hosting/${projectId}/terminal?sessionId=${sessionId}`, {
        method: 'DELETE',
        headers: getAuthHeaders(),
      })
    } catch {
      // ignore
    }
    setSessionId(null)
    sessionRef.current = null
    setLines([])
    pushLine('system', 'Session closed.')
  }

  const getPrompt = () => `site:${cwd}$ `

  if (creating) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-lg flex items-center gap-2">
            <TerminalIcon className={`size-5 ${primaryText}`} />
            Terminal
          </CardTitle>
        </CardHeader>
        <CardContent className="flex items-center gap-2 text-sm text-muted-foreground py-8">
          <Loader2 className="size-4 animate-spin" />
          Starting session...
        </CardContent>
      </Card>
    )
  }

  if (error) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-lg flex items-center gap-2">
            <TerminalIcon className={`size-5 ${primaryText}`} />
            Terminal
          </CardTitle>
        </CardHeader>
        <CardContent className="py-8 text-center">
          <CircleAlert className="size-10 mx-auto mb-3 text-amber-500 opacity-70" />
          <p className="text-sm font-medium">{error}</p>
          <p className="text-xs text-muted-foreground mt-1">
            Start the website to use the terminal.
          </p>
          <Button className={`${primaryBtn} mt-4`} size="sm" onClick={createSession}>
            <RefreshCw className="size-3.5 me-1" />
            Retry
          </Button>
        </CardContent>
      </Card>
    )
  }

  if (!sessionId) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-lg flex items-center gap-2">
            <TerminalIcon className={`size-5 ${primaryText}`} />
            Terminal
          </CardTitle>
        </CardHeader>
        <CardContent className="py-8 text-center">
          <TerminalIcon className="size-10 mx-auto mb-3 opacity-30" />
          <p className="text-sm font-medium">{started ? 'Session closed' : 'Command line'}</p>
          <p className="text-xs text-muted-foreground mt-1">
            {started
              ? 'Start a new session when you need it.'
              : wordpress
                ? 'Work with your WordPress files on the command line. A session starts only when you ask for one.'
                : "Run commands on your website's files. A session starts only when you ask for one."}
          </p>
          <Button className={`${primaryBtn} mt-4`} size="sm" onClick={createSession}>
            <Plus className="size-3.5 me-1" aria-hidden />
            {started ? 'New session' : 'Start session'}
          </Button>
          {wordpress && !started && <WordPressTerminalHint />}
        </CardContent>
      </Card>
    )
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <CardTitle className="text-lg flex items-center gap-2">
              <TerminalIcon className={`size-5 ${primaryText}`} />
              Terminal
            </CardTitle>
            <CardDescription className="mt-1">
              {wordpress
                ? 'A command line in your WordPress folder, with WP-CLI and PHP.'
                : "A command line for your website's files."}
            </CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" className="h-8 text-xs" onClick={handleClear}>
              <X className="size-3.5 me-1" />
              Clear
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-8 text-xs text-red-600 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950/20"
              onClick={handleClose}
            >
              <XCircle className="size-3.5 me-1" />
              Close Session
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <div className="rounded-md border border-amber-200 bg-amber-50 dark:border-amber-900/50 dark:bg-amber-950/20 p-3 text-xs text-amber-700 dark:text-amber-400 flex items-start gap-2 mb-3">
          <AlertTriangle className="size-4 shrink-0 mt-0.5" />
          <div>
            <p className="font-medium">Commands run for real.</p>
            <p className="opacity-90 mt-0.5">They can change or delete your website&apos;s files. Be careful.</p>
          </div>
        </div>

        {wordpress && (
          <WordPressTerminalHint
            compact
            onPick={(command) => {
              setInput(command)
              inputRef.current?.focus()
            }}
          />
        )}
        <div className="rounded-lg border border-zinc-800 bg-zinc-950 overflow-hidden">
          <div className="flex items-center gap-1.5 px-3 py-1.5 bg-zinc-900 border-b border-zinc-800">
            <span className="size-2 rounded-full bg-red-500/80" />
            <span className="size-2 rounded-full bg-amber-500/80" />
            <span className="size-2 rounded-full bg-indigo-500/80" />
            <span className="ms-2 text-[10px] text-zinc-500 font-mono truncate">
              website · session {sessionId.slice(0, 8)}
            </span>
          </div>
          <div
            ref={scrollRef}
            className="p-3 text-xs font-mono text-indigo-400 overflow-auto h-80 sm:h-96 [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-zinc-700"
          >
            {lines.length === 0 ? (
              <div className="text-zinc-500">
                Ready. Type a command and press Enter.
              </div>
            ) : (
              lines.map((l) => {
                if (l.kind === 'input') {
                  return (
                    <div key={l.id} className="text-zinc-200 leading-relaxed whitespace-pre-wrap break-all">
                      {l.text}
                    </div>
                  )
                }
                if (l.kind === 'stderr') {
                  return (
                    <div key={l.id} className="text-red-400 leading-relaxed whitespace-pre-wrap break-all">
                      {l.text || ' '}
                    </div>
                  )
                }
                if (l.kind === 'system') {
                  return (
                    <div key={l.id} className="text-zinc-500 italic leading-relaxed whitespace-pre-wrap break-all">
                      {l.text || ' '}
                    </div>
                  )
                }
                return (
                  <div key={l.id} className="text-zinc-300 leading-relaxed whitespace-pre-wrap break-all">
                    {l.text || ' '}
                  </div>
                )
              })
            )}
            <form onSubmit={handleSubmit} className="flex items-center gap-2 mt-1">
              <span className="text-indigo-400 shrink-0">{getPrompt()}</span>
              <input
                ref={inputRef}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={handleKeyDown}
                disabled={running}
                spellCheck={false}
                autoComplete="off"
                aria-label="Command"
                className="flex-1 bg-transparent border-0 outline-none text-zinc-100 font-mono text-xs"
                placeholder={running ? 'running...' : ''}
              />
              {running && <Loader2 className="size-3 text-zinc-500 animate-spin shrink-0" />}
            </form>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}

// ═══════════════════════════════════════════════════════════════════════
// 5. ResourcesTab
// ═══════════════════════════════════════════════════════════════════════

function usageColor(percent: number): string {
  if (percent > 85) return 'bg-red-500'
  if (percent > 60) return 'bg-amber-500'
  return 'bg-indigo-500'
}

function usageTextColor(percent: number): string {
  if (percent > 85) return 'text-red-600 dark:text-red-400'
  if (percent > 60) return 'text-amber-600 dark:text-amber-400'
  return 'text-indigo-600 dark:text-indigo-400'
}

function Sparkline({
  data,
  color = '#10b981',
  height = 40,
  max,
}: {
  data: number[]
  color?: string
  height?: number
  max?: number
}) {
  if (!data || data.length === 0) {
    return (
      <div
        className="text-xs text-muted-foreground flex items-center justify-center"
        style={{ height }}
      >
        No history yet
      </div>
    )
  }
  const w = 100
  const maxVal = max ?? Math.max(...data, 1)
  const step = data.length > 1 ? w / (data.length - 1) : 0
  const points = data
    .map((v, i) => {
      const x = i * step
      const y = height - (v / maxVal) * height
      return `${x.toFixed(2)},${y.toFixed(2)}`
    })
    .join(' ')
  return (
    <svg
      viewBox={`0 0 ${w} ${height}`}
      preserveAspectRatio="none"
      className="w-full"
      style={{ height }}
    >
      <polyline
        fill="none"
        stroke={color}
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
        points={points}
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  )
}

export function ResourcesTab({ projectId }: { projectId: string }) {
  const [data, setData] = useState<ResourceResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const fetchResources = useCallback(
    async (initial = false) => {
      if (initial) {
        setLoading(true)
        setError(null)
      }
      try {
        const res = await fetch(`/api/hosting/${projectId}/resources?hours=24`, {
          headers: getAuthHeaders(),
        })
        const json = await res.json()
        if (res.ok) {
          setData(json as ResourceResponse)
        } else {
          if (initial) setError(json.error || 'Failed to load resources')
        }
      } catch {
        if (initial) setError('Network error loading resources')
      } finally {
        if (initial) setLoading(false)
      }
    },
    [projectId]
  )

  useEffect(() => {
    fetchResources(true)
    pollRef.current = setInterval(() => fetchResources(false), 5000)
    return () => {
      if (pollRef.current) clearInterval(pollRef.current)
    }
  }, [fetchResources])

  if (loading) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-lg flex items-center gap-2">
            <Activity className={`size-5 ${primaryText}`} />
            Resources
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </CardContent>
      </Card>
    )
  }

  if (error) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-lg flex items-center gap-2">
            <Activity className={`size-5 ${primaryText}`} />
            Resources
          </CardTitle>
        </CardHeader>
        <CardContent className="py-10 text-center">
          <CircleAlert className="size-10 mx-auto mb-3 text-amber-500 opacity-70" />
          <p className="text-sm font-medium">{error}</p>
          <p className="text-xs text-muted-foreground mt-1">
            Start the website to see resource usage.
          </p>
          <Button className={`${primaryBtn} mt-4`} size="sm" onClick={() => fetchResources(true)}>
            <RefreshCw className="size-3.5 me-1" />
            Retry
          </Button>
        </CardContent>
      </Card>
    )
  }

  if (!data) return null

  const c = data.current
  const cpuPercent = Math.min(100, Math.max(0, c.cpuPercent || 0))
  const ramPercent = c.ramMB > 0 ? Math.min(100, (c.ramUsedMB / c.ramMB) * 100) : 0
  const storagePercent = c.storageGB > 0 ? Math.min(100, (c.storageUsedGB / c.storageGB) * 100) : 0

  const cpuHistory = data.history.map((h) => h.cpuPercent || 0)
  const ramHistory = data.history.map((h) => h.ramUsedMB || 0)
  const storageHistory = data.history.map((h) => h.storageUsedGB || 0)

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <CardTitle className="text-lg flex items-center gap-2">
              <Activity className={`size-5 ${primaryText}`} />
              Resources
            </CardTitle>
            <CardDescription className="mt-1">
              Live CPU, RAM, storage and network usage (refreshed every 5s).
            </CardDescription>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="h-8 text-xs"
            onClick={() => fetchResources(false)}
          >
            <RefreshCw className="size-3.5 me-1" />
            Refresh
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Top stat cards */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="rounded-lg border p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground flex items-center gap-1.5">
                <Cpu className="size-3.5" />
                CPU
              </span>
              <span className={`text-sm font-mono font-medium ${usageTextColor(cpuPercent)}`}>
                {cpuPercent.toFixed(1)}%
              </span>
            </div>
            <div className="h-2 rounded-full bg-muted overflow-hidden">
              <div
                className={`h-full transition-all ${usageColor(cpuPercent)}`}
                style={{ width: `${cpuPercent}%` }}
              />
            </div>
            <p className="text-xs text-muted-foreground">
              {c.cpuCores ? `${c.cpuCores} core${c.cpuCores !== 1 ? 's' : ''} allocated` : 'Unlimited'}
            </p>
          </div>

          <div className="rounded-lg border p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground flex items-center gap-1.5">
                <MemoryStick className="size-3.5" />
                Memory
              </span>
              <span className={`text-sm font-mono font-medium ${usageTextColor(ramPercent)}`}>
                {c.ramUsedMB} / {c.ramMB} MB
              </span>
            </div>
            <div className="h-2 rounded-full bg-muted overflow-hidden">
              <div
                className={`h-full transition-all ${usageColor(ramPercent)}`}
                style={{ width: `${ramPercent}%` }}
              />
            </div>
            <p className="text-xs text-muted-foreground">
              {ramPercent.toFixed(1)}% used
            </p>
          </div>

          <div className="rounded-lg border p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground flex items-center gap-1.5">
                <HardDrive className="size-3.5" />
                Storage
              </span>
              <span className={`text-sm font-mono font-medium ${usageTextColor(storagePercent)}`}>
                {c.storageUsedGB.toFixed(2)} / {c.storageGB} GB
              </span>
            </div>
            <div className="h-2 rounded-full bg-muted overflow-hidden">
              <div
                className={`h-full transition-all ${usageColor(storagePercent)}`}
                style={{ width: `${storagePercent}%` }}
              />
            </div>
            <p className="text-xs text-muted-foreground">
              {storagePercent.toFixed(1)}% used
            </p>
          </div>
        </div>

        {/* History charts */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="rounded-lg border p-3">
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs text-muted-foreground flex items-center gap-1.5">
                <TrendingUp className="size-3.5" />
                CPU · 24h
              </span>
              <span className="text-xs font-mono">
                {cpuHistory.length > 0 ? `${Math.max(...cpuHistory).toFixed(1)}% peak` : '—'}
              </span>
            </div>
            <Sparkline data={cpuHistory} color="#10b981" max={100} />
          </div>
          <div className="rounded-lg border p-3">
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs text-muted-foreground flex items-center gap-1.5">
                <TrendingUp className="size-3.5" />
                RAM · 24h
              </span>
              <span className="text-xs font-mono">
                {ramHistory.length > 0 ? `${Math.max(...ramHistory).toFixed(0)} MB peak` : '—'}
              </span>
            </div>
            <Sparkline data={ramHistory} color="#f59e0b" max={c.ramMB || undefined} />
          </div>
          <div className="rounded-lg border p-3">
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs text-muted-foreground flex items-center gap-1.5">
                <TrendingUp className="size-3.5" />
                Storage · 24h
              </span>
              <span className="text-xs font-mono">
                {storageHistory.length > 0 ? `${Math.max(...storageHistory).toFixed(2)} GB peak` : '—'}
              </span>
            </div>
            <Sparkline data={storageHistory} color="#8b5cf6" max={c.storageGB || undefined} />
          </div>
        </div>

        {/* Network + uptime + limits */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="rounded-lg border p-3 space-y-1">
            <span className="text-xs text-muted-foreground flex items-center gap-1.5">
              <Network className="size-3.5" />
              Network RX
            </span>
            <p className="text-sm font-mono font-medium">{formatBytes(c.networkRxBytes)}</p>
          </div>
          <div className="rounded-lg border p-3 space-y-1">
            <span className="text-xs text-muted-foreground flex items-center gap-1.5">
              <Network className="size-3.5" />
              Network TX
            </span>
            <p className="text-sm font-mono font-medium">{formatBytes(c.networkTxBytes)}</p>
          </div>
          <div className="rounded-lg border p-3 space-y-1">
            <span className="text-xs text-muted-foreground flex items-center gap-1.5">
              <Clock className="size-3.5" />
              Uptime
            </span>
            <p className="text-sm font-mono font-medium">{formatUptime(c.uptimeSeconds)}</p>
          </div>
          <div className="rounded-lg border p-3 space-y-1">
            <span className="text-xs text-muted-foreground flex items-center gap-1.5">
              <Server className="size-3.5" />
              Status
            </span>
            <Badge variant="outline" className={c.status === 'running' ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-900/20 dark:text-indigo-400 border-indigo-200 dark:border-indigo-900/50' : 'bg-muted'}>
              {c.status}
            </Badge>
          </div>
        </div>

        <Separator />

        {/* Plan limits */}
        <div className="rounded-lg border border-indigo-200 dark:border-indigo-900/50 bg-indigo-50/40 dark:bg-indigo-950/10 p-4">
          <div className="flex items-start gap-2">
            <Server className={`size-4 mt-0.5 shrink-0 ${primaryText}`} />
            <div>
              <p className="text-sm font-medium">Resource limits</p>
              <p className="text-xs text-muted-foreground mt-1">
                Allocated CPU: <span className="font-mono">{c.cpuCores || '∞'} cores</span> ·
                RAM: <span className="font-mono">{c.ramMB || '∞'} MB</span> ·
                Storage: <span className="font-mono">{c.storageGB || '∞'} GB</span>
              </p>
              <p className="text-xs text-muted-foreground mt-1.5">
                Limits come from your hosting plan. Upgrade to increase.
              </p>
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}

// ═══════════════════════════════════════════════════════════════════════
// 6. DomainsTab
// ═══════════════════════════════════════════════════════════════════════

export function DomainsTab({
  projectId,
  onProjectChanged,
}: {
  projectId: string
  onProjectChanged?: () => void
}) {
  const [domains, setDomains] = useState<WebsiteDomain[]>([])
  /** Where an A record should point + the TXT prefix, from the API. */
  const [connectTarget, setConnectTarget] = useState<{
    nameservers: string[]
    advanced: { cname?: string; ips: string[]; txtPrefix: string }
  } | null>(null)
  /** Advanced (keep-your-own-DNS) records are hidden unless asked for. */
  const [showAdvancedDns, setShowAdvancedDns] = useState(false)
  /** DNS records still required, returned by a failed verification attempt. */
  const [verifyHint, setVerifyHint] = useState<{
    message: string
    txt: { type: string; name: string; value: string } | null
    a: { type: string; name: string; value: string[] } | null
  } | null>(null)
  const [loading, setLoading] = useState(true)
  const [createOpen, setCreateOpen] = useState(false)
  const [createDomain, setCreateDomain] = useState('')
  const [createSsl, setCreateSsl] = useState(true)
  const [createPrimary, setCreatePrimary] = useState(false)
  const [creating, setCreating] = useState(false)
  /** Shown under the domain field instead of a toast. */
  const [createError, setCreateError] = useState<string | null>(null)
  const [deleteDomain, setDeleteDomain] = useState<WebsiteDomain | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [verifyDomain, setVerifyDomain] = useState<WebsiteDomain | null>(null)
  const [verifying, setVerifying] = useState(false)
  const [patching, setPatching] = useState<Record<string, boolean>>({})

  const [loadError, setLoadError] = useState<string | null>(null)

  const fetchDomains = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const res = await fetch(`/api/hosting/${projectId}/domains`, {
        headers: getAuthHeaders(),
      })
      const data = await res.json()
      if (res.ok) {
        setDomains(data.domains || [])
        setConnectTarget(data.connectTarget || null)
      } else {
        setLoadError(data.error || `The server answered ${res.status}.`)
      }
    } catch {
      setLoadError('Network error. Check your connection and try again.')
    } finally {
      setLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    fetchDomains()
  }, [fetchDomains])

  /**
   * Poll while a domain is still connecting.
   *
   * The background sweep advances these stages on its own every couple of
   * minutes, so the page must refresh itself — otherwise the customer stares
   * at "Waiting for DNS" long after it has actually gone live. Polling stops
   * once nothing is in flight, so a settled page makes no requests.
   */
  const connecting = domains.some(
    (d) => d.connection && d.connection.stage !== 'live' && d.connection.stage !== 'blocked'
  )
  useEffect(() => {
    if (!connecting) return
    const t = setInterval(fetchDomains, 20_000)
    return () => clearInterval(t)
  }, [connecting, fetchDomains])

  const patchDomain = async (
    d: WebsiteDomain,
    body: { isPrimary?: boolean; sslEnabled?: boolean; verified?: boolean },
    successMsg: string
  ) => {
    setPatching((p) => ({ ...p, [d.id]: true }))
    try {
      const res = await fetch(`/api/hosting/${projectId}/domains/${d.id}`, {
        method: 'PATCH',
        headers: getAuthHeaders(),
        body: JSON.stringify(body),
      })
      const data = await res.json()
      if (res.ok) {
        toast.success(successMsg)
        fetchDomains()
        onProjectChanged?.()
      } else {
        toast.error(data.error || 'Update failed')
      }
    } catch {
      toast.error('Network error updating domain')
    } finally {
      setPatching((p) => ({ ...p, [d.id]: false }))
    }
  }

  const openCreate = () => {
    setCreateError(null)
    setCreateOpen(true)
  }

  const handleCreate = async () => {
    // Accept a pasted address (https://www.example.com/shop) and keep the host.
    const name = normalizeDomainInput(createDomain)
    setCreateDomain(name)
    if (!name) {
      setCreateError('Enter the domain you want to use, like www.example.com.')
      return
    }
    if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(name)) {
      setCreateError('That does not look like a domain. Use a format like www.example.com.')
      return
    }
    setCreateError(null)
    setCreating(true)
    try {
      const res = await fetch(`/api/hosting/${projectId}/domains`, {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({
          domain: name,
          sslEnabled: createSsl,
          isPrimary: createPrimary,
        }),
      })
      const data = await res.json()
      if (res.ok && data.domain) {
        if (data.primaryDeferred) {
          toast.info('Domain added', {
            description: data.notice || `${name} was added as an additional domain. It becomes available as primary once verified.`,
          })
        } else {
          toast.success('Domain added')
        }
        setCreateOpen(false)
        setCreateDomain('')
        setCreateSsl(true)
        setCreatePrimary(false)
        fetchDomains()
        onProjectChanged?.()
      } else {
        setCreateError(data.error || 'The domain could not be added. Try again.')
      }
    } catch {
      setCreateError('Network error. Check your connection and try again.')
    } finally {
      setCreating(false)
    }
  }

  /**
   * Ask the server to prove domain ownership via DNS.
   *
   * This previously PATCHed `{ verified: true }` — the client simply asserting
   * it was verified, which the API accepted. Real verification now happens
   * server-side against DNS; a failure returns the records still to be added.
   */
  const handleVerify = async () => {
    if (!verifyDomain) return
    setVerifying(true)
    try {
      const res = await fetch(
        `/api/hosting/${projectId}/domains/${verifyDomain.id}/verify`,
        { method: 'POST', headers: getAuthHeaders() }
      )
      const data = await res.json()
      if (res.ok && data.verified) {
        toast.success(data.message || 'Domain verified — now live.')
        setVerifyDomain(null)
        setVerifyHint(null)
        fetchDomains()
        onProjectChanged?.()
      } else if (res.ok) {
        // Not an error: DNS just hasn't propagated yet. Keep the dialog open
        // and show exactly what still needs adding.
        toast.message(data.message || 'Not verified yet')
        setVerifyHint({
          message: data.message || '',
          txt: data.txtRecord || null,
          a: data.aRecord || null,
        })
      } else {
        toast.error(data.error || 'Verification failed')
      }
    } catch {
      toast.error('Network error verifying domain')
    } finally {
      setVerifying(false)
    }
  }

  const handleDelete = async () => {
    if (!deleteDomain) return
    setDeleting(true)
    try {
      const res = await fetch(
        `/api/hosting/${projectId}/domains/${deleteDomain.id}`,
        { method: 'DELETE', headers: getAuthHeaders() }
      )
      const data = await res.json()
      if (res.ok) {
        toast.success('Domain removed')
        setDeleteDomain(null)
        fetchDomains()
        onProjectChanged?.()
      } else {
        toast.error(data.error || 'Failed to remove domain')
      }
    } catch {
      toast.error('Network error removing domain')
    } finally {
      setDeleting(false)
    }
  }

  const sslBadge = (d: WebsiteDomain) => {
    if (!d.sslEnabled) {
      return (
        <Badge variant="outline" className="bg-gray-50 text-gray-600 dark:bg-gray-800/30 dark:text-gray-400 border-gray-200 dark:border-gray-700 text-xs">
          <Shield className="size-3 me-1" />
          SSL off
        </Badge>
      )
    }
    const status = (d.sslStatus || 'none').toLowerCase()
    if (status === 'issued') {
      return (
        <Badge variant="outline" className="bg-indigo-50 text-indigo-700 dark:bg-indigo-900/20 dark:text-indigo-400 border-indigo-200 dark:border-indigo-900/50 text-xs">
          <ShieldCheck className="size-3 me-1" />
          Issued
        </Badge>
      )
    }
    if (status === 'pending' || status === 'renewing') {
      return (
        <Badge variant="outline" className="bg-amber-50 text-amber-700 dark:bg-amber-900/20 dark:text-amber-400 border-amber-200 dark:border-amber-900/50 text-xs">
          <Loader2 className="size-3 me-1 animate-spin" />
          Configuring SSL…
        </Badge>
      )
    }
    if (status === 'failed') {
      return (
        <Badge variant="outline" className="bg-red-50 text-red-700 dark:bg-red-900/20 dark:text-red-400 border-red-200 dark:border-red-900/50 text-xs">
          <ShieldAlert className="size-3 me-1" />
          Failed
        </Badge>
      )
    }
    return (
      <Badge variant="outline" className="bg-gray-50 text-gray-600 dark:bg-gray-800/30 dark:text-gray-400 border-gray-200 dark:border-gray-700 text-xs">
        <Shield className="size-3 me-1" />
        None
      </Badge>
    )
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <CardTitle className="text-lg flex items-center gap-2">
              <Globe className={`size-5 ${primaryText}`} />
              Custom Domains
            </CardTitle>
            <CardDescription className="mt-1">
              Point your own domains at this website with automatic SSL.
            </CardDescription>
          </div>
          <Button size="sm" className={primaryBtn} onClick={openCreate}>
            <Plus className="size-3.5 me-1" />
            Add Domain
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="space-y-3">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : loadError ? (
          <InlineError title="Could not load the domains" message={loadError} onRetry={() => fetchDomains()} />
        ) : domains.length === 0 ? (
          <div className="text-center py-10 text-muted-foreground">
            <Globe className="size-10 mx-auto mb-3 opacity-30" />
            <p className="text-sm font-medium">No domain connected</p>
            <p className="text-xs mt-1">
              This website is not online yet. Connect a domain you own to put it online.
            </p>
            <Button className={`${primaryBtn} mt-4`} size="sm" onClick={openCreate}>
              <Plus className="size-3.5 me-1" />
              Add Your First Domain
            </Button>
          </div>
        ) : (
          /* A list of rows rather than a table: each row carries the
             connection steps, which made the old table ~1380px wide and
             unusable on a phone. Rows stack on narrow screens. */
          <ul className="divide-y rounded-lg border" aria-label="Domains for this website">
            {domains.map((d) => (
              <li key={d.id} className="space-y-3 p-3 sm:p-4" data-testid="website-domain-row">
                <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex min-w-0 items-center gap-2">
                      <Globe className="size-4 text-muted-foreground shrink-0" aria-hidden />
                      <span className="min-w-0 break-all font-mono text-sm">{d.domain}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {d.isPrimary ? (
                        <Badge variant="outline" className="bg-indigo-50 text-indigo-700 dark:bg-indigo-900/20 dark:text-indigo-400 border-indigo-200 dark:border-indigo-900/50 text-xs">
                          Primary
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="bg-gray-50 text-gray-600 dark:bg-gray-800/30 dark:text-gray-400 border-gray-200 dark:border-gray-700 text-xs">
                          Addon
                        </Badge>
                      )}
                      {sslBadge(d)}
                      {d.verified ? (
                        <span
                          className="inline-flex items-center gap-1 text-xs text-indigo-600 dark:text-indigo-400"
                          title={d.verificationMethod ? `Verified via ${d.verificationMethod}` : 'Verified'}
                        >
                          <CheckCircle2 className="size-3.5" aria-hidden />
                          Verified
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-xs text-amber-700 dark:text-amber-400">
                          <Clock className="size-3.5" aria-hidden />
                          Not connected yet
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1 md:justify-end">
                    {/* Only a connected domain can serve the site, so only a
                        verified one may become the primary address. */}
                    {!d.isPrimary && d.verified && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 text-xs"
                        disabled={!!patching[d.id]}
                        onClick={() => patchDomain(d, { isPrimary: true }, `${d.domain} is now the primary domain`)}
                      >
                        {patching[d.id] ? <Loader2 className="size-3 me-1 animate-spin" /> : <StarIcon />}
                        Set Primary
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-8 text-xs"
                      disabled={!!patching[d.id]}
                      onClick={() =>
                        patchDomain(d, { sslEnabled: !d.sslEnabled }, d.sslEnabled ? 'HTTPS turned off' : 'HTTPS turned on')
                      }
                    >
                      {patching[d.id] ? <Loader2 className="size-3 me-1 animate-spin" /> : <Shield className="size-3 me-1" />}
                      {d.sslEnabled ? 'Turn off SSL' : 'Turn on SSL'}
                    </Button>
                    {!d.verified && (
                      <Button variant="ghost" size="sm" className="h-8 text-xs" onClick={() => setVerifyDomain(d)}>
                        <CheckCircle2 className="size-3 me-1" />
                        Check now
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-8 text-xs text-red-600 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950/20"
                      onClick={() => setDeleteDomain(d)}
                      aria-label={`Remove ${d.domain}`}
                    >
                      <Trash2 className="size-3 me-1" aria-hidden />
                      Remove
                    </Button>
                  </div>
                </div>
                {/* Live connection pipeline plus the exact change still to
                    make, so "shown below" always has something below it. */}
                {d.connection && d.connection.stage !== 'live' && <ConnectionPipeline d={d} />}
                {!d.verified && d.id !== 'primary' && d.connection?.stage !== 'blocked' && (
                  <div className="rounded-md border border-dashed p-3">
                    <DomainConnectInstructions
                      domain={d.domain}
                      method={d.connectionMethod}
                      nameservers={connectTarget?.nameservers}
                      ips={connectTarget?.advanced?.ips}
                      txtPrefix={connectTarget?.advanced?.txtPrefix}
                      verificationToken={d.verificationToken}
                    />
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </CardContent>

      {/* Add domain dialog */}
      <Dialog open={createOpen} onOpenChange={(v) => !v && setCreateOpen(false)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Globe className={`size-5 ${primaryText}`} />
              Add Custom Domain
            </DialogTitle>
            <DialogDescription>
              Point a domain you own at this website. SSL is provisioned
              automatically via Let&apos;s Encrypt.
            </DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-4 py-4"
            noValidate
            onSubmit={(e) => {
              e.preventDefault()
              void handleCreate()
            }}
          >
            <div className="grid gap-2">
              <Label htmlFor="domain-input">Domain</Label>
              <Input
                id="domain-input"
                placeholder="www.example.com"
                value={createDomain}
                onChange={(e) => {
                  setCreateDomain(e.target.value)
                  setCreateError(null)
                }}
                onBlur={() => setCreateDomain((v) => normalizeDomainInput(v))}
                className="font-mono text-sm"
                autoFocus
                autoCapitalize="off"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={!!createError}
                aria-describedby={createError ? 'domain-input-error domain-input-hint' : 'domain-input-hint'}
              />
              {createError && (
                <p id="domain-input-error" role="alert" className="text-xs text-destructive">
                  {createError}
                </p>
              )}
              <p id="domain-input-hint" className="text-xs text-muted-foreground">
                After you add it, we show exactly what to change at your registrar or DNS host.
              </p>
            </div>
            <div className="flex items-center justify-between gap-3 rounded-lg border p-3">
              <div>
                <Label htmlFor="domain-create-ssl" className="text-sm">Enable SSL</Label>
                <p className="text-xs text-muted-foreground">Free Let&apos;s Encrypt cert.</p>
              </div>
              <Switch id="domain-create-ssl" checked={createSsl} onCheckedChange={setCreateSsl} />
            </div>
            <div className="flex items-center justify-between gap-3 rounded-lg border p-3">
              <div>
                <Label htmlFor="domain-create-primary" className="text-sm">Set as primary</Label>
                <p className="text-xs text-muted-foreground">
                  Becomes the main address once it is connected.
                </p>
              </div>
              <Switch id="domain-create-primary" checked={createPrimary} onCheckedChange={setCreatePrimary} />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)} disabled={creating}>
                Cancel
              </Button>
              <Button type="submit" className={primaryBtn} disabled={creating}>
                {creating ? (
                  <>
                    <Loader2 className="size-4 me-2 animate-spin" />
                    Adding...
                  </>
                ) : (
                  <>
                    <Plus className="size-4 me-2" />
                    Add
                  </>
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Connect dialog: the method stored on the domain decides the steps */}
      <Dialog open={!!verifyDomain} onOpenChange={(v) => !v && setVerifyDomain(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Globe className={`size-5 ${primaryText}`} />
              Connect Domain
            </DialogTitle>
            <DialogDescription>
              <span className="font-mono">{verifyDomain?.domain}</span>
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-2 text-sm">
            {verifyDomain && <ConnectionPipeline d={verifyDomain} />}

            {verifyDomain && (
              <DomainConnectInstructions
                domain={verifyDomain.domain}
                method={verifyDomain.connectionMethod}
                nameservers={connectTarget?.nameservers}
                ips={connectTarget?.advanced?.ips}
                txtPrefix={connectTarget?.advanced?.txtPrefix}
                verificationToken={verifyDomain.verificationToken}
              />
            )}

            {/* Delegation makes us authoritative for the WHOLE domain, not
                just the website. Saying so up front is cheaper than a
                customer discovering it when their mail stops working. */}
            {verifyDomain && verifyDomain.connectionMethod !== 'manual' && !splitHostname(verifyDomain.domain).isSubdomain && (
              <div className="rounded-md border border-amber-500/40 bg-amber-500/5 p-2.5">
                <p className="flex items-start gap-1.5 text-[11px] text-amber-700 dark:text-amber-400">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                  <span>
                    <strong>Already using this domain for email or other
                    services?</strong> Changing nameservers moves all DNS for the
                    domain to us. We copy across the records we can detect
                    (mail, SPF, DKIM and common subdomains), but anything unusual
                    should be re-added here afterwards. If you&apos;d rather not
                    risk it, use the option below and keep your current DNS host.
                  </span>
                </p>
              </div>
            )}

            {/* Keep-your-own-DNS: an A record pointing here is also accepted
                as proof for a nameserver-method domain. */}
            {verifyDomain && verifyDomain.connectionMethod !== 'manual' && (
              <>
                <button
                  type="button"
                  onClick={() => setShowAdvancedDns((v) => !v)}
                  aria-expanded={showAdvancedDns}
                  className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                >
                  {showAdvancedDns ? 'Hide: keep my current DNS host' : 'Prefer to keep your current DNS host?'}
                </button>
                {showAdvancedDns && (
                  <div className="rounded-md border border-dashed p-3 space-y-2">
                    <DomainConnectInstructions
                      domain={verifyDomain.domain}
                      method="manual"
                      ips={connectTarget?.advanced?.ips}
                      txtPrefix={connectTarget?.advanced?.txtPrefix}
                      verificationToken={verifyDomain.verificationToken}
                    />
                    <p className="text-[11px] text-muted-foreground">
                      Your MX and other records stay under your control, so email is unaffected.
                    </p>
                  </div>
                )}
              </>
            )}

            {verifyHint?.message && (
              <p className="rounded-md border border-amber-500/40 bg-amber-500/5 p-2 text-xs text-amber-700 dark:text-amber-400" role="status">
                {verifyHint.message}
              </p>
            )}

            <p className="text-xs text-muted-foreground">
              We re-check automatically every couple of minutes. You can close
              this and come back.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setVerifyDomain(null)} disabled={verifying}>
              Close
            </Button>
            <Button className={primaryBtn} onClick={handleVerify} disabled={verifying}>
              {verifying ? (
                <>
                  <Loader2 className="size-4 me-2 animate-spin" />
                  Checking…
                </>
              ) : (
                <>
                  <CheckCircle2 className="size-4 me-2" />
                  Check now
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete confirmation */}
      <AlertDialog open={!!deleteDomain} onOpenChange={(v) => !v && setDeleteDomain(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <AlertTriangle className="size-5 text-red-500" />
              Remove Domain
            </AlertDialogTitle>
            <AlertDialogDescription>
              Remove <span className="font-mono">{deleteDomain?.domain}</span> from this project?
              {deleteDomain?.isPrimary && (
                <>
                  {' '}
                  This is your primary domain — set another domain as primary
                  first.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDelete}
              disabled={deleting || deleteDomain?.isPrimary}
              className="bg-red-600 hover:bg-red-700 text-white"
            >
              {deleting ? (
                <>
                  <Loader2 className="size-4 me-2 animate-spin" />
                  Removing...
                </>
              ) : (
                <>
                  <Trash2 className="size-4 me-2" />
                  Remove
                </>
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  )
}

// ═══════════════════════════════════════════════════════════════════════
// 7. EmailTab
// ═══════════════════════════════════════════════════════════════════════

function generateRandomPassword(): string {
  // 24-char password with letters, digits and a fixed set of specials.
  // Avoids ambiguous characters (O/0/I/1/l) for readability.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%^&*-_=+'
  const bytes = new Uint32Array(24)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes)
  } else {
    // Fallback for very old browsers
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 0xffffffff)
  }
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += alphabet[bytes[i] % alphabet.length]
  }
  return out
}

function formatQuota(bytes: number): string {
  if (!bytes || bytes <= 0) return '—'
  const gb = bytes / (1024 * 1024 * 1024)
  if (gb >= 1) return `${gb.toFixed(gb < 10 ? 1 : 0)} GB`
  const mb = bytes / (1024 * 1024)
  return `${mb.toFixed(0)} MB`
}

export function EmailTab({ projectId }: { projectId: string }) {
  const [mailboxes, setMailboxes] = useState<EmailMailbox[]>([])
  const [projectDomains, setProjectDomains] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [createOpen, setCreateOpen] = useState(false)
  const [createLocalPart, setCreateLocalPart] = useState('')
  const [createDomain, setCreateDomain] = useState('')
  const [createPassword, setCreatePassword] = useState('')
  const [createShowPw, setCreateShowPw] = useState(false)
  const [createQuotaGb, setCreateQuotaGb] = useState('1')
  const [creating, setCreating] = useState(false)
  const [createdMailbox, setCreatedMailbox] = useState<{
    address: string
    password: string
  } | null>(null)

  // Change-password dialog state
  const [pwMailbox, setPwMailbox] = useState<EmailMailbox | null>(null)
  const [pwNew, setPwNew] = useState('')
  const [pwConfirm, setPwConfirm] = useState('')
  const [pwShow, setPwShow] = useState(false)
  const [pwSaving, setPwSaving] = useState(false)

  // Delete state
  const [deleteMailbox, setDeleteMailbox] = useState<EmailMailbox | null>(null)
  const [deleting, setDeleting] = useState(false)

  // Toggle active state
  const [toggling, setToggling] = useState<Record<string, boolean>>({})

  // DNS records state
  const [dnsOpen, setDnsOpen] = useState(false)
  const [dnsDomain, setDnsDomain] = useState('')
  const [dnsRecords, setDnsRecords] = useState<EmailDnsRecordsResponse | null>(null)
  const [dnsLoading, setDnsLoading] = useState(false)

  const [loadError, setLoadError] = useState<{ message: string; unavailable: boolean } | null>(null)
  const [dnsError, setDnsError] = useState<string | null>(null)

  const fetchMailboxes = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const res = await fetch(`/api/hosting/${projectId}/email`, {
        headers: getAuthHeaders(),
      })
      const data = await res.json()
      if (res.ok) {
        setMailboxes(data.mailboxes || [])
        const domains: string[] = data.domains || []
        setProjectDomains(domains)
        // Lets the "Website email" card above refresh itself (D8).
        announceMailboxes({ projectId, domains, count: (data.mailboxes || []).length })
        // Pre-select the first domain for the create + DNS dropdowns.
        setCreateDomain((prev) => prev || domains[0] || '')
        setDnsDomain((prev) => prev || domains[0] || '')
      } else {
        setLoadError({ message: data.error || `The server answered ${res.status}.`, unavailable: res.status === 503 })
      }
    } catch {
      setLoadError({ message: 'Network error. Check your connection and try again.', unavailable: false })
    } finally {
      setLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    fetchMailboxes()
  }, [fetchMailboxes])

  // "Set up email" on the Website email card opens the mailbox form here.
  const emailCardRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const onOpen = (e: Event) => {
      if ((e as CustomEvent<{ projectId: string }>).detail?.projectId !== projectId) return
      setCreateOpen(true)
      emailCardRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
    }
    window.addEventListener(OPEN_MAILBOX_CREATE, onOpen)
    return () => window.removeEventListener(OPEN_MAILBOX_CREATE, onOpen)
  }, [projectId])

  const fetchDnsRecords = useCallback(async (domain: string) => {
    if (!domain) {
      setDnsRecords(null)
      return
    }
    setDnsLoading(true)
    setDnsError(null)
    try {
      const res = await fetch(
        `/api/hosting/${projectId}/email/dns-records?domain=${encodeURIComponent(domain)}`,
        { headers: getAuthHeaders() }
      )
      const data = await res.json()
      if (res.ok) {
        setDnsRecords(data)
      } else {
        setDnsError(data.error || `The server answered ${res.status}.`)
        setDnsRecords(null)
      }
    } catch {
      setDnsError('Network error. Check your connection and try again.')
      setDnsRecords(null)
    } finally {
      setDnsLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    if (dnsOpen && dnsDomain && !dnsRecords) {
      fetchDnsRecords(dnsDomain)
    }
  }, [dnsOpen, dnsDomain, dnsRecords, fetchDnsRecords])

  const handleCreate = async () => {
    const localPart = createLocalPart.trim().toLowerCase()
    const domainName = createDomain.trim().toLowerCase()
    if (!localPart) {
      toast.error('Enter a local part (e.g. "info")')
      return
    }
    if (!domainName) {
      toast.error('Select a domain')
      return
    }
    if (createPassword.length < 8) {
      toast.error('Password must be at least 8 characters')
      return
    }
    const gb = parseFloat(createQuotaGb) || 1
    if (gb <= 0 || gb > 50) {
      toast.error('Quota must be between 0.1 and 50 GB')
      return
    }
    setCreating(true)
    try {
      const res = await fetch(`/api/hosting/${projectId}/email`, {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({
          localPart,
          domainName,
          password: createPassword,
          quota: Math.round(gb * 1024 * 1024 * 1024),
        }),
      })
      const data = await res.json()
      if (res.ok && data.mailbox) {
        setCreatedMailbox({
          address: data.mailbox.address,
          password: data.mailbox.plaintextPassword || createPassword,
        })
        setCreateOpen(false)
        setCreateLocalPart('')
        setCreatePassword('')
        setCreateQuotaGb('1')
        setCreateShowPw(false)
        fetchMailboxes()
        toast.success('Mailbox created')
      } else {
        toast.error(data.error || 'Failed to create mailbox')
      }
    } catch {
      toast.error('Network error creating mailbox')
    } finally {
      setCreating(false)
    }
  }

  const handleToggleActive = async (mb: EmailMailbox) => {
    setToggling((p) => ({ ...p, [mb.id]: true }))
    try {
      const res = await fetch(`/api/hosting/${projectId}/email/${mb.id}`, {
        method: 'PATCH',
        headers: getAuthHeaders(),
        body: JSON.stringify({ active: !mb.active }),
      })
      const data = await res.json()
      if (res.ok) {
        toast.success(mb.active ? 'Mailbox disabled' : 'Mailbox enabled')
        fetchMailboxes()
      } else {
        toast.error(data.error || 'Failed to update mailbox')
      }
    } catch {
      toast.error('Network error updating mailbox')
    } finally {
      setToggling((p) => ({ ...p, [mb.id]: false }))
    }
  }

  const handleChangePassword = async () => {
    if (!pwMailbox) return
    if (pwNew.length < 8) {
      toast.error('Password must be at least 8 characters')
      return
    }
    if (pwNew !== pwConfirm) {
      toast.error('Passwords do not match')
      return
    }
    setPwSaving(true)
    try {
      const res = await fetch(`/api/hosting/${projectId}/email/${pwMailbox.id}`, {
        method: 'PATCH',
        headers: getAuthHeaders(),
        body: JSON.stringify({ password: pwNew }),
      })
      const data = await res.json()
      if (res.ok) {
        toast.success('Password updated')
        setPwMailbox(null)
        setPwNew('')
        setPwConfirm('')
        setPwShow(false)
        fetchMailboxes()
      } else {
        toast.error(data.error || 'Failed to update password')
      }
    } catch {
      toast.error('Network error updating password')
    } finally {
      setPwSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!deleteMailbox) return
    setDeleting(true)
    try {
      const res = await fetch(`/api/hosting/${projectId}/email/${deleteMailbox.id}`, {
        method: 'DELETE',
        headers: getAuthHeaders(),
      })
      const data = await res.json()
      if (res.ok) {
        toast.success('Mailbox deleted')
        setDeleteMailbox(null)
        fetchMailboxes()
      } else {
        toast.error(data.error || 'Failed to delete mailbox')
      }
    } catch {
      toast.error('Network error deleting mailbox')
    } finally {
      setDeleting(false)
    }
  }

  const dnsRows: Array<{ label: string; record: EmailDnsRecord }> = dnsRecords
    ? [
        { label: 'MX', record: dnsRecords.records.mx },
        { label: 'SPF (TXT)', record: dnsRecords.records.spf },
        { label: 'DMARC (TXT)', record: dnsRecords.records.dmarc },
        { label: 'DKIM (TXT)', record: dnsRecords.records.dkim },
        ...(dnsRecords.records.autodiscover
          ? [{ label: 'Autodiscover (CNAME)', record: dnsRecords.records.autodiscover }]
          : []),
        ...(dnsRecords.records.autoconfig
          ? [{ label: 'Autoconfig (CNAME)', record: dnsRecords.records.autoconfig }]
          : []),
      ]
    : []

  return (
    <Card ref={emailCardRef} className="scroll-mt-32">
      <CardHeader>
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <CardTitle className="text-lg flex items-center gap-2">
              <Mail className={`size-5 ${primaryText}`} />
              Email Accounts
            </CardTitle>
            <CardDescription className="mt-1">
              Create mailboxes at your domain. Passwords are encrypted at rest;
              DNS records are generated for easy setup.
            </CardDescription>
          </div>
          <Button
            size="sm"
            className={primaryBtn}
            onClick={() => setCreateOpen(true)}
          >
            <Plus className="size-3.5 me-1" />
            Create Mailbox
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="space-y-3">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : loadError?.unavailable ? (
          <div role="status" className="flex items-start gap-3 rounded-lg border border-dashed bg-muted/30 p-4 text-sm">
            <Mail className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0">
              <p className="font-medium">Mailboxes are not available yet</p>
              <p className="mt-0.5 text-muted-foreground">{loadError.message}</p>
            </div>
          </div>
        ) : loadError ? (
          <InlineError title="Could not load the mailboxes" message={loadError.message} onRetry={() => fetchMailboxes()} />
        ) : mailboxes.length === 0 ? (
          <div className="text-center py-10 text-muted-foreground">
            <Mail className="size-10 mx-auto mb-3 opacity-30" />
            <p className="text-sm font-medium">No email accounts</p>
            <p className="text-xs mt-1 max-w-md mx-auto">
              Create your first mailbox to start sending and receiving mail at
              your domain.
            </p>
            <Button className={`${primaryBtn} mt-4`} size="sm" onClick={() => setCreateOpen(true)}>
              <Plus className="size-3.5 me-1" />
              Create First Mailbox
            </Button>
          </div>
        ) : (
          <>
            <div className="max-h-96 overflow-y-auto [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-muted-foreground/20">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Address</TableHead>
                    <TableHead>Quota</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>DKIM</TableHead>
                    <TableHead>Created</TableHead>
                    <TableHead className="text-end">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {mailboxes.map((mb) => (
                    <TableRow
                      key={mb.id}
                      className="hover:bg-indigo-50/40 dark:hover:bg-indigo-950/10 transition-colors"
                    >
                      <TableCell>
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-mono text-sm font-medium">{mb.address}</span>
                          {mb.isDefault && (
                            <Badge
                              variant="outline"
                              className="bg-indigo-50 text-indigo-700 dark:bg-indigo-900/20 dark:text-indigo-400 border-indigo-200 dark:border-indigo-900/50 text-[10px] h-5"
                            >
                              Default
                            </Badge>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground">
                        {formatQuota(mb.quota)}
                      </TableCell>
                      <TableCell>
                        {mb.status === 'pending' ? (
                          <Badge
                            variant="outline"
                            className="bg-amber-50 text-amber-700 dark:bg-amber-900/20 dark:text-amber-400 border-amber-200 dark:border-amber-900/50 text-xs"
                            title="This mailbox was never set up on the mail server and does not work. Delete it and create it again."
                          >
                            <span className="size-1.5 rounded-full bg-amber-500 me-1.5" />
                            Not set up
                          </Badge>
                        ) : mb.active ? (
                          <Badge
                            variant="outline"
                            className="bg-indigo-50 text-indigo-700 dark:bg-indigo-900/20 dark:text-indigo-400 border-indigo-200 dark:border-indigo-900/50 text-xs"
                          >
                            <span className="size-1.5 rounded-full bg-indigo-500 me-1.5" />
                            Active
                          </Badge>
                        ) : (
                          <Badge
                            variant="outline"
                            className="bg-gray-50 text-gray-600 dark:bg-gray-800/30 dark:text-gray-400 border-gray-200 dark:border-gray-700 text-xs"
                          >
                            <span className="size-1.5 rounded-full bg-gray-400 me-1.5" />
                            Disabled
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell>
                        {mb.dkimEnabled ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="inline-flex items-center gap-1 text-xs text-indigo-600 dark:text-indigo-400">
                                <ShieldCheck className="size-4" />
                                On
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>DKIM signing enabled</TooltipContent>
                          </Tooltip>
                        ) : (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="inline-flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400">
                                <ShieldAlert className="size-4" />
                                Off
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>DKIM not configured</TooltipContent>
                          </Tooltip>
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {timeAgo(mb.createdAt)}
                      </TableCell>
                      <TableCell className="text-end">
                        <div className="flex items-center justify-end gap-1 flex-wrap">
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 text-xs"
                            onClick={() => {
                              setPwMailbox(mb)
                              setPwNew('')
                              setPwConfirm('')
                              setPwShow(false)
                            }}
                          >
                            <KeyRound className="size-3 me-1" />
                            Password
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 text-xs"
                            disabled={!!toggling[mb.id]}
                            onClick={() => handleToggleActive(mb)}
                          >
                            {toggling[mb.id] ? (
                              <Loader2 className="size-3 me-1 animate-spin" />
                            ) : mb.active ? (
                              <XCircle className="size-3 me-1" />
                            ) : (
                              <CheckCircle2 className="size-3 me-1" />
                            )}
                            {mb.active ? 'Disable' : 'Enable'}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 text-xs text-red-600 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950/20"
                            onClick={() => setDeleteMailbox(mb)}
                          >
                            <Trash2 className="size-3 me-1" />
                            Delete
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            {/* DNS records helper */}
            <Collapsible open={dnsOpen} onOpenChange={setDnsOpen} className="mt-4">
              <div className="flex items-center justify-between gap-2 flex-wrap rounded-lg border bg-muted/30 px-3 py-2">
                <div className="flex items-center gap-2 text-sm">
                  <Globe className="size-4 text-muted-foreground" />
                  <span className="font-medium">DNS records for email delivery</span>
                  <span className="text-xs text-muted-foreground">
                    MX / SPF / DKIM / DMARC
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <Select
                    value={dnsDomain}
                    onValueChange={(v) => {
                      setDnsDomain(v)
                      setDnsRecords(null)
                    }}
                  >
                    <SelectTrigger className="h-8 w-[200px] text-xs">
                      <SelectValue placeholder="Select domain" />
                    </SelectTrigger>
                    <SelectContent>
                      {projectDomains.length === 0 ? (
                        <SelectItem value="_none" disabled>
                          No domains — add one first
                        </SelectItem>
                      ) : (
                        projectDomains.map((d) => (
                          <SelectItem key={d} value={d}>
                            {d}
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>
                  <CollapsibleTrigger asChild>
                    <Button variant="ghost" size="sm" className="h-8">
                      {dnsOpen ? (
                        <ChevronUp className="size-4" />
                      ) : (
                        <ChevronDown className="size-4" />
                      )}
                    </Button>
                  </CollapsibleTrigger>
                </div>
              </div>
              <CollapsibleContent>
                <div className="mt-3 rounded-lg border p-3 space-y-2">
                  {dnsLoading ? (
                    <div className="space-y-2">
                      <Skeleton className="h-10 w-full" />
                      <Skeleton className="h-10 w-full" />
                    </div>
                  ) : !dnsDomain || dnsDomain === '_none' ? (
                    <p className="text-xs text-muted-foreground py-2">
                      Add a custom domain to your project to see its DNS records.
                    </p>
                  ) : dnsError ? (
                    <InlineError title="Could not load the DNS records" message={dnsError} onRetry={() => fetchDnsRecords(dnsDomain)} />
                  ) : dnsRecords ? (
                    <>
                      <p className="text-xs text-muted-foreground">
                        Add these records at your DNS provider to enable mail
                        delivery for <span className="font-mono">{dnsRecords.domain}</span>.
                        Mail server:{' '}
                        <span className="font-mono">{dnsRecords.mailServer}</span>
                      </p>
                      {dnsRows.map((row) => (
                        <div
                          key={row.label}
                          className="grid grid-cols-1 sm:grid-cols-[100px_120px_1fr_auto] gap-2 sm:items-center rounded-md border bg-background px-3 py-2 text-xs"
                        >
                          <span className="font-medium text-muted-foreground">
                            {row.label}
                          </span>
                          <span className="font-mono">{row.record.name}</span>
                          <code className="font-mono text-[11px] break-all text-foreground">
                            {row.record.priority
                              ? `${row.record.priority} ${row.record.value}`
                              : row.record.value}
                          </code>
                          <Button
                            variant="ghost"
                            size="icon" aria-label="Copy"
                            className="size-7"
                            onClick={() =>
                              copyToClipboard(
                                row.record.priority
                                  ? `${row.record.priority} ${row.record.value}`
                                  : row.record.value,
                                `${row.label} record copied`
                              )
                            }
                          >
                            <Copy className="size-3.5" />
                          </Button>
                        </div>
                      ))}
                    </>
                  ) : (
                    <p className="text-xs text-muted-foreground py-2">
                      No DNS records available.
                    </p>
                  )}
                </div>
              </CollapsibleContent>
            </Collapsible>
          </>
        )}
      </CardContent>

      {/* Create Mailbox Dialog */}
      <Dialog open={createOpen} onOpenChange={(v) => !v && setCreateOpen(false)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Mail className={`size-5 ${primaryText}`} />
              Create Mailbox
            </DialogTitle>
            <DialogDescription>
              Provision a new email account at your domain. The password is
              shown once after creation — save it somewhere safe.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-4">
            <div className="grid gap-2">
              <Label htmlFor="email-local">Local part</Label>
              <div className="flex items-center gap-2">
                <AtSign className="size-4 text-muted-foreground shrink-0" />
                <Input
                  id="email-local"
                  placeholder="info"
                  value={createLocalPart}
                  onChange={(e) =>
                    setCreateLocalPart(e.target.value.replace(/[^a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]/g, ''))
                  }
                  className="font-mono text-sm flex-1"
                  autoFocus
                />
              </div>
            </div>
            <div className="grid gap-2">
              <Label>Domain</Label>
              <Select value={createDomain} onValueChange={setCreateDomain}>
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Select domain" />
                </SelectTrigger>
                <SelectContent>
                  {projectDomains.length === 0 ? (
                    <SelectItem value="_none" disabled>
                      No domains — add a custom domain first
                    </SelectItem>
                  ) : (
                    projectDomains.map((d) => (
                      <SelectItem key={d} value={d}>
                        {d}
                      </SelectItem>
                    ))
                  )}
                </SelectContent>
              </Select>
              {projectDomains.length === 0 && (
                <p className="text-xs text-amber-600 dark:text-amber-400">
                  Add a custom domain in the Custom Domains section above to
                  create mailboxes.
                </p>
              )}
            </div>
            <div className="grid gap-2">
              <div className="flex items-center justify-between">
                <Label htmlFor="email-password">Password</Label>
                <Button
                  variant="link"
                  size="sm"
                  className="h-auto p-0 text-xs"
                  onClick={() => {
                    const pw = generateRandomPassword()
                    setCreatePassword(pw)
                    setCreateShowPw(true)
                  }}
                >
                  Generate
                </Button>
              </div>
              <div className="flex items-center gap-2">
                <Input
                  id="email-password"
                  type={createShowPw ? 'text' : 'password'}
                  placeholder="At least 8 characters"
                  value={createPassword}
                  onChange={(e) => setCreatePassword(e.target.value)}
                  className="font-mono text-sm flex-1"
                />
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon" aria-label="Show or hide password"
                      className="size-9 shrink-0"
                      onClick={() => setCreateShowPw((v) => !v)}
                    >
                      {createShowPw ? (
                        <EyeOff className="size-4" />
                      ) : (
                        <Eye className="size-4" />
                      )}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    {createShowPw ? 'Hide password' : 'Show password'}
                  </TooltipContent>
                </Tooltip>
              </div>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="email-quota">Quota (GB)</Label>
              <Input
                id="email-quota"
                type="number"
                min="0.1"
                max="50"
                step="0.1"
                value={createQuotaGb}
                onChange={(e) => setCreateQuotaGb(e.target.value)}
                className="font-mono text-sm"
              />
              <p className="text-xs text-muted-foreground">
                Storage limit for this mailbox. Default: 1 GB.
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)} disabled={creating}>
              Cancel
            </Button>
            <Button
              className={primaryBtn}
              onClick={handleCreate}
              disabled={creating || !createDomain || createDomain === '_none'}
            >
              {creating ? (
                <>
                  <Loader2 className="size-4 me-2 animate-spin" />
                  Creating...
                </>
              ) : (
                <>
                  <Plus className="size-4 me-2" />
                  Create
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Show credentials once after creation */}
      <Dialog open={!!createdMailbox} onOpenChange={(v) => !v && setCreatedMailbox(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CheckCircle2 className="size-5 text-indigo-600" />
              Mailbox Created
            </DialogTitle>
            <DialogDescription>
              Save these credentials now — the password will be masked
              afterwards and cannot be recovered.
            </DialogDescription>
          </DialogHeader>
          {createdMailbox && (
            <div className="grid gap-3 py-2 text-sm">
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">Email address</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() =>
                      copyToClipboard(createdMailbox.address, 'Address copied')
                    }
                  >
                    <Copy className="size-3 me-1" />
                    Copy
                  </Button>
                </div>
                <code className="block w-full rounded-md bg-muted px-3 py-2 font-mono text-xs break-all">
                  {createdMailbox.address}
                </code>
              </div>
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">Password</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() =>
                      copyToClipboard(createdMailbox.password, 'Password copied')
                    }
                  >
                    <Copy className="size-3 me-1" />
                    Copy
                  </Button>
                </div>
                <code className="block w-full rounded-md bg-muted px-3 py-2 font-mono text-xs break-all">
                  {createdMailbox.password}
                </code>
              </div>
              <div className="rounded-md border border-amber-200 dark:border-amber-900/50 bg-amber-50/50 dark:bg-amber-950/10 p-3 text-xs text-amber-700 dark:text-amber-400 flex items-start gap-2">
                <AlertTriangle className="size-4 shrink-0 mt-0.5" />
                <span>
                  These credentials are shown only once. Use a password manager
                  or copy them somewhere safe before closing this dialog.
                </span>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button className={primaryBtn} onClick={() => setCreatedMailbox(null)}>
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Change Password Dialog */}
      <Dialog open={!!pwMailbox} onOpenChange={(v) => !v && setPwMailbox(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <KeyRound className={`size-5 ${primaryText}`} />
              Change Password
            </DialogTitle>
            <DialogDescription>
              Set a new password for{' '}
              <span className="font-mono">{pwMailbox?.address}</span>. The new
              password will be shown once after saving.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-4">
            <div className="grid gap-2">
              <div className="flex items-center justify-between">
                <Label htmlFor="pw-new">New password</Label>
                <Button
                  variant="link"
                  size="sm"
                  className="h-auto p-0 text-xs"
                  onClick={() => {
                    const pw = generateRandomPassword()
                    setPwNew(pw)
                    setPwConfirm(pw)
                    setPwShow(true)
                  }}
                >
                  Generate
                </Button>
              </div>
              <div className="flex items-center gap-2">
                <Input
                  id="pw-new"
                  type={pwShow ? 'text' : 'password'}
                  placeholder="At least 8 characters"
                  value={pwNew}
                  onChange={(e) => setPwNew(e.target.value)}
                  className="font-mono text-sm flex-1"
                />
                <Button
                  variant="ghost"
                  size="icon" aria-label="Show or hide password"
                  className="size-9 shrink-0"
                  onClick={() => setPwShow((v) => !v)}
                >
                  {pwShow ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </Button>
              </div>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="pw-confirm">Confirm password</Label>
              <Input
                id="pw-confirm"
                type={pwShow ? 'text' : 'password'}
                placeholder="Re-enter the new password"
                value={pwConfirm}
                onChange={(e) => setPwConfirm(e.target.value)}
                className="font-mono text-sm"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPwMailbox(null)} disabled={pwSaving}>
              Cancel
            </Button>
            <Button
              className={primaryBtn}
              onClick={handleChangePassword}
              disabled={pwSaving || pwNew.length < 8 || pwNew !== pwConfirm}
            >
              {pwSaving ? (
                <>
                  <Loader2 className="size-4 me-2 animate-spin" />
                  Saving...
                </>
              ) : (
                <>
                  <KeyRound className="size-4 me-2" />
                  Update Password
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete confirmation */}
      <AlertDialog
        open={!!deleteMailbox}
        onOpenChange={(v) => !v && setDeleteMailbox(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <AlertTriangle className="size-5 text-red-500" />
              Delete Mailbox
            </AlertDialogTitle>
            <AlertDialogDescription>
              Permanently delete <span className="font-mono">{deleteMailbox?.address}</span>?
              All messages stored in this mailbox will be lost. This action
              cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDelete}
              disabled={deleting}
              className="bg-red-600 hover:bg-red-700 text-white"
            >
              {deleting ? (
                <>
                  <Loader2 className="size-4 me-2 animate-spin" />
                  Deleting...
                </>
              ) : (
                <>
                  <Trash2 className="size-4 me-2" />
                  Delete
                </>
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  )
}

function StarIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-3 me-1"
      aria-hidden="true"
    >
      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
    </svg>
  )
}
