/**
 * Support attachment limits, shared by the server (lib/support-attachments,
 * which enforces them) and the browser (which only pre-checks them so a
 * customer hears about a too-large file before uploading it).
 */
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024
export const ATTACHMENTS_PER_MESSAGE = 5
export const ALLOWED_ATTACHMENT_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'pdf', 'txt', 'log', 'zip'] as const
/** For <input type="file" accept>. */
export const ATTACHMENT_ACCEPT = ALLOWED_ATTACHMENT_EXTENSIONS.map((e) => `.${e}`).join(',')
