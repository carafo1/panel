'use client'

/**
 * Support attachments in the browser: the file picker used by the new-ticket
 * form and the reply box, the list shown under a message, and the multipart
 * POST. The server re-checks every rule (lib/support-attachments); the
 * checks here only save a customer from uploading a file that will be refused.
 */
import { useRef } from 'react'
import { FileArchive, FileText, Paperclip, X } from 'lucide-react'
import { toast } from 'sonner'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { ApiRequestError } from '@/store/auth-store'
import {
  ALLOWED_ATTACHMENT_EXTENSIONS,
  ATTACHMENT_ACCEPT,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENTS_PER_MESSAGE,
} from '@/lib/support-attachment-limits'

export interface TicketAttachment {
  id: string
  filename: string
  mimeType: string
  sizeBytes: number
  isImage: boolean
  url: string
}

const MAX_MB = Math.round(ATTACHMENT_MAX_BYTES / 1024 / 1024)

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** POST fields + files as multipart/form-data (JSON when there are no files). */
export async function postSupport<T>(path: string, fields: Record<string, string | boolean | undefined>, files: File[]): Promise<T> {
  let init: RequestInit
  if (files.length) {
    const form = new FormData()
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) form.append(k, String(v))
    for (const f of files) form.append('files', f, f.name)
    // No Content-Type: the browser sets the multipart boundary.
    init = { method: 'POST', body: form }
  } else {
    init = { method: 'POST', body: JSON.stringify(fields), headers: { 'Content-Type': 'application/json' } }
  }
  const res = await fetch(`/api${path}`, { ...init, credentials: 'same-origin' })
  if (!res.ok) throw new ApiRequestError(res.status, await res.json().catch(() => ({ error: 'Request failed' })))
  return res.json() as Promise<T>
}

export function AttachmentPicker({
  id,
  files,
  onChange,
  disabled,
}: {
  id: string
  files: File[]
  onChange: (files: File[]) => void
  disabled?: boolean
}) {
  const t = useTranslations('support.attachments')
  const input = useRef<HTMLInputElement>(null)

  const add = (picked: FileList | null) => {
    if (!picked?.length) return
    const next = [...files]
    for (const f of Array.from(picked)) {
      const ext = f.name.includes('.') ? f.name.split('.').pop()!.toLowerCase() : ''
      if (!(ALLOWED_ATTACHMENT_EXTENSIONS as readonly string[]).includes(ext)) {
        toast.error(t('badType', { name: f.name }))
        continue
      }
      if (f.size > ATTACHMENT_MAX_BYTES) {
        toast.error(t('tooLarge', { name: f.name, size: MAX_MB }))
        continue
      }
      if (next.length >= ATTACHMENTS_PER_MESSAGE) {
        toast.error(t('tooMany', { count: ATTACHMENTS_PER_MESSAGE }))
        break
      }
      next.push(f)
    }
    onChange(next)
    if (input.current) input.current.value = ''
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={input}
          id={id}
          type="file"
          multiple
          accept={ATTACHMENT_ACCEPT}
          className="sr-only"
          tabIndex={-1}
          aria-hidden
          onChange={(e) => add(e.target.files)}
          data-testid="support-attachment-input"
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || files.length >= ATTACHMENTS_PER_MESSAGE}
          onClick={() => input.current?.click()}
        >
          <Paperclip className="me-1.5 size-3.5" aria-hidden /> {t('attach')}
        </Button>
        <span className="text-xs text-muted-foreground">{t('hint', { count: ATTACHMENTS_PER_MESSAGE, size: MAX_MB })}</span>
      </div>
      {files.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label={t('label')}>
          {files.map((f, i) => (
            <li key={`${f.name}-${i}`} className="flex max-w-full items-center gap-1.5 rounded-md border bg-muted/40 py-1 ps-2 pe-1 text-xs">
              <span className="max-w-48 truncate" title={f.name}>
                {f.name}
              </span>
              <span className="shrink-0 tabular-nums text-muted-foreground">{formatSize(f.size)}</span>
              <button
                type="button"
                className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => onChange(files.filter((_, j) => j !== i))}
                aria-label={t('remove', { name: f.name })}
                disabled={disabled}
              >
                <X className="size-3.5" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** Files under a message. Images show as thumbnails through the checked route. */
export function AttachmentList({ attachments, onAccent }: { attachments: TicketAttachment[]; onAccent?: boolean }) {
  const t = useTranslations('support.attachments')
  if (!attachments?.length) return null
  const chip = onAccent
    ? 'border-white/30 bg-white/10 text-white hover:bg-white/20'
    : 'border-border bg-background/60 text-foreground hover:bg-background'
  return (
    <ul className="mt-2 flex flex-wrap gap-2" aria-label={t('label')}>
      {attachments.map((a) => (
        <li key={a.id}>
          <a
            href={a.url}
            download={a.filename}
            title={t('download', { name: a.filename })}
            aria-label={t('download', { name: a.filename })}
            className={`flex max-w-[14rem] items-center gap-2 rounded-lg border p-1.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${chip}`}
          >
            {a.isImage ? (
              <img src={a.url} alt="" loading="lazy" className="size-12 shrink-0 rounded object-cover" />
            ) : (
              <span className="flex size-8 shrink-0 items-center justify-center rounded bg-muted/60 text-muted-foreground">
                {a.mimeType === 'application/zip' ? <FileArchive className="size-4" aria-hidden /> : <FileText className="size-4" aria-hidden />}
              </span>
            )}
            <span className="min-w-0">
              <span className="block truncate font-medium">{a.filename}</span>
              <span className={`block tabular-nums ${onAccent ? 'text-white/75' : 'text-muted-foreground'}`}>{formatSize(a.sizeBytes)}</span>
            </span>
          </a>
        </li>
      ))}
    </ul>
  )
}
