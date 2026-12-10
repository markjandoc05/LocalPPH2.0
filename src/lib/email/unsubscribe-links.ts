import { SITE_URL } from '@/lib/seo/metadata';

// Pure helpers for marketing-email unsubscribe links (no database access).

export const SUPPORT_EMAIL = 'support@localpages.ph';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUnsubscribeId = (value: string) => UUID_PATTERN.test(value);

export const normalizeEmail = (email: string) => email.trim().toLowerCase();

export const getUnsubscribePageUrl = (recipientId: string) => `${SITE_URL}/unsubscribe/${recipientId}`;

export const getOneClickUnsubscribeUrl = (recipientId: string) => `${SITE_URL}/api/email/unsubscribe/${recipientId}`;

export const getUnsubscribeHeaders = (recipientId: string): Record<string, string> => ({
  'List-Unsubscribe': `<${getOneClickUnsubscribeUrl(recipientId)}>, <mailto:${SUPPORT_EMAIL}?subject=unsubscribe>`,
  'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
});

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');

const FOOTER_REASON = 'You are receiving this email because you have an account on LocalPages.ph.';

export const getMarketingFooterText = (recipientId: string) =>
  [
    '',
    '--',
    FOOTER_REASON,
    `To stop receiving these emails, unsubscribe here: ${getUnsubscribePageUrl(recipientId)}`,
    `LocalPages.ph · ${SUPPORT_EMAIL} · Privacy Policy: ${SITE_URL}/privacy`,
  ].join('\n');

export const getMarketingFooterHtml = (recipientId: string) =>
  [
    '<div style="margin-top:32px;padding-top:16px;border-top:1px solid #e5e7eb;font-family:Arial,sans-serif;font-size:12px;line-height:1.5;color:#6b7280;max-width:640px;">',
    `<p style="margin:0 0 6px;">${escapeHtml(FOOTER_REASON)}</p>`,
    `<p style="margin:0 0 6px;"><a href="${escapeHtml(getUnsubscribePageUrl(recipientId))}" style="color:#6b7280;text-decoration:underline;">Unsubscribe</a> from LocalPages.ph marketing emails.</p>`,
    `<p style="margin:0;">LocalPages.ph · <a href="mailto:${SUPPORT_EMAIL}" style="color:#6b7280;">${SUPPORT_EMAIL}</a> · <a href="${SITE_URL}/privacy" style="color:#6b7280;">Privacy Policy</a></p>`,
    '</div>',
  ].join('');

/** Masks an address for display on the public unsubscribe page: ju***@gmail.com */
export const maskEmail = (email: string) => {
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  return `${local.slice(0, 2)}***@${domain}`;
};
