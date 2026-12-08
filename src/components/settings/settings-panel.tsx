'use client'

import { useState, useEffect, useCallback } from 'react'
import { SshKeysCard } from '@/components/settings/ssh-keys-card'
import { useAuthStore, apiFetch } from '@/store/auth-store'
import { toast } from 'sonner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Checkbox } from '@/components/ui/checkbox'
import { NAME_MAX_LENGTH, PASSWORD_RULE_TEXT, passwordProblem } from '@/lib/password-policy'
import { Badge } from '@/components/ui/badge'
import { Separator } from '@/components/ui/separator'
import { Alert, AlertDescription } from '@/components/ui/alert'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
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
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  User,
  Shield,
  ShieldCheck,
  QrCode,
  Key,
  Download,
  Copy,
  Bell,
  Save,
  Plus,
  Trash2,
  CheckCircle2,
  AlertTriangle,
  Eye,
  EyeOff,
  Loader2,
  KeyRound,
  Server,
  Globe,
  CreditCard,
  Mail,
  History,
  Monitor,
  Smartphone,
  LogOut,
} from 'lucide-react'
import { formatDistanceToNow } from 'date-fns'
import AuditLogPanel from '@/components/settings/audit-log-panel'

// ── Types ──────────────────────────────────────────────────────────────────
interface ApiKeyItem {
  id: string
  name: string
  prefix: string
  lastUsed: string | null
  createdAt: string
}

// ── Password Strength ──────────────────────────────────────────────────────
function getPasswordStrength(password: string): { label: string; color: string; percent: number } {
  if (!password) return { label: '', color: '', percent: 0 }
  let score = 0
  if (password.length >= 8) score++
  if (password.length >= 12) score++
  if (/[A-Z]/.test(password)) score++
  if (/[0-9]/.test(password)) score++
  if (/[^A-Za-z0-9]/.test(password)) score++

  if (score <= 1) return { label: 'Weak', color: 'bg-red-500', percent: 20 }
  if (score <= 2) return { label: 'Fair', color: 'bg-orange-500', percent: 40 }
  if (score <= 3) return { label: 'Medium', color: 'bg-yellow-500', percent: 60 }
  if (score <= 4) return { label: 'Strong', color: 'bg-indigo-400', percent: 80 }
  return { label: 'Very Strong', color: 'bg-indigo-600', percent: 100 }
}

// ── Profile Tab ────────────────────────────────────────────────────────────
function ProfileTab() {
  const { user, updateUser } = useAuthStore()
  const [name, setName] = useState(user?.name || '')
  const [email, setEmail] = useState(user?.email || '')
  const [currentPassword, setCurrentPassword] = useState('')
  const [code, setCode] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [saving, setSaving] = useState(false)
  const [cancelling, setCancelling] = useState(false)

  const emailChanged = email.trim().toLowerCase() !== (user?.email || '').toLowerCase()
  const needsCode = emailChanged && !!user?.twoFactorEnabled
  const supportAccess = !!user?.supportSession

  const handleSave = async () => {
    const trimmed = name.trim()
    if (!trimmed) {
      toast.error('Name is required')
      return
    }
    if (trimmed.length > NAME_MAX_LENGTH) {
      toast.error(`Name must be at most ${NAME_MAX_LENGTH} characters`)
      return
    }
    if (emailChanged && !currentPassword) {
      toast.error('Enter your current password to change your email address')
      return
    }
    if (needsCode && code.trim().length !== 6) {
      toast.error('Enter the 6-digit code from your authenticator app')
      return
    }
    setSaving(true)
    try {
      const data = await apiFetch<{ user: { name: string }; message?: string }>('/user/profile', {
        method: 'PATCH',
        body: JSON.stringify({
          name: trimmed,
          ...(emailChanged ? { email: email.trim(), currentPassword, code: code.trim() || undefined } : {}),
        }),
      })
      updateUser({ name: data.user.name, ...(emailChanged ? { pendingEmail: email.trim().toLowerCase() } : {}) })
      if (emailChanged) {
        // The address changes only after the link in the new inbox is opened.
        setEmail(user?.email || '')
        toast.success('Check your new inbox', { description: data.message })
      } else {
        toast.success('Profile updated successfully')
      }
      setCurrentPassword('')
      setCode('')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update profile')
    } finally {
      setSaving(false)
    }
  }

  const cancelEmailChange = async () => {
    setCancelling(true)
    try {
      await apiFetch('/user/email-change', { method: 'DELETE' })
      updateUser({ pendingEmail: null })
      toast.success('Email change cancelled')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not cancel the change')
    } finally {
      setCancelling(false)
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <User className="size-5 text-indigo-600" />
            Profile Information
          </CardTitle>
          <CardDescription>
            Update your name and email address.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {/* Avatar */}
          <div className="flex items-center gap-4">
            <div className="size-16 rounded-full bg-indigo-100 flex items-center justify-center shrink-0" aria-hidden>
              <span className="text-2xl font-bold text-indigo-700">
                {name?.charAt(0)?.toUpperCase() || 'U'}
              </span>
            </div>
            <div className="min-w-0">
              <p className="font-medium truncate">{user?.name || 'User'}</p>
              <p className="text-sm text-muted-foreground truncate">{user?.email}</p>
              <div className="flex items-center gap-2 mt-1">
                <Badge variant="outline" className="text-[10px] capitalize">{user?.role}</Badge>
                {user?.emailVerified ? (
                  <Badge className="text-[10px] bg-indigo-100 text-indigo-700 hover:bg-indigo-100">
                    <CheckCircle2 className="size-3 me-1" /> Verified
                  </Badge>
                ) : (
                  <Badge variant="outline" className="text-[10px] text-amber-600 border-amber-300">
                    Not Verified
                  </Badge>
                )}
              </div>
            </div>
          </div>

          {user?.pendingEmail && (
            <Alert className="border-indigo-300 bg-indigo-50 dark:bg-indigo-950/30">
              <Mail className="size-4 text-indigo-600" />
              <AlertDescription className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <span>
                  Waiting for confirmation: open the link we sent to <strong>{user.pendingEmail}</strong>. Until then
                  your account keeps using {user.email}.
                </span>
                <Button size="sm" variant="outline" onClick={cancelEmailChange} disabled={cancelling} className="shrink-0">
                  {cancelling && <Loader2 className="size-4 animate-spin me-2" />}
                  Cancel change
                </Button>
              </AlertDescription>
            </Alert>
          )}

          <Separator />

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="profile-name">Full Name</Label>
              <Input
                id="profile-name"
                value={name}
                maxLength={NAME_MAX_LENGTH}
                autoComplete="name"
                onChange={(e) => setName(e.target.value)}
                placeholder="Your name"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="profile-email">Email Address</Label>
              <Input
                id="profile-email"
                type="email"
                value={email}
                maxLength={254}
                autoComplete="email"
                disabled={supportAccess}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                aria-describedby="profile-email-help"
              />
              <p id="profile-email-help" className="text-xs text-muted-foreground">
                {supportAccess
                  ? 'The email address cannot be changed during support access.'
                  : 'We send a confirmation link to the new address and tell the current one. The change happens when the link is opened.'}
              </p>
            </div>
          </div>

          {emailChanged && !supportAccess && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 rounded-lg border border-amber-300/60 bg-amber-50/50 p-4 dark:bg-amber-950/20">
              <p className="sm:col-span-2 text-xs text-amber-700 dark:text-amber-400 flex items-center gap-1">
                <AlertTriangle className="size-3" aria-hidden />
                Confirm it is you to change the email address.
              </p>
              <div className="space-y-2">
                <Label htmlFor="profile-current-password">Current password</Label>
                <div className="relative">
                  <Input
                    id="profile-current-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    className="pe-10"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="absolute end-1 top-1/2 -translate-y-1/2 size-7"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    aria-pressed={showPassword}
                  >
                    {showPassword ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                  </Button>
                </div>
              </div>
              {needsCode && (
                <div className="space-y-2">
                  <Label htmlFor="profile-2fa-code">Authenticator code</Label>
                  <Input
                    id="profile-2fa-code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    value={code}
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                    placeholder="123456"
                  />
                </div>
              )}
            </div>
          )}

          <div className="flex justify-end">
            <Button
              onClick={handleSave}
              disabled={saving}
              className="bg-indigo-600 hover:bg-indigo-700 text-white"
            >
              {saving ? (
                <Loader2 className="size-4 animate-spin me-2" />
              ) : (
                <Save className="size-4 me-2" />
              )}
              Save Changes
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}

// ── Two-Factor Authentication Section ──────────────────────────────────────
function TwoFactorSection() {
  const enabled = useAuthStore((s) => !!s.user?.twoFactorEnabled)
  const updateUser = useAuthStore((s) => s.updateUser)

  // Refresh from the server on mount; the store is the single source of truth
  // so the account-deletion dialog (and anything else) sees the same value.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const data = await apiFetch('/auth/me')
        if (!cancelled && typeof data?.user?.twoFactorEnabled === 'boolean') {
          updateUser({ twoFactorEnabled: data.user.twoFactorEnabled })
        }
      } catch {
        // ignore — fall back to the store value
      }
    })()
    return () => {
      cancelled = true
    }
  }, [updateUser])

  return <TwoFactorCard enabled={enabled} onToggle={(v) => updateUser({ twoFactorEnabled: v })} />
}

