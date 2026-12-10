import { eq, inArray } from 'drizzle-orm';
import { db } from '@/db';
import { emailCampaignRecipients, emailUnsubscribes } from '@/db/schema';
import { isUnsubscribeId, normalizeEmail } from './unsubscribe-links';

export * from './unsubscribe-links';

// Marketing email opt-out.
// - Every campaign email carries a footer link and the RFC 8058 one-click
//   List-Unsubscribe headers that Gmail and Yahoo require from bulk senders.
// - The link is keyed by the campaign recipient row id (a random UUID), so it
//   needs no secret and cannot be guessed for another person.
// - An opt-out is stored by email address and every later campaign skips it.
//   Transactional account and listing notices are not affected.

/** Returns the lower-cased emails, out of the given ones, that opted out. */
export async function getUnsubscribedEmails(emails: string[]): Promise<Set<string>> {
  const normalized = Array.from(new Set(emails.map(normalizeEmail).filter(Boolean)));
  if (normalized.length === 0) return new Set();
  const rows = await db
    .select({ email: emailUnsubscribes.email })
    .from(emailUnsubscribes)
    .where(inArray(emailUnsubscribes.email, normalized));
  return new Set(rows.map((row) => row.email));
}

export async function findUnsubscribeRecipient(recipientId: string) {
  if (!isUnsubscribeId(recipientId)) return null;
  const recipient = await db.query.emailCampaignRecipients.findFirst({
    where: eq(emailCampaignRecipients.id, recipientId),
    columns: { id: true, email: true, userId: true },
  });
  if (!recipient) return null;
  const existing = await db.query.emailUnsubscribes.findFirst({
    where: eq(emailUnsubscribes.email, normalizeEmail(recipient.email)),
    columns: { email: true },
  });
  return { ...recipient, unsubscribed: Boolean(existing) };
}

/** Records the opt-out for the email this campaign message went to. Safe to repeat. */
export async function unsubscribeRecipient(recipientId: string): Promise<boolean> {
  const recipient = await findUnsubscribeRecipient(recipientId);
  if (!recipient) return false;
  await db
    .insert(emailUnsubscribes)
    .values({
      email: normalizeEmail(recipient.email),
      userId: recipient.userId,
      campaignRecipientId: recipient.id,
    })
    .onConflictDoNothing({ target: emailUnsubscribes.email });
  return true;
}