interface TwoFactorCardProps {
  enabled: boolean
  onToggle: (enabled: boolean) => void
}

/**
 * Freshly generated backup codes. The dialog holding this cannot be closed
 * until the customer confirms they saved the codes — they are shown once.
 */
function BackupCodesView({
  codes,
  saved,
  onSavedChange,
}: {
  codes: string[]
  saved: boolean
  onSavedChange: (v: boolean) => void
}) {
  const [copied, setCopied] = useState(false)

  const download = () => {
    const text =
      `Apsamo Panel 2FA Backup Codes\n` +
      `Generated: ${new Date().toLocaleString()}\n\n` +
      codes.map((c, i) => `${i + 1}.  ${c}`).join('\n') +
      `\n\nEach code can be used only once. Store them somewhere safe.\n`
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
    const a = document.createElement('a')
    a.href = url
    a.download = 'apsamo-backup-codes.txt'
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
    toast.success('Backup codes downloaded')
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(codes.join('\n'))
      setCopied(true)
      toast.success('All backup codes copied')
      setTimeout(() => setCopied(false), 2000)
    } catch {
      toast.error('Failed to copy to clipboard')
    }
  }

  return (
    <div className="space-y-4 py-2">
      <ul className="grid grid-cols-2 gap-1.5 rounded border bg-muted/40 p-3" aria-label="Backup codes">
        {codes.map((code) => (
          <li key={code}>
            <code className="block text-xs font-mono px-2 py-1 rounded bg-background text-center select-all">{code}</code>
          </li>
        ))}
      </ul>
      <div className="flex flex-col sm:flex-row gap-2">
        <Button type="button" variant="outline" className="flex-1" onClick={download}>
          <Download className="size-4 me-2" />
          Download
        </Button>
        <Button type="button" variant="outline" className="flex-1" onClick={copy}>
          {copied ? <CheckCircle2 className="size-4 me-2 text-indigo-600" /> : <Copy className="size-4 me-2" />}
          Copy All
        </Button>
      </div>
      <label className="flex items-start gap-2 text-sm">
        <Checkbox checked={saved} onCheckedChange={(v) => onSavedChange(v === true)} className="mt-0.5" />
        <span>I have saved these codes somewhere safe. They will not be shown again.</span>
      </label>
    </div>
  )
}

function TwoFactorCard({ enabled, onToggle }: TwoFactorCardProps) {
  // ── Enable flow state ───────────────────────────────────────────────
  const [enableOpen, setEnableOpen] = useState(false)
  const [setupData, setSetupData] = useState<{
    secret: string
    qrCode: string
    manualEntry: string
  } | null>(null)
  const [verifyToken, setVerifyToken] = useState('')
  const [enabling, setEnabling] = useState(false)
  const [settingUp, setSettingUp] = useState(false)

  // Backup codes being shown (after enabling or regenerating).
  const [shownCodes, setShownCodes] = useState<string[] | null>(null)
  const [codesSaved, setCodesSaved] = useState(false)

  // ── Disable flow state ──────────────────────────────────────────────
  const [disableOpen, setDisableOpen] = useState(false)
  const [disableToken, setDisableToken] = useState('')
  const [useBackup, setUseBackup] = useState(false)
  const [disabling, setDisabling] = useState(false)

  // ── Regenerate flow state ───────────────────────────────────────────
  const [regenOpen, setRegenOpen] = useState(false)
  const [regenToken, setRegenToken] = useState('')
  const [regenerating, setRegenerating] = useState(false)
  const [remaining, setRemaining] = useState<number | null>(null)

  const loadRemaining = useCallback(async () => {
    try {
      const d = await apiFetch<{ remaining: number }>('/auth/2fa/backup-codes')
      setRemaining(d.remaining)
    } catch {
      setRemaining(null)
    }
  }, [])

  useEffect(() => {
    if (enabled) void loadRemaining()
  }, [enabled, loadRemaining])

  const handleBeginEnable = async () => {
    setEnableOpen(true)
    setVerifyToken('')
    setSetupData(null)
    setSettingUp(true)
    try {
      const data = await apiFetch('/auth/2fa/setup', { method: 'POST' })
      setSetupData(data)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to start 2FA setup')
      setEnableOpen(false)
    } finally {
      setSettingUp(false)
    }
  }

  const handleVerifyEnable = async () => {
    if (!setupData) return
    if (verifyToken.length !== 6) {
      toast.error('Please enter the 6-digit code')
      return
    }
    setEnabling(true)
    try {
      const data = await apiFetch('/auth/2fa/verify', {
        method: 'POST',
        body: JSON.stringify({ secret: setupData.secret, token: verifyToken }),
      })
      onToggle(true)
      setEnableOpen(false)
      setSetupData(null)
      setVerifyToken('')
      setCodesSaved(false)
      setShownCodes(data.backupCodes)
      toast.success('Two-factor authentication enabled!')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Verification failed')
    } finally {
      setEnabling(false)
    }
  }

  const handleCloseEnable = () => {
    setEnableOpen(false)
    setSetupData(null)
    setVerifyToken('')
  }

  const closeCodes = () => {
    if (!codesSaved) return
    setShownCodes(null)
    setCodesSaved(false)
    void loadRemaining()
  }

  const handleDisable = async () => {
    const value = disableToken.trim()
    if (useBackup ? value.length < 8 : value.length !== 6) {
      toast.error(useBackup ? 'Enter one of your backup codes' : 'Please enter your 6-digit verification code')
      return
    }
    setDisabling(true)
    try {
      await apiFetch('/auth/2fa/disable', {
        method: 'POST',
        body: JSON.stringify(useBackup ? { backupCode: value } : { token: value }),
      })
      onToggle(false)
      setRemaining(null)
      handleCloseDisable()
      toast.success('Two-factor authentication disabled')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to disable 2FA')
    } finally {
      setDisabling(false)
    }
  }

  const handleCloseDisable = () => {
    setDisableOpen(false)
    setDisableToken('')
    setUseBackup(false)
  }

  const handleRegenerate = async () => {
    if (regenToken.length !== 6) {
      toast.error('Please enter your 6-digit verification code')
      return
    }
    setRegenerating(true)
    try {
      const data = await apiFetch<{ backupCodes: string[] }>('/auth/2fa/backup-codes', {
        method: 'POST',
        body: JSON.stringify({ token: regenToken }),
      })
      setRegenOpen(false)
      setRegenToken('')
      setCodesSaved(false)
      setShownCodes(data.backupCodes)
      toast.success('New backup codes created. The old ones no longer work.')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create new backup codes')
    } finally {
      setRegenerating(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ShieldCheck className="size-5 text-indigo-600" />
          Two-Factor Authentication
        </CardTitle>
        <CardDescription>
          Add an extra layer of security to your account using an authenticator app.
          You&apos;ll need a 6-digit code every time you sign in.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Status row */}
        <div className="flex items-center justify-between gap-3 rounded-lg border p-4">
          <div className="flex items-start gap-3">
            <div
              className={`size-9 rounded-lg flex items-center justify-center shrink-0 ${
                enabled ? 'bg-indigo-50 text-indigo-600' : 'bg-amber-50 text-amber-600'
              }`}
              aria-hidden
            >
              {enabled ? <ShieldCheck className="size-4" /> : <Shield className="size-4" />}
            </div>
            <div>
              <p className="text-sm font-medium">
                {enabled ? 'Two-factor authentication is enabled' : 'Two-factor authentication is not enabled'}
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                {enabled
                  ? remaining !== null
                    ? `${remaining} unused backup code${remaining === 1 ? '' : 's'} left.`
                    : 'Your account is protected with an authenticator app.'
                  : 'Enable 2FA to protect your account with a second factor.'}
              </p>
            </div>
          </div>
          <Badge
            className={`shrink-0 ${
              enabled ? 'bg-indigo-100 text-indigo-700 hover:bg-indigo-100' : 'bg-amber-100 text-amber-700 hover:bg-amber-100'
            }`}
          >
            {enabled ? 'Enabled' : 'Disabled'}
          </Badge>
        </div>

        {enabled && remaining !== null && remaining <= 2 && (
          <Alert className="border-amber-300 bg-amber-50 dark:bg-amber-950/20">
            <AlertTriangle className="size-4 text-amber-600" />
            <AlertDescription>
              You are running out of backup codes. Create new ones so you can still sign in if you lose your phone.
            </AlertDescription>
          </Alert>
        )}

        {/* Action buttons */}
        <div className="flex flex-col sm:flex-row gap-2">
          {!enabled ? (
            <Button onClick={handleBeginEnable} className="bg-indigo-600 hover:bg-indigo-700 text-white" disabled={settingUp}>
              {settingUp ? <Loader2 className="size-4 animate-spin me-2" /> : <Shield className="size-4 me-2" />}
              Enable 2FA
            </Button>
          ) : (
            <>
              <Button onClick={() => setRegenOpen(true)} variant="outline">
                <KeyRound className="size-4 me-2" />
                New backup codes
              </Button>
              <Button
                onClick={() => setDisableOpen(true)}
                variant="outline"
                className="text-red-600 hover:text-red-700 hover:bg-red-50 border-red-200"
              >
                <Shield className="size-4 me-2" />
                Disable 2FA
              </Button>
            </>
          )}
        </div>

        {/* ── Enable dialog ─────────────────────────────────────────── */}
        <Dialog open={enableOpen} onOpenChange={(open) => { if (!open) handleCloseEnable() }}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Shield className="size-5 text-indigo-600" />
                Set Up Two-Factor Authentication
              </DialogTitle>
              <DialogDescription>
                Scan the QR code with your authenticator app, then enter the 6-digit code it shows.
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-4 py-2">
              {settingUp && !setupData ? (
                <div className="flex flex-col items-center py-8 gap-2" role="status">
                  <Loader2 className="size-6 animate-spin text-indigo-600" />
                  <p className="text-sm text-muted-foreground">Generating secret…</p>
                </div>
              ) : setupData ? (
                <>
                  <div className="flex justify-center">
                    <div className="rounded-lg border bg-white p-3">
                      <img src={setupData.qrCode} alt="QR code for your authenticator app" className="size-48" />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1.5">
                      <Key className="size-3.5 text-muted-foreground" aria-hidden />
                      <p className="text-xs font-medium text-muted-foreground">Can&apos;t scan? Enter this code manually:</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <code className="flex-1 rounded bg-muted px-3 py-2 text-xs font-mono break-all select-all">
                        {setupData.manualEntry}
                      </code>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="shrink-0"
                        aria-label="Copy secret"
                        onClick={() => {
                          navigator.clipboard.writeText(setupData.manualEntry)
                          toast.success('Secret copied to clipboard')
                        }}
                      >
                        <Copy className="size-4" />
                      </Button>
                    </div>
                  </div>
                  <Separator />
                  <div className="space-y-2">
                    <Label htmlFor="verify-token">Enter the 6-digit code from your app</Label>
                    <Input
                      id="verify-token"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      pattern="[0-9]*"
                      maxLength={6}
                      placeholder="123456"
                      value={verifyToken}
                      onChange={(e) => setVerifyToken(e.target.value.replace(/\D/g, ''))}
                      className="text-center text-lg tracking-[0.5em] font-mono"
                      disabled={enabling}
                      autoFocus
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && verifyToken.length === 6) handleVerifyEnable()
                      }}
                    />
                  </div>
                </>
              ) : (
                <p className="text-sm text-muted-foreground text-center py-4">Setup failed to start. Please close and try again.</p>
              )}
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={handleCloseEnable}>Cancel</Button>
              <Button
                onClick={handleVerifyEnable}
                disabled={enabling || verifyToken.length !== 6 || !setupData}
                className="bg-indigo-600 hover:bg-indigo-700 text-white"
              >
                {enabling ? <Loader2 className="size-4 animate-spin me-2" /> : <ShieldCheck className="size-4 me-2" />}
                Verify &amp; Enable
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* ── Backup codes (after enable / regenerate) ──────────────── */}
        <Dialog open={shownCodes !== null} onOpenChange={(open) => { if (!open) closeCodes() }}>
          <DialogContent
            className="max-w-md"
            showCloseButton={codesSaved}
            onEscapeKeyDown={(e) => { if (!codesSaved) e.preventDefault() }}
            onInteractOutside={(e) => { if (!codesSaved) e.preventDefault() }}
          >
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <KeyRound className="size-5 text-indigo-600" />
                Save Your Backup Codes
              </DialogTitle>
              <DialogDescription>
                Each code signs you in once if you lose your authenticator. This is the only time they are shown.
              </DialogDescription>
            </DialogHeader>
            {shownCodes && <BackupCodesView codes={shownCodes} saved={codesSaved} onSavedChange={setCodesSaved} />}
            <DialogFooter>
              <Button onClick={closeCodes} disabled={!codesSaved} className="bg-indigo-600 hover:bg-indigo-700 text-white">
                <CheckCircle2 className="size-4 me-2" />
                I&apos;ve saved my codes
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* ── Regenerate dialog ─────────────────────────────────────── */}
        <Dialog open={regenOpen} onOpenChange={(open) => { if (!open) { setRegenOpen(false); setRegenToken('') } }}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>Create new backup codes</DialogTitle>
              <DialogDescription>
                Your current backup codes stop working and 10 new ones are created. Enter a code from your authenticator app to confirm.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-2 py-2">
              <Label htmlFor="regen-token">Verification Code</Label>
              <Input
                id="regen-token"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                placeholder="123456"
                value={regenToken}
                onChange={(e) => setRegenToken(e.target.value.replace(/\D/g, ''))}
                className="text-center text-lg tracking-[0.5em] font-mono"
                disabled={regenerating}
                onKeyDown={(e) => { if (e.key === 'Enter' && regenToken.length === 6) handleRegenerate() }}
              />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => { setRegenOpen(false); setRegenToken('') }}>Cancel</Button>
              <Button onClick={handleRegenerate} disabled={regenerating || regenToken.length !== 6}>
                {regenerating ? <Loader2 className="size-4 animate-spin me-2" /> : <KeyRound className="size-4 me-2" />}
                Create new codes
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* ── Disable dialog ────────────────────────────────────────── */}
        <Dialog open={disableOpen} onOpenChange={(open) => { if (!open) handleCloseDisable() }}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Shield className="size-5 text-amber-600" />
                Disable Two-Factor Authentication
              </DialogTitle>
              <DialogDescription>
                {useBackup
                  ? 'Lost your phone? Enter one of your backup codes to confirm.'
                  : 'Enter a 6-digit code from your authenticator app to confirm.'}{' '}
                Disabling 2FA also clears your backup codes.
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-4 py-2">
              <Alert className="border-amber-300 bg-amber-50 dark:bg-amber-950/20">
                <AlertTriangle className="size-4 text-amber-600" />
                <AlertDescription>Your account will be less secure after 2FA is disabled.</AlertDescription>
              </Alert>

              <div className="space-y-2">
                <Label htmlFor="disable-token">{useBackup ? 'Backup code' : 'Verification Code'}</Label>
                <Input
                  id="disable-token"
                  inputMode={useBackup ? 'text' : 'numeric'}
                  autoComplete="one-time-code"
                  maxLength={useBackup ? 12 : 6}
                  placeholder={useBackup ? 'ABCD-EFGH' : '123456'}
                  value={disableToken}
                  onChange={(e) =>
                    setDisableToken(useBackup ? e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, '') : e.target.value.replace(/\D/g, ''))
                  }
                  className="text-center text-lg tracking-[0.3em] font-mono"
                  disabled={disabling}
                  autoFocus
                  onKeyDown={(e) => { if (e.key === 'Enter') handleDisable() }}
                />
                <button
                  type="button"
                  className="text-xs text-indigo-600 hover:underline"
                  onClick={() => { setUseBackup((v) => !v); setDisableToken('') }}
                >
                  {useBackup ? 'Use authenticator app instead' : 'Use a backup code instead'}
                </button>
              </div>
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={handleCloseDisable}>Cancel</Button>
              <Button
                onClick={handleDisable}
                disabled={disabling || (useBackup ? disableToken.length < 8 : disableToken.length !== 6)}
                className="bg-red-600 hover:bg-red-700 text-white"
              >
                {disabling ? <Loader2 className="size-4 animate-spin me-2" /> : <Shield className="size-4 me-2" />}
                Disable 2FA
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  )
}

// ── Security Tab ───────────────────────────────────────────────────────────
function SecurityTab() {
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showCurrent, setShowCurrent] = useState(false)
  const [showNew, setShowNew] = useState(false)
  const [saving, setSaving] = useState(false)
  // Bumped after a password change, which signs out every other device.
  const [sessionsRefreshKey, setSessionsRefreshKey] = useState(0)

  const strength = getPasswordStrength(newPassword)
  const passwordsMatch = newPassword === confirmPassword
  const policyProblem = newPassword ? passwordProblem(newPassword) : null
  const canSubmit = !!currentPassword && !!newPassword && !policyProblem && passwordsMatch

  const handleUpdatePassword = async () => {
    if (!passwordsMatch) {
      toast.error('Passwords do not match')
      return
    }
    if (policyProblem) {
      toast.error(policyProblem)
      return
    }
    setSaving(true)
    try {
      await apiFetch('/user/password', {
        method: 'PATCH',
        body: JSON.stringify({ currentPassword, newPassword }),
      })
      toast.success('Password updated', { description: 'You have been signed out on all other devices.' })
      setSessionsRefreshKey((k) => k + 1)
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update password')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Shield className="size-5 text-indigo-600" />
            Change Password
          </CardTitle>
          <CardDescription>
            Update your password to keep your account secure.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Current Password */}
          <div className="space-y-2">
            <Label htmlFor="current-password">Current Password</Label>
            <div className="relative">
              <Input
                id="current-password"
                type={showCurrent ? 'text' : 'password'}
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                placeholder="Enter current password"
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="absolute end-1 top-1/2 -translate-y-1/2 size-7"
                onClick={() => setShowCurrent(!showCurrent)}
                aria-label={showCurrent ? 'Hide current password' : 'Show current password'}
                aria-pressed={showCurrent}
              >
                {showCurrent ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
              </Button>
            </div>
          </div>

          <Separator />

          {/* New Password */}
          <div className="space-y-2">
            <Label htmlFor="new-password">New Password</Label>
            <div className="relative">
              <Input
                id="new-password"
                type={showNew ? 'text' : 'password'}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Enter new password"
                autoComplete="new-password"
                aria-describedby="new-password-rule"
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="absolute end-1 top-1/2 -translate-y-1/2 size-7"
                onClick={() => setShowNew(!showNew)}
                aria-label={showNew ? 'Hide new password' : 'Show new password'}
                aria-pressed={showNew}
              >
                {showNew ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
              </Button>
            </div>
            <p id="new-password-rule" className="text-xs text-muted-foreground">{PASSWORD_RULE_TEXT}</p>
            {/* Password Strength Indicator */}
            {newPassword && (
              <div className="space-y-1.5">
                <div className="h-1.5 w-full bg-muted rounded-full overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${strength.color}`}
                    style={{ width: `${strength.percent}%` }}
                  />
                </div>
                <p className={`text-xs font-medium ${
                  strength.label === 'Weak' ? 'text-red-500' :
                  strength.label === 'Fair' ? 'text-orange-500' :
                  strength.label === 'Medium' ? 'text-yellow-600' :
                  'text-indigo-600'
                }`}>
                  Password strength: {strength.label}
                </p>
                {policyProblem && <p className="text-xs text-red-500">{policyProblem}</p>}
              </div>
            )}
          </div>

          {/* Confirm Password */}
          <div className="space-y-2">
            <Label htmlFor="confirm-password">Confirm New Password</Label>
            <Input
              id="confirm-password"
              type="password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              placeholder="Confirm new password"
            />
            {confirmPassword && !passwordsMatch && (
              <p className="text-xs text-red-500">Passwords do not match</p>
            )}
            {confirmPassword && passwordsMatch && (
              <p className="text-xs text-indigo-600 flex items-center gap-1">
                <CheckCircle2 className="size-3" /> Passwords match
              </p>
            )}
          </div>

          <div className="flex justify-end pt-2">
            <Button
              onClick={handleUpdatePassword}
              disabled={!canSubmit || saving}
              className="bg-indigo-600 hover:bg-indigo-700 text-white"
            >
              {saving ? (
                <Loader2 className="size-4 animate-spin me-2" />
              ) : (
                <Shield className="size-4 me-2" />
              )}
              Update Password
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Two-Factor Authentication */}
      <TwoFactorSection />

      {/* Signed-in devices */}
      <ActiveSessionsCard refreshKey={sessionsRefreshKey} />
      <SshKeysCard />

      {/* Export and deletion */}
      <YourDataCard />
    </div>
  )
}

// ── Your data: export + delete account ─────────────────────────────────────
function YourDataCard() {
  const user = useAuthStore((s) => s.user)
  const [open, setOpen] = useState(false)
  const [blockers, setBlockers] = useState<string[] | null>(null)
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [useBackup, setUseBackup] = useState(false)
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)

  const openDialog = async () => {
    setOpen(true)
    setBlockers(null)
    try {
      const d = await apiFetch<{ blockers: string[] }>('/user/delete-account')
      setBlockers(d.blockers)
    } catch (err) {
      setBlockers([err instanceof Error ? err.message : 'Could not check your account'])
    }
  }

  const remove = async () => {
    setBusy(true)
    try {
      await apiFetch('/user/delete-account', {
        method: 'POST',
        body: JSON.stringify({
          password,
          ...(useBackup ? { backupCode: code.trim() || undefined } : { code: code.trim() || undefined }),
          confirm,
        }),
      })
      toast.success('Your account has been deleted')
      window.location.assign('/')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete the account')
      setBusy(false)
    }
  }

  const canDelete = blockers !== null && blockers.length === 0 && password.length > 0 && confirm === 'DELETE' && (!user?.twoFactorEnabled || code.trim().length >= (useBackup ? 8 : 6))

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Download className="size-5 text-indigo-500" />
          Your Data
        </CardTitle>
        <CardDescription>Take a copy of your data, or delete your account.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="text-sm font-medium">Download my data</p>
            <p className="text-xs text-muted-foreground">
              Your account, websites, domains, billing history and activity as a JSON file. Passwords and keys are not included.
            </p>
          </div>
          <Button variant="outline" className="shrink-0" onClick={() => window.location.assign('/api/user/export')}>
            <Download className="me-2 size-4" /> Download
          </Button>
        </div>
        <div className="flex flex-col gap-3 rounded-lg border border-red-200 p-4 sm:flex-row sm:items-center sm:justify-between dark:border-red-900/50">
          <div>
            <p className="text-sm font-medium text-red-700 dark:text-red-400">Delete my account</p>
            <p className="text-xs text-muted-foreground">
              Permanently removes your websites, email hosting and personal details. This cannot be undone.
            </p>
          </div>
          <Button variant="outline" className="shrink-0 border-red-300 text-red-700 hover:bg-red-50 dark:text-red-400" onClick={openDialog}>
            <Trash2 className="me-2 size-4" /> Delete account
          </Button>
        </div>
      </CardContent>

      <Dialog open={open} onOpenChange={(o) => !busy && setOpen(o)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete your account?</DialogTitle>
            <DialogDescription>
              Your websites and their files and databases, your email hosting and your personal details will be deleted
              permanently. Invoices are kept without your name, because financial records must be retained.
            </DialogDescription>
          </DialogHeader>
          {blockers === null ? (
            <div className="flex items-center gap-2 py-3 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" /> Checking your account…
            </div>
          ) : blockers.length > 0 ? (
            <Alert variant="destructive">
              <AlertTriangle className="size-4" />
              <AlertDescription>
                <p className="mb-1 font-medium">Before you can delete the account:</p>
                <ul className="list-disc space-y-1 ps-4">
                  {blockers.map((b) => (
                    <li key={b}>{b}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="del-password">Password</Label>
                <Input id="del-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
              </div>
              {/* Shown whenever 2FA is on (the store is updated when 2FA is toggled). */}
              {user?.twoFactorEnabled && (
                <div className="space-y-1.5">
                  <Label htmlFor="del-code">{useBackup ? 'Backup code' : 'Authenticator code'}</Label>
                  <Input
                    id="del-code"
                    inputMode={useBackup ? 'text' : 'numeric'}
                    autoComplete="one-time-code"
                    maxLength={useBackup ? 12 : 6}
                    value={code}
                    onChange={(e) => setCode(useBackup ? e.target.value.toUpperCase() : e.target.value.replace(/\D/g, ''))}
                  />
                  <button
                    type="button"
                    className="text-xs text-indigo-600 hover:underline"
                    onClick={() => { setUseBackup((v) => !v); setCode('') }}
                  >
                    {useBackup ? 'Use authenticator app instead' : 'Use a backup code instead'}
                  </button>
                </div>
              )}
              <div className="space-y-1.5">
                <Label htmlFor="del-confirm">
                  Type <span className="font-mono font-semibold">DELETE</span> to confirm
                </Label>
                <Input id="del-confirm" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" />
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={busy}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={remove} disabled={!canDelete || busy}>
              {busy && <Loader2 className="me-2 size-4 animate-spin" />}
              Delete permanently
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  )
}

// ── Active sessions ────────────────────────────────────────────────────────
interface SessionRow {
  id: string
  createdAt: string
  lastSeenAt: string
  expiresAt: string
  ipAddress: string | null
  userAgent: string | null
  supportAccess: boolean
  current: boolean
}

/** "Chrome on Windows" from a user-agent string; good enough to recognise a device. */
function describeDevice(ua: string | null): { label: string; mobile: boolean } {
  if (!ua) return { label: 'Unknown device', mobile: false }
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : /curl|bun|node|python|go-http/i.test(ua)
              ? 'Script / API client'
              : 'Browser'
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /iPhone|iPad/.test(ua)
      ? 'iOS'
      : /Android/.test(ua)
        ? 'Android'
        : /Mac OS X/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : ''
  return { label: os ? `${browser} on ${os}` : browser, mobile: /Mobi|iPhone|Android/.test(ua) }
}

function ActiveSessionsCard({ refreshKey }: { refreshKey: number }) {
  const { logout } = useAuthStore()
  const [sessions, setSessions] = useState<SessionRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [revokingAll, setRevokingAll] = useState(false)

  const load = useCallback(async () => {
    try {
      const data = await apiFetch<{ sessions: SessionRow[] }>('/auth/sessions')
      setSessions(data.sessions)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load sessions')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, refreshKey])

  const endSession = async (s: SessionRow) => {
    setBusyId(s.id)
    try {
      await apiFetch(`/auth/sessions/${s.id}`, { method: 'DELETE' })
      if (s.current) {
        toast.success('Signed out')
        await logout()
        return
      }
      toast.success('Signed out on that device')
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not sign out that device')
    } finally {
      setBusyId(null)
    }
  }

  const endOthers = async () => {
    setRevokingAll(true)
    try {
      await apiFetch('/auth/sessions', { method: 'DELETE' })
      toast.success('Signed out on all other devices')
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not sign out other devices')
    } finally {
      setRevokingAll(false)
    }
  }

  const others = sessions?.filter((s) => !s.current).length ?? 0

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Monitor className="size-5 text-indigo-500" />
              Active Sessions
            </CardTitle>
            <CardDescription className="mt-1.5">
              Devices signed in to your account. Signing out a device ends its access immediately.
            </CardDescription>
          </div>
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button variant="outline" size="sm" disabled={revokingAll || others === 0} className="shrink-0">
                {revokingAll ? <Loader2 className="size-4 animate-spin me-2" /> : <LogOut className="size-4 me-2" />}
                Sign out all other devices
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Sign out all other devices?</AlertDialogTitle>
                <AlertDialogDescription>
                  Every other browser, phone or script signed in to your account will be signed out
                  right away and will need your password to get back in. This device stays signed in.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction onClick={endOthers}>Sign out others</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </CardHeader>
      <CardContent aria-live="polite">
        {error ? (
          <Alert variant="destructive">
            <AlertTriangle className="size-4" />
            <AlertDescription className="flex items-center justify-between gap-3">
              {error}
              <Button variant="outline" size="sm" onClick={() => void load()}>
                Retry
              </Button>
            </AlertDescription>
          </Alert>
        ) : sessions === null ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground py-4">
            <Loader2 className="size-4 animate-spin" /> Loading sessions…
          </div>
        ) : sessions.length === 0 ? (
          <p className="text-sm text-muted-foreground py-2">
            No other sessions. Sessions started before this list existed are not shown, but
            &ldquo;Sign out all other devices&rdquo; still ends them.
          </p>
        ) : (
          <ul className="divide-y rounded-md border">
            {sessions.map((s) => {
              const device = describeDevice(s.userAgent)
              const Icon = device.mobile ? Smartphone : Monitor
              return (
                <li key={s.id} className="flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex items-start gap-3 min-w-0">
                    <Icon className="size-5 mt-0.5 shrink-0 text-muted-foreground" aria-hidden />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                        {device.label}
                        {s.current && (
                          <Badge variant="secondary" className="bg-indigo-100 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300">
                            This device
                          </Badge>
                        )}
                        {s.supportAccess && <Badge variant="outline">Support access</Badge>}
                      </div>
                      <p className="text-xs text-muted-foreground truncate">
                        {s.ipAddress || 'Unknown IP'} · Signed in{' '}
                        {formatDistanceToNow(new Date(s.createdAt), { addSuffix: true })} · Last active{' '}
                        {formatDistanceToNow(new Date(s.lastSeenAt), { addSuffix: true })}
                      </p>
                    </div>
                  </div>
                  <Button
                    variant={s.current ? 'outline' : 'ghost'}
                    size="sm"
                    onClick={() => void endSession(s)}
                    disabled={busyId === s.id}
                    aria-label={s.current ? 'Sign out this device' : `Sign out ${device.label}`}
                    className="self-start sm:self-auto"
                  >
                    {busyId === s.id ? <Loader2 className="size-4 animate-spin me-2" /> : <LogOut className="size-4 me-2" />}
                    Sign out
                  </Button>
                </li>
              )
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  )
}

// ── API Keys Tab ───────────────────────────────────────────────────────────
function ApiKeysTab() {
  const [apiKeys, setApiKeys] = useState<ApiKeyItem[]>([])
  const [loading, setLoading] = useState(true)
  const [createOpen, setCreateOpen] = useState(false)
  const [newKeyName, setNewKeyName] = useState('')
  const [creating, setCreating] = useState(false)
  const [createdKey, setCreatedKey] = useState<{ id: string; name: string; key: string } | null>(null)
  const [copied, setCopied] = useState(false)
  const [deleteKey, setDeleteKey] = useState<ApiKeyItem | null>(null)
  const [deleting, setDeleting] = useState(false)

  const loadApiKeys = useCallback(async () => {
    try {
      const data = await apiFetch('/user/api-keys')
      setApiKeys(data.apiKeys || [])
    } catch {
      toast.error('Failed to load API keys')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    loadApiKeys()
  }, [loadApiKeys])

  const handleCreate = async () => {
    if (!newKeyName.trim()) {
      toast.error('Please enter a name for the API key')
      return
    }
    setCreating(true)
    try {
      const data = await apiFetch('/user/api-keys', {
        method: 'POST',
        body: JSON.stringify({ name: newKeyName.trim() }),
      })
      setCreatedKey(data.apiKey)
      setNewKeyName('')
      setCreateOpen(false)
      toast.success('API key created. Copy it now.')
      loadApiKeys()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create API key')
    } finally {
      setCreating(false)
    }
  }

  const handleCopy = async (key: string) => {
    try {
      await navigator.clipboard.writeText(key)
      setCopied(true)
      toast.success('API key copied to clipboard')
      setTimeout(() => setCopied(false), 2000)
    } catch {
      toast.error('Failed to copy to clipboard')
    }
  }

  const handleDelete = async () => {
    if (!deleteKey) return
    setDeleting(true)
    try {
      await apiFetch(`/user/api-keys/${deleteKey.id}`, {
        method: 'DELETE',
      })
      toast.success('API key deleted')
      setDeleteKey(null)
      loadApiKeys()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete API key')
    } finally {
      setDeleting(false)
    }
  }

  const formatDate = (dateStr: string) => {
    return new Date(dateStr).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    })
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="flex items-center gap-2">
                <Key className="size-5 text-indigo-600" />
                API Keys
              </CardTitle>
              <CardDescription className="mt-1.5">
                Manage your API keys for programmatic access to Apsamo Panel.
              </CardDescription>
            </div>
            <Dialog open={createOpen} onOpenChange={(open) => {
              setCreateOpen(open)
              if (!open) setNewKeyName('')
            }}>
              <DialogTrigger asChild>
                <Button className="bg-indigo-600 hover:bg-indigo-700 text-white">
                  <Plus className="size-4 me-2" />
                  Create API Key
                </Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Create New API Key</DialogTitle>
                  <DialogDescription>
                    Give your API key a descriptive name to help you identify it later.
                  </DialogDescription>
                </DialogHeader>
                <div className="space-y-4 py-2">
                  <div className="space-y-2">
                    <Label htmlFor="key-name">Key Name</Label>
                    <Input
                      id="key-name"
                      maxLength={100}
                      value={newKeyName}
                      onChange={(e) => setNewKeyName(e.target.value)}
                      placeholder="e.g., CI/CD Pipeline, Development"
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') handleCreate()
                      }}
                    />
                  </div>
                </div>
                <DialogFooter>
                  <Button variant="outline" onClick={() => setCreateOpen(false)}>
                    Cancel
                  </Button>
                  <Button
                    onClick={handleCreate}
                    disabled={creating || !newKeyName.trim()}
                    className="bg-indigo-600 hover:bg-indigo-700 text-white"
                  >
                    {creating ? <Loader2 className="size-4 animate-spin me-2" /> : <KeyRound className="size-4 me-2" />}
                    Create Key
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          </div>
        </CardHeader>
        <CardContent>
          {/* New key alert */}
          {createdKey && (
            <div
              className="mb-6 rounded-xl border-2 border-indigo-400 bg-indigo-50 p-4 dark:bg-indigo-950/30"
              role="region"
              aria-labelledby="new-api-key-title"
            >
              <div className="flex items-start gap-3">
                <KeyRound className="size-5 shrink-0 text-indigo-600 mt-0.5" aria-hidden />
                <div className="min-w-0 flex-1 space-y-3">
                  <div>
                    <p id="new-api-key-title" className="font-semibold text-indigo-900 dark:text-indigo-200">
                      Your new API key &ldquo;{createdKey.name}&rdquo;
                    </p>
                    <p className="text-sm text-indigo-800 dark:text-indigo-300">
                      Copy it now and store it somewhere safe. For your security it is shown only once.
                    </p>
                  </div>
                  <code className="block w-full rounded-md border bg-background px-3 py-3 text-sm font-mono break-all select-all">
                    {createdKey.key}
                  </code>
                  <div className="flex flex-wrap gap-2">
                    <Button onClick={() => handleCopy(createdKey.key)} className="bg-indigo-600 hover:bg-indigo-700 text-white">
                      {copied ? <CheckCircle2 className="size-4 me-2" /> : <Copy className="size-4 me-2" />}
                      {copied ? 'Copied' : 'Copy key'}
                    </Button>
                    <Button variant="outline" onClick={() => setCreatedKey(null)}>
                      I&apos;ve saved it
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {loading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="size-6 animate-spin text-muted-foreground" />
            </div>
          ) : apiKeys.length === 0 ? (
            <div className="text-center py-12">
              <Key className="size-10 text-muted-foreground mx-auto mb-3" />
              <p className="font-medium text-muted-foreground">No API keys yet</p>
              <p className="text-sm text-muted-foreground mt-1">
                Create an API key to access the Apsamo Panel API programmatically.
              </p>
              <Button
                onClick={() => setCreateOpen(true)}
                className="mt-4 bg-indigo-600 hover:bg-indigo-700 text-white"
              >
                <Plus className="size-4 me-2" />
                Create Your First API Key
              </Button>
            </div>
          ) : (
            <div className="rounded-lg border overflow-hidden">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Name</TableHead>
                    <TableHead>Key</TableHead>
                    <TableHead className="hidden sm:table-cell">Created</TableHead>
                    <TableHead className="hidden md:table-cell">Last Used</TableHead>
                    <TableHead className="w-[80px]">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {apiKeys.map((apiKey) => (
                    <TableRow key={apiKey.id}>
                      <TableCell className="font-medium">{apiKey.name}</TableCell>
                      <TableCell>
                        <code className="text-xs bg-muted px-2 py-1 rounded font-mono">
                          {apiKey.prefix}{'*'.repeat(24)}
                        </code>
                      </TableCell>
                      <TableCell className="hidden sm:table-cell text-sm text-muted-foreground">
                        {formatDate(apiKey.createdAt)}
                      </TableCell>
                      <TableCell className="hidden md:table-cell text-sm text-muted-foreground">
                        {apiKey.lastUsed ? formatDate(apiKey.lastUsed) : 'Never'}
                      </TableCell>
                      <TableCell>
                        <AlertDialog open={deleteKey?.id === apiKey.id} onOpenChange={(open) => {
                          if (!open) setDeleteKey(null)
                        }}>
                          <AlertDialogTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-8 text-muted-foreground hover:text-red-600"
                              onClick={() => setDeleteKey(apiKey)}
                              aria-label={`Delete API key ${apiKey.name}`}
                            >
                              <Trash2 className="size-4" />
                            </Button>
                          </AlertDialogTrigger>
                          <AlertDialogContent>
                            <AlertDialogHeader>
                              <AlertDialogTitle>Delete API Key</AlertDialogTitle>
                              <AlertDialogDescription>
                                Are you sure you want to delete the API key &quot;{deleteKey?.name}&quot;?
                                Any applications using this key will lose access immediately.
                                This action cannot be undone.
                              </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                              <AlertDialogCancel>Cancel</AlertDialogCancel>
                              <AlertDialogAction
                                onClick={handleDelete}
                                disabled={deleting}
                                className="bg-red-600 hover:bg-red-700 text-white"
                              >
                                {deleting ? <Loader2 className="size-4 animate-spin me-2" /> : null}
                                Delete Key
                              </AlertDialogAction>
                            </AlertDialogFooter>
                          </AlertDialogContent>
                        </AlertDialog>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

// ── Notifications Tab ──────────────────────────────────────────────────────
type PrefKey =
  | 'deploymentInApp'
  | 'deploymentEmail'
  | 'domainInApp'
  | 'billingInApp'
  | 'monitoringInApp'
  | 'monitoringEmail'
  | 'teamInApp'
type NotificationPrefs = Record<PrefKey, boolean>

const NOTIFICATION_ROWS: {
  title: string
  description: string
  icon: React.ElementType
  inApp: PrefKey
  email: PrefKey | null
  emailNote?: string
}[] = [
  {
    title: 'Websites & deployments',
    description: 'Deployments, backups, migrations and staging.',
    icon: Server,
    inApp: 'deploymentInApp',
    email: 'deploymentEmail',
    emailNote: 'Email when a deployment fails.',
  },
  {
    title: 'Uptime monitoring',
    description: 'A site you monitor goes down or comes back up.',
    icon: Monitor,
    inApp: 'monitoringInApp',
    email: 'monitoringEmail',
  },
  {
    title: 'Domains',
    description: 'Registrations, renewals, DNS and connected domains.',
    icon: Globe,
    inApp: 'domainInApp',
    email: null,
    emailNote: 'Registration and renewal receipts are always emailed.',
  },
  {
    title: 'Billing',
    description: 'Invoices, payments and plan changes.',
    icon: CreditCard,
    inApp: 'billingInApp',
    email: null,
    emailNote: 'Payment receipts, failed payments and suspension warnings are always emailed.',
  },
  {
    title: 'Teams',
    description: 'Invitations, role changes and members joining.',
    icon: User,
    inApp: 'teamInApp',
    email: null,
    emailNote: 'Invitations are always emailed to the invited address.',
  },
]

function NotificationsTab() {
  const [prefs, setPrefs] = useState<NotificationPrefs | null>(null)
  const [saved, setSaved] = useState<NotificationPrefs | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    setError(null)
    try {
      const d = await apiFetch<{ notifications: NotificationPrefs }>('/user/preferences')
      setPrefs(d.notifications)
      setSaved(d.notifications)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load your preferences')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const dirty = !!prefs && !!saved && (Object.keys(prefs) as PrefKey[]).some((k) => prefs[k] !== saved[k])

  const handleSave = async () => {
    if (!prefs) return
    setSaving(true)
    try {
      const d = await apiFetch<{ notifications: NotificationPrefs }>('/user/preferences', {
        method: 'PUT',
        body: JSON.stringify({ notifications: prefs }),
      })
      setPrefs(d.notifications)
      setSaved(d.notifications)
      toast.success('Notification preferences saved')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save preferences')
    } finally {
      setSaving(false)
    }
  }

  const toggle = (k: PrefKey) => setPrefs((p) => (p ? { ...p, [k]: !p[k] } : p))

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Bell className="size-5 text-indigo-600" />
            Notification Preferences
          </CardTitle>
          <CardDescription>Choose which notifications you get in the panel and by email. Saved to your account.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-1">
          {error ? (
            <Alert variant="destructive">
              <AlertTriangle className="size-4" />
              <AlertDescription className="flex items-center justify-between gap-3">
                {error}
                <Button variant="outline" size="sm" onClick={() => void load()}>Retry</Button>
              </AlertDescription>
            </Alert>
          ) : !prefs ? (
            <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground" role="status">
              <Loader2 className="size-4 animate-spin" /> Loading preferences…
            </div>
          ) : (
            <>
              {NOTIFICATION_ROWS.map((row, index) => {
                const Icon = row.icon
                const inAppId = `pref-${row.inApp}`
                const emailId = row.email ? `pref-${row.email}` : null
                return (
                  <div key={row.inApp}>
                    <div className="flex flex-col gap-3 py-4 sm:flex-row sm:items-start sm:justify-between">
                      <div className="flex items-start gap-3">
                        <div className="size-9 rounded-lg bg-indigo-50 dark:bg-indigo-950/40 flex items-center justify-center shrink-0 mt-0.5" aria-hidden>
                          <Icon className="size-4 text-indigo-600" />
                        </div>
                        <div>
                          <p className="text-sm font-medium">{row.title}</p>
                          <p className="text-xs text-muted-foreground mt-0.5">{row.description}</p>
                          {row.emailNote && <p className="text-xs text-muted-foreground mt-0.5">{row.emailNote}</p>}
                        </div>
                      </div>
                      <div className="flex items-center gap-5 ps-12 sm:ps-0 shrink-0">
                        <div className="flex items-center gap-2">
                          <Switch
                            id={inAppId}
                            checked={prefs[row.inApp]}
                            onCheckedChange={() => toggle(row.inApp)}
                            aria-label={`${row.title}: in-app notifications`}
                          />
                          <Label htmlFor={inAppId} className="text-xs font-normal">In panel</Label>
                        </div>
                        {row.email && emailId && (
                          <div className="flex items-center gap-2">
                            <Switch
                              id={emailId}
                              checked={prefs[row.email]}
                              onCheckedChange={() => toggle(row.email as PrefKey)}
                              aria-label={`${row.title}: email`}
                            />
                            <Label htmlFor={emailId} className="text-xs font-normal">Email</Label>
                          </div>
                        )}
                      </div>
                    </div>
                    {index < NOTIFICATION_ROWS.length - 1 && <Separator />}
                  </div>
                )
              })}

              <Separator />
              <div className="flex items-start gap-3 py-4">
                <div className="size-9 rounded-lg bg-indigo-50 dark:bg-indigo-950/40 flex items-center justify-center shrink-0 mt-0.5" aria-hidden>
                  <Shield className="size-4 text-indigo-600" />
                </div>
                <div>
                  <p className="text-sm font-medium">Security alerts <Badge variant="outline" className="ms-1 text-[10px]">Always on</Badge></p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Password, email address and two-factor changes are always sent, in the panel and by email, so you
                    find out quickly if someone else is in your account. They cannot be turned off.
                  </p>
                </div>
              </div>

              <div className="flex justify-end pt-2">
                <Button onClick={handleSave} disabled={saving || !dirty} className="bg-indigo-600 hover:bg-indigo-700 text-white">
                  {saving ? <Loader2 className="size-4 animate-spin me-2" /> : <Save className="size-4 me-2" />}
                  Save Preferences
                </Button>
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

// ── Main Settings Panel ────────────────────────────────────────────────────
const SETTINGS_TABS = [
  { value: 'profile', label: 'Profile', icon: User },
  { value: 'security', label: 'Security', icon: Shield },
  { value: 'api-keys', label: 'API Keys', icon: Key },
  { value: 'notifications', label: 'Notifications', icon: Bell },
  { value: 'audit-logs', label: 'Audit Logs', icon: History },
] as const

export default function SettingsPanel() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Settings</h1>
        <p className="text-muted-foreground mt-1">Manage your account, security, and preferences.</p>
      </div>

      <Tabs defaultValue="profile" className="space-y-6">
        {/* On a phone the tab strip scrolls sideways; labels stay visible. */}
        <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
          <TabsList className="w-max" aria-label="Settings sections">
            {SETTINGS_TABS.map((tab) => {
              const Icon = tab.icon
              return (
                <TabsTrigger key={tab.value} value={tab.value} className="gap-1.5 px-3">
                  <Icon className="size-3.5" aria-hidden />
                  <span>{tab.label}</span>
                </TabsTrigger>
              )
            })}
          </TabsList>
        </div>

        <TabsContent value="profile">
          <ProfileTab />
        </TabsContent>
        <TabsContent value="security">
          <SecurityTab />
        </TabsContent>
        <TabsContent value="api-keys">
          <ApiKeysTab />
        </TabsContent>
        <TabsContent value="notifications">
          <NotificationsTab />
        </TabsContent>
        <TabsContent value="audit-logs">
          <AuditLogPanel />
        </TabsContent>
      </Tabs>
    </div>
  )
}
