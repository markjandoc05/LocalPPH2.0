import { toBusinessInquirySender } from './business-inquiry-sender';
import { BusinessDraftCreationError, getBusinessDraftReplay } from './business-draft';
import { DataProvider } from "./types";
import { db } from "../../db/index";
import { 
  users, 
  businesses, 
  categories, 
  subcategories, 
  regions, 
  provinces, 
  cities, 
  barangays,
  supportTickets,
  businessPhotos,
  businessProfileViews,
  siteSettings,
  backupSnapshots,
  backupSchedules,
  listingRevisionReminders,
} from "../../db/schema";
import { eq, and, or, ilike, sql, desc, asc, inArray, notInArray } from "drizzle-orm";
import { BusinessListing } from "@/types/business";
import { formatAppDateTime } from "@/lib/time";
import { formatBusinessRow, formatPublicBusinessRow } from "./public-business-payload";
import {
  getCategorySlugsForSearch,
  legacyCategorySlugs,
} from "./seed/categories";
import {
  notifyAdminsOfUpgradeRequest,
  notifyAdminsOfSubmittedListing,
  notifyBusinessOwnerOfInquiry,
  notifyInquirySenderOfReply,
  notifyUserOfAccountUpgrade,
  notifyUserOfApprovedListing,
  notifyUserOfListingRevision,
  notifyUserOfListingModeration,
  notifyUserOfListingRevisionReminder,
} from "@/lib/email/notifications";
import { getRevisionReminderRetryAt } from '@/lib/listing-revision-reminders';
import { ListingPolicyError, LISTING_POLICY_VERSION, assertOwnerCanEditListing, assertPolicyAcknowledgement, canReviewListing, getOwnerModerationMessage, readModerationMetadata, requirePolicyRequestId, serializeModerationMetadata, validateModerationRequest } from '@/lib/listing-policy';

const legacySupportTicketColumns = { id: true, userId: true, category: true, subject: true, message: true, status: true, adminResponse: true, respondedById: true, respondedAt: true, createdAt: true, updatedAt: true } as const;

const businessInquiryCategory = 'BUSINESS_INQUIRY';
const businessInquiryPrefix = 'LOCALPAGES_BUSINESS_INQUIRY::';
const businessInquiryThreadPrefix = 'LOCALPAGES_INQUIRY_THREAD::';

const parseBusinessInquiryMessage = (message?: string | null) => {
  if (!message?.startsWith(businessInquiryPrefix)) return null;

  try {
    return JSON.parse(message.slice(businessInquiryPrefix.length));
  } catch (error) {
    console.error("Error parsing business inquiry metadata:", error);
    return null;
  }
};

const parseBusinessInquiryThread = (response?: string | null) => {
  if (!response) return [];
  if (!response.startsWith(businessInquiryThreadPrefix)) {
    return [{
      id: 'legacy-owner-response',
      sender: 'owner',
      body: response,
      createdAt: null,
    }];
  }

  try {
    const parsed = JSON.parse(response.slice(businessInquiryThreadPrefix.length));
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    console.error("Error parsing business inquiry thread:", error);
    return [];
  }
};

const serializeBusinessInquiryThread = (messages: any[]) =>
  `${businessInquiryThreadPrefix}${JSON.stringify(messages)}`;

const getUserDisplayName = (user?: any | null) => {
  if (!user) return '';
  return user.displayName || [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email || '';
};

const toEmailRecipient = (user?: any | null) => ({
  email: user?.email || null,
  name: getUserDisplayName(user) || null,
});

const getAdminEmailRecipients = async () => {
  const admins = await db.query.users.findMany({
    where: and(
      inArray(users.role, ['ADMIN', 'MODERATOR']),
      eq(users.accountStatus, 'ACTIVE'),
    ),
  });

  return admins.map(toEmailRecipient).filter((recipient) => recipient.email);
};

const sendNotificationSafely = async (sender: () => Promise<unknown>) => {
  try {
    const result = await sender();
    if (
      result &&
      typeof result === 'object' &&
      'sent' in result &&
      (result as { sent?: boolean }).sent === false
    ) {
      console.warn('Email notification was not sent:', result);
    }
    return result;
  } catch (error) {
    console.error('Email notification hook failed:', error);
    return {
      sent: false,
      reason: 'notification_hook_failed',
      message: error instanceof Error ? error.message : String(error || 'Email notification failed.'),
    };
  }
};

const getBusinessInquiryTime = (value?: string | Date | null) => {
  if (!value) return 0;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : 0;
};

const formatBusinessInquiry = (ticket: any) => {
  if (!ticket) return null;
  const details = parseBusinessInquiryMessage(ticket.message);
  if (!details) return null;
  const sender = toBusinessInquirySender(ticket.user);
  const threadMessages = parseBusinessInquiryThread(ticket.adminResponse);
  const initialMessage = {
    id: `${ticket.id}-initial`,
    sender: 'user',
    body: details.message || '',
    createdAt: ticket.createdAt,
  };
  const visibleMessages = [initialMessage, ...threadMessages].filter((message) =>
    message.sender === 'user' || message.sender === 'owner'
  );
  const latestMessageTime = Math.max(...visibleMessages.map((message) => getBusinessInquiryTime(message.createdAt)));
  const latestSenderDeleteTime = Math.max(
    0,
    ...threadMessages
      .filter((message) => message.type === 'inbox_deleted' && message.side === 'sender')
      .map((message) => getBusinessInquiryTime(message.createdAt))
  );
  const latestOwnerDeleteTime = Math.max(
    0,
    ...threadMessages
      .filter((message) => message.type === 'inbox_deleted' && message.side === 'owner')
      .map((message) => getBusinessInquiryTime(message.createdAt))
  );
  const latestSenderReadTime = Math.max(
    0,
    ...threadMessages
      .filter((message) => message.type === 'inbox_read' && message.side === 'sender')
      .map((message) => getBusinessInquiryTime(message.createdAt))
  );
  const latestOwnerReadTime = Math.max(
    0,
    ...threadMessages
      .filter((message) => message.type === 'inbox_read' && message.side === 'owner')
      .map((message) => getBusinessInquiryTime(message.createdAt))
  );
  const latestSenderMessageTime = Math.max(
    0,
    ...visibleMessages
      .filter((message) => message.sender === 'user')
      .map((message) => getBusinessInquiryTime(message.createdAt))
  );
  const latestOwnerMessageTime = Math.max(
    0,
    ...visibleMessages
      .filter((message) => message.sender === 'owner')
      .map((message) => getBusinessInquiryTime(message.createdAt))
  );

  return {
    id: ticket.id,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    businessId: details.businessId,
    businessName: details.businessName,
    businessSlug: details.businessSlug,
    ownerId: details.ownerId,
    subject: details.subject || ticket.subject || 'Business inquiry',
    senderName: details.senderName || sender?.displayName || '',
    senderEmail: details.senderEmail || sender?.email || '',
    senderContactNumber: details.senderContactNumber || '',
    message: details.message || '',
    response: ticket.adminResponse || '',
    respondedAt: ticket.respondedAt,
    messages: visibleMessages,
    deletedForSender: latestSenderDeleteTime >= latestMessageTime,
    deletedForOwner: latestOwnerDeleteTime >= latestMessageTime,
    unreadForSender: latestOwnerMessageTime > latestSenderReadTime,
    unreadForOwner: latestSenderMessageTime > latestOwnerReadTime,
    sender,
  };
};

const allowedBusinessWriteColumns = [
  'id', 'ownerId', 'categoryId', 'subcategoryId', 'regionId', 'provinceId', 'cityId', 'barangayId',
  'name', 'slug', 'description', 'addressLine1', 'zipCode',
  'contactPhone', 'contactMobile', 'contactEmail',
  'websiteUrl', 'googleMapsUrl', 'businessHours', 'products', 'services',
  'paymentMethods', 'parkingAvailability', 'deliveryAvailability', 'accessibilityOptions',
  'logoUrl', 'coverUrl', 'gallery', 'documents',
  'facebookUrl', 'instagramUrl', 'linkedinUrl', 'tiktokUrl', 'shopeeUrl', 'lazadaUrl',
  'keywords'
];

const nullableUuidColumns = new Set(['subcategoryId', 'barangayId']);

const prepareBusinessWriteData = (data: any) => {
  const prepared: any = {};

  for (const key of allowedBusinessWriteColumns) {
    if (!(key in data)) continue;

    if (nullableUuidColumns.has(key) && data[key] === '') {
      prepared[key] = null;
    } else {
      prepared[key] = data[key];
    }
  }

  if (prepared.documents !== undefined) {
    prepared.documents = prepared.documents ? (typeof prepared.documents === 'string' ? prepared.documents : JSON.stringify(prepared.documents)) : null;
  }
  if (prepared.gallery !== undefined) {
    prepared.gallery = prepared.gallery ? (typeof prepared.gallery === 'string' ? prepared.gallery : JSON.stringify(prepared.gallery)) : null;
  }

  return prepared;
};

const isMissingSupportTicketsTableError = (error: any) => {
  const message = String(error?.message || error || '').toLowerCase();
  return message.includes('support_tickets') && (
    message.includes('does not exist') ||
    message.includes('relation') ||
    message.includes('failed query')
  );
};

const BACKUP_SCOPE_OPTIONS = ['ALL', 'USERS', 'BUSINESSES', 'DIRECTORY', 'SUPPORT', 'SETTINGS'] as const;
type BackupScope = typeof BACKUP_SCOPE_OPTIONS[number];

const backupGroups: Record<Exclude<BackupScope, 'ALL'>, { key: string; table: any; conflictTarget: any; dateFields: string[] }[]> = {
  USERS: [
    { key: 'users', table: users, conflictTarget: users.id, dateFields: ['lastLoginAt', 'createdAt', 'updatedAt'] },
  ],
  BUSINESSES: [
    { key: 'businesses', table: businesses, conflictTarget: businesses.id, dateFields: ['createdAt', 'updatedAt'] },
    { key: 'businessPhotos', table: businessPhotos, conflictTarget: businessPhotos.id, dateFields: ['uploadedAt'] },
    { key: 'businessProfileViews', table: businessProfileViews, conflictTarget: businessProfileViews.id, dateFields: ['firstViewedAt', 'lastViewedAt'] },
    { key: 'listingRevisionReminders', table: listingRevisionReminders, conflictTarget: listingRevisionReminders.id, dateFields: ['sentAt', 'createdAt'] },
  ],
  DIRECTORY: [
    { key: 'categories', table: categories, conflictTarget: categories.id, dateFields: [] },
    { key: 'subcategories', table: subcategories, conflictTarget: subcategories.id, dateFields: [] },
    { key: 'regions', table: regions, conflictTarget: regions.id, dateFields: [] },
    { key: 'provinces', table: provinces, conflictTarget: provinces.id, dateFields: [] },
    { key: 'cities', table: cities, conflictTarget: cities.id, dateFields: [] },
    { key: 'barangays', table: barangays, conflictTarget: barangays.id, dateFields: [] },
  ],
  SUPPORT: [
    { key: 'supportTickets', table: supportTickets, conflictTarget: supportTickets.id, dateFields: ['respondedAt', 'createdAt', 'updatedAt'] },
  ],
  SETTINGS: [
    { key: 'siteSettings', table: siteSettings, conflictTarget: siteSettings.key, dateFields: ['updatedAt'] },
  ],
};

const normalizeBackupScope = (scope?: string[]) => {
  const selected = (scope && scope.length > 0 ? scope : ['ALL'])
    .map((item) => String(item).toUpperCase())
    .filter((item): item is BackupScope => BACKUP_SCOPE_OPTIONS.includes(item as BackupScope));

  if (selected.length === 0 || selected.includes('ALL')) {
    return ['USERS', 'DIRECTORY', 'BUSINESSES', 'SUPPORT', 'SETTINGS'] as Exclude<BackupScope, 'ALL'>[];
  }

  return Array.from(new Set(selected)) as Exclude<BackupScope, 'ALL'>[];
};

const parseJsonArray = (value: string | null | undefined) => {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const isMissingBackupTablesError = (error: any) => {
  const raw = `${error?.message || ''} ${error?.cause?.message || ''} ${error?.query || ''} ${error || ''}`;
  const message = raw.toLowerCase();
  return (message.includes('backup_snapshots') || message.includes('backupsnapshots') || message.includes('backup_schedules') || message.includes('backupschedules') || message.includes('backup snapshots') || message.includes('backup schedules')) && (
    message.includes('does not exist') ||
    message.includes('relation') ||
    message.includes('failed query')
  );
};

const backupSetupErrorMessage = "Backup setup is not complete yet. Please apply the backup recovery database migration.";

const collectBackupPayload = async (scope: Exclude<BackupScope, 'ALL'>[]) => {
  const payload: Record<string, any[]> = {};
  let recordCount = 0;

  for (const scopeItem of scope) {
    for (const item of backupGroups[scopeItem]) {
      const rows = await db.select().from(item.table);
      payload[item.key] = rows;
      recordCount += rows.length;
    }
  }

  return { payload, recordCount };
};

const reviveDateFields = (row: any, fields: string[]) => {
  const next = { ...row };
  for (const field of fields) {
    if (next[field]) {
      next[field] = new Date(next[field]);
    }
  }
  return next;
};

const restoreRows = async (tx: any, item: { table: any; conflictTarget: any; dateFields: string[] }, rows: any[]) => {
  if (!Array.isArray(rows) || rows.length === 0) return 0;

  let restored = 0;
  for (const row of rows) {
    const values = reviveDateFields(row, item.dateFields);
    const setValues = { ...values };
    delete setValues.id;
    delete setValues.key;

    await tx.insert(item.table)
      .values(values)
      .onConflictDoUpdate({
        target: item.conflictTarget,
        set: setValues,
      });
    restored += 1;
  }

  return restored;
};

const calculateNextBackupRun = (frequency: string, timeOfDay: string, fromDate = new Date()) => {
  const [hourRaw, minuteRaw] = String(timeOfDay || '02:00').split(':');
  const hour = Number(hourRaw) || 2;
  const minute = Number(minuteRaw) || 0;
  const next = new Date(fromDate);
  next.setHours(hour, minute, 0, 0);

  if (next <= fromDate) {
    if (frequency === 'DAILY') {
      next.setDate(next.getDate() + 1);
    } else if (frequency === 'MONTHLY') {
      next.setMonth(next.getMonth() + 1);
    } else {
      next.setDate(next.getDate() + 7);
    }
  }

  return next;
};

const mapBackupSnapshot = (snapshot: any) => ({
  ...snapshot,
  scope: parseJsonArray(snapshot.scope),
  createdAt: snapshot.createdAt instanceof Date ? snapshot.createdAt.toISOString() : snapshot.createdAt,
  updatedAt: snapshot.updatedAt instanceof Date ? snapshot.updatedAt.toISOString() : snapshot.updatedAt,
  restoredAt: snapshot.restoredAt instanceof Date ? snapshot.restoredAt.toISOString() : snapshot.restoredAt,
});

const mapBackupSchedule = (schedule: any) => schedule ? {
  ...schedule,
  scope: parseJsonArray(schedule.scope),
  lastRunAt: schedule.lastRunAt instanceof Date ? schedule.lastRunAt.toISOString() : schedule.lastRunAt,
  nextRunAt: schedule.nextRunAt instanceof Date ? schedule.nextRunAt.toISOString() : schedule.nextRunAt,
  updatedAt: schedule.updatedAt instanceof Date ? schedule.updatedAt.toISOString() : schedule.updatedAt,
} : {
  id: 'default',
  enabled: false,
  frequency: 'WEEKLY',
  scope: ['ALL'],
  timeOfDay: '02:00',
  lastRunAt: null,
  nextRunAt: null,
};

export const databaseProvider: DataProvider = {
  async createUser(variables) {
    const res = await db.insert(users)
      .values({
        id: variables.id,
        email: variables.email,
        displayName: variables.displayName,
        photoUrl: variables.photoUrl,
        role: variables.role as any,
        emailVerified: Boolean(variables.emailVerified),
      })
      .onConflictDoUpdate({
        target: users.id,
        set: {
          email: variables.email,
          displayName: variables.displayName,
          photoUrl: variables.photoUrl,
          emailVerified: Boolean(variables.emailVerified),
          updatedAt: new Date(),
        }
      })
      .returning({ id: users.id });
    
    return { data: { user_insert: res[0].id } };
  },

  async getUserById(variables) {
    const res = await db.query.users.findFirst({
      where: eq(users.id, variables.id),
    });
    return { data: { user: res || null } };
  },

  async updateUser(variables) {
    try {
      const data = variables.data;
      const setFields: any = {
        updatedAt: new Date(),
      };
      
      const allowedFields = [
        'firstName', 'lastName', 'displayName', 'photoUrl', 'mobileNumber',
        'telephoneNumber', 'dateOfBirth', 'gender', 'addressLine1',
        'addressLine2', 'barangay', 'city', 'province', 'region',
        'zipCode', 'country', 'emailVerified'
      ];
      
      for (const field of allowedFields) {
        if (field in data) {
          setFields[field] = data[field];
        }
      }

      // Do not log setFields: it contains personal details (name, phone, email).
      const res = await db.update(users)
        .set(setFields)
        .where(eq(users.id, variables.id))
        .returning({ id: users.id });
      
      return {
        data: { user_update: res[0]?.id || variables.id },
      };
    } catch (error) {
      console.error("Database update error:", error);
      throw error;
    }
  },

  async updateUserAccountStatus(variables) {
    const allowedStatuses = ['ACTIVE', 'BANNED', 'DELETED'];
    const nextStatus = String(variables.accountStatus || '').toUpperCase();

    if (!allowedStatuses.includes(nextStatus)) {
      throw new Error("Invalid account status.");
    }

    const res = await db.update(users)
      .set({
        accountStatus: nextStatus,
        updatedAt: new Date(),
      })
      .where(eq(users.id, variables.id))
      .returning({ id: users.id });

    return {
      data: { user_update: res[0]?.id || variables.id },
    };
  },

  async updateUserRole(variables) {
    const nextRole = String(variables.role || '').toUpperCase();

    if (nextRole !== 'BUSINESS') {
      throw new Error("Only Business account upgrades are supported from User Management.");
    }

    const res = await db.update(users)
      .set({
        role: nextRole,
        updatedAt: new Date(),
      })
      .where(eq(users.id, variables.id))
      .returning({
        id: users.id,
        email: users.email,
        displayName: users.displayName,
        firstName: users.firstName,
        lastName: users.lastName,
      });

    let upgradeEmailNotification: unknown = null;

    if (res[0]?.id && nextRole === 'BUSINESS') {
      const upgradeRecipient = toEmailRecipient(res[0]);
      if (upgradeRecipient.email) {
        upgradeEmailNotification = await sendNotificationSafely(() => notifyUserOfAccountUpgrade(upgradeRecipient));
      } else {
        upgradeEmailNotification = {
          sent: false,
          reason: 'missing_user_email',
          message: 'User registered email was not found.',
        };
      }
    }

    return {
      data: {
        user_update: res[0]?.id || variables.id,
        upgradeEmailNotification,
      },
    };
  },

  async deleteUserAccount(variables) {
    const targetUserId = variables.id;
    if (!targetUserId) {
      throw new Error("User ID is required.");
    }

    try {
      await db.update(backupSnapshots)
        .set({
          createdById: sql`case when ${backupSnapshots.createdById} = ${targetUserId} then null else ${backupSnapshots.createdById} end`,
          restoredById: sql`case when ${backupSnapshots.restoredById} = ${targetUserId} then null else ${backupSnapshots.restoredById} end`,
          updatedAt: new Date(),
        })
        .where(or(eq(backupSnapshots.createdById, targetUserId), eq(backupSnapshots.restoredById, targetUserId)) as any);

      await db.update(backupSchedules)
        .set({
          updatedById: null,
          updatedAt: new Date(),
        })
        .where(eq(backupSchedules.updatedById, targetUserId));
    } catch (error) {
      if (!isMissingBackupTablesError(error)) {
        throw error;
      }
    }

    return db.transaction(async (tx) => {
      const ownedBusinesses = await tx.select({ id: businesses.id })
        .from(businesses)
        .where(eq(businesses.ownerId, targetUserId));
      const ownedBusinessIds = ownedBusinesses.map((business) => business.id);

      await tx.delete(supportTickets)
        .where(eq(supportTickets.userId, targetUserId));

      await tx.update(supportTickets)
        .set({
          respondedById: null,
          updatedAt: new Date(),
        })
        .where(eq(supportTickets.respondedById, targetUserId));

      if (ownedBusinessIds.length > 0) {
        await tx.delete(businessProfileViews)
          .where(inArray(businessProfileViews.businessId, ownedBusinessIds));

        await tx.delete(businessPhotos)
          .where(inArray(businessPhotos.businessId, ownedBusinessIds));

        await tx.delete(businesses)
          .where(eq(businesses.ownerId, targetUserId));
      }

      const deletedUsers = await tx.delete(users)
        .where(eq(users.id, targetUserId))
        .returning({ id: users.id });

      if (!deletedUsers[0]?.id) {
        throw new Error("User account not found.");
      }

      return {
        data: {
          user_delete: deletedUsers[0].id,
          deletedBusinesses: ownedBusinessIds.length,
        },
      };
    });
  },

  async getAllUsers() {
    const res = await db.query.users.findMany();
    return { data: { users: res } };
  },

  async createSupportTicket(variables) {
    const category = variables.category?.trim();
    if (['LISTING_REVIEW', 'LISTING_CHANGE'].includes(category)) throw new ListingPolicyError('Use the listing review request form.');
    const subject = variables.subject?.trim();
    let message = variables.message?.trim();

    if (!category || !subject || !message) {
      throw new Error("Category, subject, and message are required.");
    }
    if (category.length > 50 || subject.length > 200 || message.length > 10_000) {
      throw new Error("Support request exceeds the allowed length.");
    }

    let businessInquiryOwner: any | null = null;
    let businessInquiryDetails: any | null = null;

    if (category === businessInquiryCategory) {
      const submittedInquiry = parseBusinessInquiryMessage(message);
      if (!submittedInquiry?.businessId || !submittedInquiry?.message) {
        throw new Error("A valid business inquiry is required.");
      }

      const [business, sender] = await Promise.all([
        db.query.businesses.findFirst({
          where: and(
            eq(businesses.id, submittedInquiry.businessId),
            eq(businesses.status, 'APPROVED'),
          ),
          with: { owner: true },
        }),
        db.query.users.findFirst({ where: eq(users.id, variables.userId) }),
      ]);

      if (!business?.ownerId) {
        throw new Error("This business is not available for inquiries.");
      }

      businessInquiryOwner = business.owner;
      businessInquiryDetails = {
        businessId: business.id,
        businessName: business.name,
        businessSlug: business.slug,
        ownerId: business.ownerId,
        senderName: getUserDisplayName(sender) || 'Registered user',
        senderEmail: sender?.email || '',
        senderContactNumber: String(submittedInquiry.senderContactNumber || '').trim().slice(0, 50),
        subject: subject.slice(0, 200),
        message: String(submittedInquiry.message).trim().slice(0, 5000),
      };
      message = `${businessInquiryPrefix}${JSON.stringify(businessInquiryDetails)}`;
    }

    let res;
    try {
      res = await db.insert(supportTickets)
        .values({
          userId: variables.userId,
          category,
          subject,
          message,
        })
        .returning({ id: supportTickets.id });
    } catch (error) {
      if (isMissingSupportTicketsTableError(error)) {
        throw new Error("Support inbox setup is not complete yet. Please apply the support_tickets database migration.");
      }
      throw error;
    }

    const ticketId = res[0].id;

    if (category === 'ACCOUNT_UPGRADE') {
      await sendNotificationSafely(async () => {
        const [requester, admins] = await Promise.all([
          db.query.users.findFirst({ where: eq(users.id, variables.userId) }),
          getAdminEmailRecipients(),
        ]);

        await notifyAdminsOfUpgradeRequest(admins, toEmailRecipient(requester));
      });
    }

    if (category === businessInquiryCategory) {
      await sendNotificationSafely(async () => {
        if (!businessInquiryDetails) return;

        await notifyBusinessOwnerOfInquiry(toEmailRecipient(businessInquiryOwner), {
          businessName: businessInquiryDetails.businessName || subject,
          senderName: businessInquiryDetails.senderName,
          senderEmail: businessInquiryDetails.senderEmail,
          senderContactNumber: businessInquiryDetails.senderContactNumber,
          subject: businessInquiryDetails.subject || subject,
          message: businessInquiryDetails.message || '',
        });
      });
    }

    return { data: { support_ticket_insert: ticketId } };
  },

  async requestListingReview(variables) {
    requirePolicyRequestId(variables.requestId);
    const explanation = typeof variables.message === 'string' ? variables.message.trim() : '';
    if (!explanation || explanation.length > 5000) throw new ListingPolicyError('A review explanation of 1–5,000 characters is required.');
    return db.transaction(async (tx) => {
      const [business] = await tx.select().from(businesses).where(eq(businesses.id, variables.id)).for('update');
      if (!business) throw new ListingPolicyError('Business listing was not found.', 404);
      if (business.ownerId !== variables.userId) throw new ListingPolicyError('You do not own this listing.', 403);
      if (!['REJECTED', 'SUSPENDED', 'APPROVED', 'PENDING'].includes(business.status)) throw new ListingPolicyError('This listing can be corrected and submitted through its edit form.', 409);
      const category = business.status === 'APPROVED' ? 'LISTING_CHANGE' : 'LISTING_REVIEW';
      // Use existing support columns, including installations without inquiry-specific columns.
      const existing = await tx.query.supportTickets.findFirst({ columns: legacySupportTicketColumns, where: eq(supportTickets.id, variables.requestId) });
      if (existing) {
        if (existing.userId !== variables.userId || !['LISTING_REVIEW', 'LISTING_CHANGE'].includes(existing.category) || !existing.message.startsWith(`Listing ID: ${business.id}\n`) || !existing.message.endsWith(`Owner explanation:\n${explanation}`)) throw new ListingPolicyError('This request ID has already been used for another request.', 409);
        return { data: { support_ticket_insert: existing.id, alreadyRequested: true } };
      }
      const message = [`Listing ID: ${business.id}`, `Listing status: ${business.status}`, `Policy version: ${LISTING_POLICY_VERSION}`, `Decision ID: ${readModerationMetadata(business.moderatorNotes)?.decision?.id || 'Legacy decision / none'}`, '', 'Reviewer message:', getOwnerModerationMessage(business.moderatorNotes) || 'None', '', 'Owner explanation:', explanation].join('\n');
      const inserted = await tx.insert(supportTickets).values({ id: variables.requestId, userId: variables.userId!, category, subject: `${category === 'LISTING_CHANGE' ? 'Listing change request' : 'Listing review request'}: ${business.name}`.slice(0, 200), message }).onConflictDoNothing({ target: supportTickets.id }).returning({ id: supportTickets.id });
      if (!inserted[0]) throw new ListingPolicyError('This request ID has already been used. Please retry with a new request.', 409);
      return { data: { support_ticket_insert: inserted[0].id } };
    });
  },

  async getMySupportTickets(variables) {
    let res;
    try {
      res = await db.query.supportTickets.findMany({
        where: and(
          eq(supportTickets.userId, variables.userId),
          sql`${supportTickets.category} <> ${businessInquiryCategory}`,
        ),
        orderBy: [desc(supportTickets.createdAt)],
      });
    } catch (error) {
      if (isMissingSupportTicketsTableError(error)) {
        return { data: { supportTickets: [] } };
      }
      throw error;
    }

    return { data: { supportTickets: res } };
  },

  async getAllSupportTickets() {
    let res;
    try {
      res = await db.query.supportTickets.findMany({
        where: sql`${supportTickets.category} <> ${businessInquiryCategory}`,
        with: {
          user: true,
          respondedBy: true,
        },
        orderBy: [desc(supportTickets.createdAt)],
      });
    } catch (error) {
      if (isMissingSupportTicketsTableError(error)) {
        return { data: { supportTickets: [] } };
      }
      throw error;
    }

    return { data: { supportTickets: res } };
  },

  async updateSupportTicket(variables) {
    const allowedStatuses = new Set(['OPEN', 'IN_REVIEW', 'RESOLVED', 'CLOSED']);
    const setFields: any = {
      updatedAt: new Date(),
    };

    if (variables.status) {
      if (!allowedStatuses.has(variables.status)) {
        throw new Error("Invalid support ticket status.");
      }
      setFields.status = variables.status;
    }

    if (variables.adminResponse !== undefined) {
      setFields.adminResponse = variables.adminResponse?.trim() || null;
      setFields.respondedById = variables.respondedById || null;
      setFields.respondedAt = setFields.adminResponse ? new Date() : null;
    }

    const res = await db.update(supportTickets)
      .set(setFields)
      .where(eq(supportTickets.id, variables.id))
      .returning({ id: supportTickets.id });

    return { data: { support_ticket_update: res[0]?.id || variables.id } };
  },

  async getMyBusinessInquiries(variables) {
    const ownerId = variables.ownerId;
    if (!ownerId) {
      throw new Error("Business owner is required.");
    }

    let res;
    try {
      res = await db.query.supportTickets.findMany({
        where: eq(supportTickets.category, businessInquiryCategory),
        with: {
          user: { columns: { displayName: true, email: true } },
        },
        orderBy: [desc(supportTickets.createdAt)],
      });
    } catch (error) {
      if (isMissingSupportTicketsTableError(error)) {
        return { data: { inquiries: [] } };
      }
      throw error;
    }

    const inquiries = res
      .map(formatBusinessInquiry)
      .filter((inquiry) => inquiry?.ownerId === ownerId && !inquiry.deletedForOwner);

    return { data: { inquiries } };
  },

  async respondBusinessInquiry(variables) {
    const response = variables.response?.trim();
    if (!response) {
      throw new Error("Response message is required.");
    }

    const ticket = await db.query.supportTickets.findFirst({
      where: and(
        eq(supportTickets.id, variables.id),
        eq(supportTickets.category, businessInquiryCategory),
      ),
    });
    const inquiry = formatBusinessInquiry(ticket);

    if (!ticket || !inquiry || inquiry.ownerId !== variables.ownerId) {
      throw new Error("Inquiry not found or access denied.");
    }

    const existingThread = parseBusinessInquiryThread(ticket.adminResponse);
    const nextThread = [
      ...existingThread,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        sender: 'owner',
        body: response,
        createdAt: new Date().toISOString(),
      },
    ];

    const res = await db.update(supportTickets)
      .set({
        adminResponse: serializeBusinessInquiryThread(nextThread),
        respondedById: variables.ownerId,
        respondedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(supportTickets.id, variables.id))
      .returning({ id: supportTickets.id });

    await sendNotificationSafely(async () => {
      const sender = await db.query.users.findFirst({ where: eq(users.id, ticket.userId) });
      await notifyInquirySenderOfReply(toEmailRecipient(sender), {
        businessName: inquiry.businessName,
        subject: inquiry.subject,
        message: response,
      });
    });

    return { data: { inquiry_update: res[0]?.id || variables.id } };
  },

  async markBusinessInquiryRead(variables) {
    const ticket = await db.query.supportTickets.findFirst({
      where: and(
        eq(supportTickets.id, variables.id),
        eq(supportTickets.category, businessInquiryCategory),
      ),
    });
    const inquiry = formatBusinessInquiry(ticket);

    if (!ticket || !inquiry || inquiry.ownerId !== variables.ownerId) {
      throw new Error("Inquiry not found or access denied.");
    }

    const existingThread = parseBusinessInquiryThread(ticket.adminResponse);
    const nextThread = [
      ...existingThread,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        type: 'inbox_read',
        side: 'owner',
        userId: variables.ownerId,
        createdAt: new Date().toISOString(),
      },
    ];

    const res = await db.update(supportTickets)
      .set({
        adminResponse: serializeBusinessInquiryThread(nextThread),
        updatedAt: new Date(),
      })
      .where(eq(supportTickets.id, variables.id))
      .returning({ id: supportTickets.id });

    return { data: { inquiry_update: res[0]?.id || variables.id } };
  },

  async deleteBusinessInquiry(variables) {
    const ticket = await db.query.supportTickets.findFirst({
      where: and(
        eq(supportTickets.id, variables.id),
        eq(supportTickets.category, businessInquiryCategory),
      ),
    });
    const inquiry = formatBusinessInquiry(ticket);

    if (!ticket || !inquiry || inquiry.ownerId !== variables.ownerId) {
      throw new Error("Inquiry not found or access denied.");
    }

    const existingThread = parseBusinessInquiryThread(ticket.adminResponse);
    const nextThread = [
      ...existingThread,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        type: 'inbox_deleted',
        side: 'owner',
        userId: variables.ownerId,
        createdAt: new Date().toISOString(),
      },
    ];

    const res = await db.update(supportTickets)
      .set({
        adminResponse: serializeBusinessInquiryThread(nextThread),
        updatedAt: new Date(),
      })
      .where(eq(supportTickets.id, variables.id))
      .returning({ id: supportTickets.id });

    return { data: { inquiry_delete: res[0]?.id || variables.id } };
  },

  async getMySentBusinessInquiries(variables) {
    let res;
    try {
      res = await db.query.supportTickets.findMany({
        where: and(
          eq(supportTickets.userId, variables.userId),
          eq(supportTickets.category, businessInquiryCategory),
        ),
        orderBy: [desc(supportTickets.createdAt)],
      });
    } catch (error) {
      if (isMissingSupportTicketsTableError(error)) {
        return { data: { inquiries: [] } };
      }
      throw error;
    }

    const inquiries = res
      .map(formatBusinessInquiry)
      .filter((inquiry) => inquiry && !inquiry.deletedForSender);

    return { data: { inquiries } };
  },

  async deleteMyBusinessInquiry(variables) {
    const ticket = await db.query.supportTickets.findFirst({
      where: and(
        eq(supportTickets.id, variables.id),
        eq(supportTickets.userId, variables.userId),
        eq(supportTickets.category, businessInquiryCategory),
      ),
    });

    if (!ticket) {
      throw new Error("Inquiry not found or access denied.");
    }

    const existingThread = parseBusinessInquiryThread(ticket.adminResponse);
    const nextThread = [
      ...existingThread,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        type: 'inbox_deleted',
        side: 'sender',
        userId: variables.userId,
        createdAt: new Date().toISOString(),
      },
    ];

    const res = await db.update(supportTickets)
      .set({
        adminResponse: serializeBusinessInquiryThread(nextThread),
        updatedAt: new Date(),
      })
      .where(eq(supportTickets.id, variables.id))
      .returning({ id: supportTickets.id });

    return { data: { inquiry_delete: res[0]?.id || variables.id } };
  },

  async markMyBusinessInquiryRead(variables) {
    const ticket = await db.query.supportTickets.findFirst({
      where: and(
        eq(supportTickets.id, variables.id),
        eq(supportTickets.userId, variables.userId),
        eq(supportTickets.category, businessInquiryCategory),
      ),
    });

    if (!ticket) {
      throw new Error("Inquiry not found or access denied.");
    }

    const existingThread = parseBusinessInquiryThread(ticket.adminResponse);
    const nextThread = [
      ...existingThread,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        type: 'inbox_read',
        side: 'sender',
        userId: variables.userId,
        createdAt: new Date().toISOString(),
      },
    ];

    const res = await db.update(supportTickets)
      .set({
        adminResponse: serializeBusinessInquiryThread(nextThread),
        updatedAt: new Date(),
      })
      .where(eq(supportTickets.id, variables.id))
      .returning({ id: supportTickets.id });

    return { data: { inquiry_update: res[0]?.id || variables.id } };
  },

  async replyMyBusinessInquiry(variables) {
    const response = variables.response?.trim();
    if (!response) {
      throw new Error("Message is required.");
    }

    const ticket = await db.query.supportTickets.findFirst({
      where: and(
        eq(supportTickets.id, variables.id),
        eq(supportTickets.userId, variables.userId),
        eq(supportTickets.category, businessInquiryCategory),
      ),
    });

    if (!ticket) {
      throw new Error("Inquiry not found or access denied.");
    }

    const existingThread = parseBusinessInquiryThread(ticket.adminResponse);
    const nextThread = [
      ...existingThread,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        sender: 'user',
        body: response,
        createdAt: new Date().toISOString(),
      },
    ];

    const res = await db.update(supportTickets)
      .set({
        adminResponse: serializeBusinessInquiryThread(nextThread),
        updatedAt: new Date(),
      })
      .where(eq(supportTickets.id, variables.id))
      .returning({ id: supportTickets.id });

    const inquiry = formatBusinessInquiry(ticket);
    if (inquiry?.ownerId) {
      await sendNotificationSafely(async () => {
        const owner = await db.query.users.findFirst({ where: eq(users.id, inquiry.ownerId) });
        await notifyBusinessOwnerOfInquiry(toEmailRecipient(owner), {
          businessName: inquiry.businessName,
          senderName: inquiry.senderName,
          senderEmail: inquiry.senderEmail,
          senderContactNumber: inquiry.senderContactNumber,
          subject: inquiry.subject,
          message: response,
        });
      });
    }

    return { data: { inquiry_update: res[0]?.id || variables.id } };
  },

  async createBackupSnapshot(variables) {
    const scope = normalizeBackupScope(variables?.scope);
    const label = variables?.label?.trim() || null;
    const backupType = variables?.backupType === 'SCHEDULED' ? 'SCHEDULED' : 'MANUAL';

    try {
      const { payload, recordCount } = await collectBackupPayload(scope);
      const res = await db.insert(backupSnapshots)
        .values({
          label,
          backupType,
          scope: JSON.stringify(scope),
          status: 'COMPLETED',
          recordCount,
          payload: JSON.stringify(payload),
          createdById: variables?.createdById || null,
        })
        .returning({ id: backupSnapshots.id });

      return { data: { backup_snapshot_insert: res[0].id } };
    } catch (error) {
      if (isMissingBackupTablesError(error)) {
        throw new Error(backupSetupErrorMessage);
      }
      throw error;
    }
  },

  async getBackupSnapshots() {
    try {
      const res = await db.select({
        id: backupSnapshots.id,
        label: backupSnapshots.label,
        backupType: backupSnapshots.backupType,
        scope: backupSnapshots.scope,
        status: backupSnapshots.status,
        recordCount: backupSnapshots.recordCount,
        errorMessage: backupSnapshots.errorMessage,
        createdById: backupSnapshots.createdById,
        restoredById: backupSnapshots.restoredById,
        restoredAt: backupSnapshots.restoredAt,
        createdAt: backupSnapshots.createdAt,
        updatedAt: backupSnapshots.updatedAt,
      })
        .from(backupSnapshots)
        .orderBy(desc(backupSnapshots.createdAt));

      return { data: { backupSnapshots: res.map(mapBackupSnapshot) } };
    } catch (error) {
      if (isMissingBackupTablesError(error)) {
        return { data: { backupSnapshots: [] } };
      }
      throw error;
    }
  },

  async restoreBackupSnapshot(variables) {
    try {
      const scopeOverride = variables?.scope?.length ? normalizeBackupScope(variables.scope) : null;
      const snapshot = await db.query.backupSnapshots.findFirst({
        where: eq(backupSnapshots.id, variables.id),
      });

      if (!snapshot) {
        throw new Error("Backup snapshot not found.");
      }

      const payload = JSON.parse(snapshot.payload || '{}');
      const scope = scopeOverride || normalizeBackupScope(parseJsonArray(snapshot.scope));
      let restoredCount = 0;

      await db.transaction(async (tx) => {
        for (const scopeItem of scope) {
          for (const item of backupGroups[scopeItem]) {
            restoredCount += await restoreRows(tx, item, payload[item.key] || []);
          }
        }

        await tx.update(backupSnapshots)
          .set({
            status: 'RESTORED',
            restoredById: variables?.restoredById || null,
            restoredAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(backupSnapshots.id, variables.id));
      });

      return { data: { backup_snapshot_restore: variables.id, restoredCount } };
    } catch (error) {
      if (isMissingBackupTablesError(error)) {
        throw new Error(backupSetupErrorMessage);
      }
      throw error;
    }
  },

  async deleteBackupSnapshot(variables) {
    try {
      const res = await db.delete(backupSnapshots)
        .where(eq(backupSnapshots.id, variables.id))
        .returning({ id: backupSnapshots.id });

      return { data: { backup_snapshot_delete: res[0]?.id || variables.id } };
    } catch (error) {
      if (isMissingBackupTablesError(error)) {
        throw new Error(backupSetupErrorMessage);
      }
      throw error;
    }
  },

  async getBackupSchedule() {
    try {
      const schedule = await db.query.backupSchedules.findFirst({
        where: eq(backupSchedules.id, 'default'),
      });

      return { data: { backupSchedule: mapBackupSchedule(schedule) } };
    } catch (error) {
      if (isMissingBackupTablesError(error)) {
        return { data: { backupSchedule: mapBackupSchedule(null) } };
      }
      throw error;
    }
  },

  async updateBackupSchedule(variables) {
    try {
      const frequency = ['DAILY', 'WEEKLY', 'MONTHLY'].includes(variables.frequency) ? variables.frequency : 'WEEKLY';
      const scope = normalizeBackupScope(variables.scope);
      const timeOfDay = /^\d{2}:\d{2}$/.test(variables.timeOfDay || '') ? variables.timeOfDay : '02:00';
      const enabled = Boolean(variables.enabled);
      const nextRunAt = enabled ? calculateNextBackupRun(frequency, timeOfDay) : null;

      const res = await db.insert(backupSchedules)
        .values({
          id: 'default',
          enabled,
          frequency,
          scope: JSON.stringify(scope),
          timeOfDay,
          nextRunAt,
          updatedById: variables?.updatedById || null,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: backupSchedules.id,
          set: {
            enabled,
            frequency,
            scope: JSON.stringify(scope),
            timeOfDay,
            nextRunAt,
            updatedById: variables?.updatedById || null,
            updatedAt: new Date(),
          },
        })
        .returning();

      return { data: { backupSchedule: mapBackupSchedule(res[0]) } };
    } catch (error) {
      if (isMissingBackupTablesError(error)) {
        throw new Error(backupSetupErrorMessage);
      }
      throw error;
    }
  },

  async runDueBackupSchedule(variables) {
    try {
      const schedule = await db.query.backupSchedules.findFirst({
        where: eq(backupSchedules.id, 'default'),
      });

      if (!schedule?.enabled || !schedule.nextRunAt || schedule.nextRunAt > new Date()) {
        return { data: { ran: false } };
      }

      const scope = normalizeBackupScope(parseJsonArray(schedule.scope));
      const { payload, recordCount } = await collectBackupPayload(scope);

      const snapshot = await db.insert(backupSnapshots)
        .values({
          label: `Scheduled backup ${formatAppDateTime(new Date())}`,
          backupType: 'SCHEDULED',
          scope: JSON.stringify(scope),
          status: 'COMPLETED',
          recordCount,
          payload: JSON.stringify(payload),
          createdById: variables?.createdById || null,
        })
        .returning({ id: backupSnapshots.id });

      const nextRunAt = calculateNextBackupRun(schedule.frequency, schedule.timeOfDay);
      await db.update(backupSchedules)
        .set({
          lastRunAt: new Date(),
          nextRunAt,
          updatedAt: new Date(),
        })
        .where(eq(backupSchedules.id, 'default'));

      return { data: { ran: true, backupId: snapshot[0].id } };
    } catch (error) {
      if (isMissingBackupTablesError(error)) {
        return { data: { ran: false } };
      }
      throw error;
    }
  },

  async getMyBusinesses(variables) {
    const res = await db.query.businesses.findMany({
      where: eq(businesses.ownerId, variables.ownerId),
      with: {
        owner: true,
        category: true,
        subcategory: true,
        city: true,
        province: true,
        region: true,
      }
    });
    
    const formatted = res.map(formatBusinessRow);
    return { data: { businesses: formatted } };
  },

  async getBusinessById(variables) {
    const res = await db.query.businesses.findFirst({
      where: eq(businesses.id, variables.id),
      with: {
        owner: true,
        category: true,
        subcategory: true,
        city: true,
        province: true,
        region: true,
      }
    });
    
    if (!res) return { data: { business: null } };
    return { data: { business: formatBusinessRow(res) } };
  },

  async createBusinessDraft(variables) {
    const id = variables.id || crypto.randomUUID();
    const ownerId = variables.ownerId;
    if (typeof ownerId !== 'string' || !ownerId) {
      throw new BusinessDraftCreationError('A business owner is required.', 403);
    }
    const findExisting = () => db.query.businesses.findFirst({
      columns: { id: true, ownerId: true, status: true },
      where: eq(businesses.id, id),
    });
    const replay = getBusinessDraftReplay(await findExisting(), ownerId);
    if (replay) return replay;
    const insertData = prepareBusinessWriteData(variables);
    const res = await db.insert(businesses)
      .values({
        ...insertData,
        id,
        ownerId,
        status: 'DRAFT',
      })
      .onConflictDoNothing({ target: businesses.id })
      .returning({ id: businesses.id });

    if (res[0]) return { data: { business_insert: res[0].id, business_created: true } };
    const concurrentReplay = getBusinessDraftReplay(await findExisting(), ownerId);
    if (concurrentReplay) return concurrentReplay;
    throw new BusinessDraftCreationError('Unable to confirm draft creation. Please retry.', 503);
  },

  async updateBusiness(variables) {
    const filteredData = prepareBusinessWriteData(variables.data);
    delete filteredData.id;
    delete filteredData.ownerId;

    return db.transaction(async (tx) => {
      const [business] = await tx.select().from(businesses).where(eq(businesses.id, variables.id)).for('update');
      if (!business) throw new ListingPolicyError('Business listing was not found.', 404);
      if (business.ownerId !== variables.ownerId) throw new ListingPolicyError('You do not own this listing.', 403);
      assertOwnerCanEditListing(business.status);
      const res = await tx.update(businesses).set({ ...filteredData, updatedAt: new Date(Math.max(Date.now(), business.updatedAt.getTime() + 1)) }).where(eq(businesses.id, variables.id)).returning({ id: businesses.id });
      return { data: { business_update: res[0].id } };
    });
  },

  async submitBusiness(variables) {
    assertPolicyAcknowledgement(variables.policyVersion);
    const submission = await db.transaction(async (tx) => {
      const [business] = await tx.select().from(businesses).where(eq(businesses.id, variables.id)).for('update');
      if (!business) throw new ListingPolicyError('Business listing was not found.', 404);
      if (business.ownerId !== variables.ownerId) throw new ListingPolicyError('You do not own this listing.', 403);
      if (business.status === 'PENDING') return { id: business.id, alreadySubmitted: true };
      assertOwnerCanEditListing(business.status);
      const now = new Date(Math.max(Date.now(), business.updatedAt.getTime() + 1));
      const previous = readModerationMetadata(business.moderatorNotes);
      await tx.update(businesses).set({ status: 'PENDING', updatedAt: now, moderatorNotes: serializeModerationMetadata({ version: 1, ownerMessage: getOwnerModerationMessage(business.moderatorNotes), decision: previous?.decision, acknowledgement: { policyVersion: LISTING_POLICY_VERSION, acceptedAt: now.toISOString() } }) }).where(eq(businesses.id, business.id));
      return { id: business.id, alreadySubmitted: false };
    });
    if (submission.alreadySubmitted) return { data: { business_update: submission.id } };
    const businessBeforeSubmit = await db.query.businesses.findFirst({
      where: eq(businesses.id, variables.id),
      with: {
        owner: true,
        category: true,
        city: true,
        province: true,
      },
    });

    if (submission.id) {
      await sendNotificationSafely(async () => {
        const admins = await getAdminEmailRecipients();
        const location = [businessBeforeSubmit?.city?.name, businessBeforeSubmit?.province?.name]
          .filter(Boolean)
          .join(', ');

        await notifyAdminsOfSubmittedListing(admins, {
          id: submission.id,
          businessName: businessBeforeSubmit?.name || 'New business listing',
          ownerName: getUserDisplayName(businessBeforeSubmit?.owner),
          ownerEmail: businessBeforeSubmit?.owner?.email,
          categoryName: businessBeforeSubmit?.category?.name,
          location,
        });
      });
    }
    
    return {
      data: { business_update: submission.id },
    };
  },

  async getAllBusinesses(variables) {
    const whereClause = variables?.status ? eq(businesses.status, variables.status) : undefined;
    const res = await db.query.businesses.findMany({
      where: whereClause,
      with: {
        owner: true,
        category: true,
        subcategory: true,
        city: true,
        province: true,
        region: true,
      }
    });
    
    const businessIds = res.map((business) => business.id);
    const reminderRows = businessIds.length > 0
      ? await db.select().from(listingRevisionReminders)
        .where(inArray(listingRevisionReminders.businessId, businessIds))
        .orderBy(desc(listingRevisionReminders.createdAt))
      : [];
    const remindersByBusiness = new Map<string, typeof reminderRows>();

    reminderRows.forEach((reminder) => {
      const existing = remindersByBusiness.get(reminder.businessId) || [];
      existing.push(reminder);
      remindersByBusiness.set(reminder.businessId, existing);
    });

    const formatted = res.map((business) => {
      const formattedBusiness = formatBusinessRow(business);
      const reminders = remindersByBusiness.get(business.id) || [];
      const latestAttempt = reminders[0];
      const latestSent = reminders.find((reminder) => reminder.status === 'SENT');

      return {
        ...formattedBusiness,
        revisionReminderCount: reminders.filter((reminder) => reminder.status === 'SENT').length,
        lastRevisionReminderAt: latestSent?.sentAt instanceof Date
          ? latestSent.sentAt.toISOString()
          : latestSent?.sentAt || undefined,
        lastRevisionReminderStatus: latestAttempt?.status === 'SENT' || latestAttempt?.status === 'FAILED'
          ? latestAttempt.status
          : undefined,
        lastRevisionReminderError: latestAttempt?.errorMessage || undefined,
      } as BusinessListing;
    });
    return { data: { businesses: formatted } };
  },

  async updateBusinessStatus(variables) {
    const request = validateModerationRequest(variables.status, variables);
    if (!variables.adminUserId) throw new ListingPolicyError('The authenticated reviewer is required.', 403);
    const decision = await db.transaction(async (tx) => {
      const [business] = await tx.select().from(businesses).where(eq(businesses.id, variables.id)).for('update');
      if (!business) throw new ListingPolicyError('Business listing was not found.', 404);
      const previous = readModerationMetadata(business.moderatorNotes);
      if (previous?.decision?.id === request.decisionId) {
        if (previous.decision.status !== variables.status || previous.decision.reasonCode !== request.reasonCode || previous.decision.ownerMessage !== request.moderatorNotes || previous.decision.reviewerId !== variables.adminUserId || business.status !== variables.status) throw new ListingPolicyError('This decision ID has already been used for another decision.', 409);
        return { business, alreadyApplied: true };
      }
      if (business.status !== request.expectedStatus || business.updatedAt.toISOString() !== new Date(request.expectedUpdatedAt).toISOString()) throw new ListingPolicyError('The listing changed after you opened it. Refresh it and review the latest version before confirming.', 409);
      if (!canReviewListing(business.status, variables.status as import('@/lib/listing-policy').ReviewStatus)) throw new ListingPolicyError('This action is not allowed for the current listing status. Published listings require suspension to unpublish.', 409);
      const now = new Date(Math.max(Date.now(), business.updatedAt.getTime() + 1));
      await tx.update(businesses).set({
        status: variables.status,
        moderatorNotes: serializeModerationMetadata({ version: 1, ownerMessage: request.moderatorNotes || '', acknowledgement: previous?.acknowledgement, decision: {
          id: request.decisionId, status: variables.status as import('@/lib/listing-policy').ReviewStatus,
          reasonCode: request.reasonCode, ownerMessage: request.moderatorNotes || '', reviewerId: variables.adminUserId!, policyVersion: LISTING_POLICY_VERSION, decidedAt: now.toISOString(),
        } }), updatedAt: now,
      }).where(eq(businesses.id, business.id));
      return { business, alreadyApplied: false };
    });
    const notificationKey = variables.status === 'APPROVED' ? 'approvalEmailNotification' : variables.status === 'REVISION_REQUESTED' ? 'revisionEmailNotification' : 'moderationEmailNotification';
    if (decision.alreadyApplied) return { data: { business_update: variables.id, alreadyApplied: true, [notificationKey]: { sent: false, reason: 'already_applied', message: 'This decision was already saved. No duplicate notification was sent.' } } };
    // The transaction commits before notification work; delivery failure never undoes a decision.
    const emailResult = await sendNotificationSafely(async () => {
      const owner = await db.query.users.findFirst({ where: eq(users.id, decision.business.ownerId) });
      const recipient = toEmailRecipient(owner);
      if (!recipient.email) return { sent: false, reason: 'missing_owner_email', message: 'Business owner registered email was not found.' };
      if (variables.status === 'APPROVED') return notifyUserOfApprovedListing(recipient, decision.business.name, decision.business.slug);
      if (variables.status === 'REVISION_REQUESTED') return notifyUserOfListingRevision(recipient, { id: variables.id, businessName: decision.business.name, revisionReason: request.moderatorNotes! });
      return notifyUserOfListingModeration(recipient, { id: variables.id, businessName: decision.business.name, status: variables.status as 'REJECTED' | 'SUSPENDED', moderationReason: request.moderatorNotes! });
    });
    return { data: { business_update: variables.id, alreadyApplied: false, [notificationKey]: emailResult } };
  },

  async sendBusinessRevisionReminder(variables) {
    const business = await db.query.businesses.findFirst({
      where: eq(businesses.id, variables.id),
      with: { owner: true },
    });

    if (!business) {
      return {
        data: {
          revisionReminder: {
            sent: false,
            reason: 'listing_not_found',
            message: 'Business listing was not found.',
          },
        },
      };
    }

    if (business.status !== 'REVISION_REQUESTED') {
      return {
        data: {
          revisionReminder: {
            sent: false,
            reason: 'listing_not_in_revision',
            message: 'A reminder can only be sent while the listing needs revision.',
          },
        },
      };
    }

    const ownerRecipient = toEmailRecipient(business.owner);
    if (!ownerRecipient.email) {
      return {
        data: {
          revisionReminder: {
            sent: false,
            reason: 'missing_owner_email',
            message: 'The business owner does not have a registered email address.',
          },
        },
      };
    }

    if (business.owner?.accountStatus !== 'ACTIVE') {
      return {
        data: {
          revisionReminder: {
            sent: false,
            reason: 'inactive_owner_account',
            message: 'The business owner account is not active.',
          },
        },
      };
    }

    const lastSentReminder = await db.query.listingRevisionReminders.findFirst({
      where: and(
        eq(listingRevisionReminders.businessId, business.id),
        eq(listingRevisionReminders.status, 'SENT'),
      ),
      orderBy: [desc(listingRevisionReminders.sentAt)],
    });
    const retryAt = getRevisionReminderRetryAt(lastSentReminder?.sentAt);

    if (retryAt) {
      return {
        data: {
          revisionReminder: {
            sent: false,
            reason: 'cooldown',
            message: `A reminder was already sent recently. Try again after ${formatAppDateTime(retryAt)}.`,
            retryAt: retryAt.toISOString(),
          },
        },
      };
    }

    const emailResult = await sendNotificationSafely(() =>
      notifyUserOfListingRevisionReminder(ownerRecipient, {
        id: business.id,
        businessName: business.name || 'Your business listing',
        revisionReason: getOwnerModerationMessage(business.moderatorNotes) || 'Please upload the requested business registration document.',
      }),
    ) as {
      sent?: boolean;
      reason?: string;
      message?: string;
      messageId?: string;
      subject?: string;
      text?: string;
    };
    const sentAt = emailResult.sent ? new Date() : null;
    const fallbackSubject = `Reminder: DTI /SEC Certificate needed for ${business.name}`;
    const fallbackBody = 'Please upload your DTI /SEC Certificate or any valid business registration document.';
    const inserted = await db.insert(listingRevisionReminders).values({
      businessId: business.id,
      ownerId: business.ownerId,
      sentById: variables.adminUserId || null,
      recipientEmail: ownerRecipient.email,
      subject: emailResult.subject || fallbackSubject,
      body: emailResult.text || fallbackBody,
      status: emailResult.sent ? 'SENT' : 'FAILED',
      smtpMessageId: emailResult.messageId || null,
      errorMessage: emailResult.sent ? null : (emailResult.message || emailResult.reason || 'Email was not sent.'),
      sentAt,
    }).returning({ id: listingRevisionReminders.id });

    return {
      data: {
        revisionReminder: {
          sent: Boolean(emailResult.sent),
          reason: emailResult.reason,
          message: emailResult.message,
          messageId: emailResult.messageId,
          reminderId: inserted[0]?.id,
          sentAt: sentAt?.toISOString(),
          recipientEmail: ownerRecipient.email,
        },
      },
    };
  },

  async searchApprovedBusinesses(variables) {
    const requestedLimit = Number.isFinite(variables.limit) ? Number(variables.limit) : 20;
    const limit = requestedLimit === 0 ? 0 : Math.min(Math.max(Math.trunc(requestedLimit), 1), 100);
    const page = Math.max(Math.trunc(Number(variables.page) || 1), 1);
    const offset = (page - 1) * limit;
    
    const baseWhere = [eq(businesses.status, 'APPROVED')];
    
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (variables.categoryId) {
      if (uuidRegex.test(variables.categoryId)) {
        const selectedCategory = await db.query.categories.findFirst({
          columns: { slug: true },
          where: eq(categories.id, variables.categoryId),
        });
        baseWhere.push(
          selectedCategory
            ? inArray(categories.slug, getCategorySlugsForSearch(selectedCategory.slug))
            : eq(businesses.categoryId, variables.categoryId),
        );
      } else {
        baseWhere.push(or(
          inArray(categories.slug, getCategorySlugsForSearch(variables.categoryId)),
          eq(subcategories.slug, variables.categoryId),
        ) as any);
      }
    }
    if (variables.regionId) {
      if (uuidRegex.test(variables.regionId)) {
        baseWhere.push(eq(businesses.regionId, variables.regionId));
      } else {
        baseWhere.push(eq(regions.slug, variables.regionId));
      }
    }
    if (variables.provinceId) {
      if (uuidRegex.test(variables.provinceId)) {
        baseWhere.push(eq(businesses.provinceId, variables.provinceId));
      } else {
        baseWhere.push(eq(provinces.slug, variables.provinceId));
      }
    }
    if (variables.cityId) {
      if (uuidRegex.test(variables.cityId)) {
        baseWhere.push(eq(businesses.cityId, variables.cityId));
      } else {
        baseWhere.push(eq(cities.slug, variables.cityId));
      }
    }
    if (variables.featuredOnly) baseWhere.push(eq(businesses.isFeatured, true));
    if (variables.verifiedOnly) baseWhere.push(eq(businesses.isVerified, true));

    // For keyword search across joined tables, we need to join
    const query = db.select({
      id: businesses.id,
    })
    .from(businesses)
    .leftJoin(categories, eq(businesses.categoryId, categories.id))
    .leftJoin(subcategories, eq(businesses.subcategoryId, subcategories.id))
    .leftJoin(regions, eq(businesses.regionId, regions.id))
    .leftJoin(provinces, eq(businesses.provinceId, provinces.id))
    .leftJoin(cities, eq(businesses.cityId, cities.id));

    const searchFilters = [...baseWhere];
    if (variables.q) {
      const words = variables.q.split(/\s+/).filter(Boolean);
      for (const word of words) {
        searchFilters.push(or(
          ilike(businesses.name, `%${word}%`),
          ilike(businesses.description, `%${word}%`),
          ilike(businesses.keywords, `%${word}%`),
          sql`COALESCE(${categories.name}, '') ILIKE ${'%' + word + '%'}`,
          sql`COALESCE(${subcategories.name}, '') ILIKE ${'%' + word + '%'}`,
          sql`COALESCE(${regions.name}, '') ILIKE ${'%' + word + '%'}`,
          sql`COALESCE(${provinces.name}, '') ILIKE ${'%' + word + '%'}`,
          sql`COALESCE(${cities.name}, '') ILIKE ${'%' + word + '%'}`
        ) as any);
      }
    }

    let orderByList: any[] = [desc(businesses.createdAt)];
    if (variables.sort === 'featured') {
      orderByList = [desc(businesses.isFeatured), desc(businesses.createdAt)];
    } else if (variables.sort === 'verified') {
      orderByList = [desc(businesses.isVerified), desc(businesses.createdAt)];
    } else if (variables.sort === 'name') {
      orderByList = [asc(businesses.name), desc(businesses.createdAt)];
    }

    const whereClause = and(...searchFilters);
    const totalRows = await db.select({
      total: sql<number>`count(*)::int`,
    })
    .from(businesses)
    .leftJoin(categories, eq(businesses.categoryId, categories.id))
    .leftJoin(subcategories, eq(businesses.subcategoryId, subcategories.id))
    .leftJoin(regions, eq(businesses.regionId, regions.id))
    .leftJoin(provinces, eq(businesses.provinceId, provinces.id))
    .leftJoin(cities, eq(businesses.cityId, cities.id))
    .where(whereClause);
    const total = Number(totalRows[0]?.total || 0);

    if (total === 0 || limit === 0) {
      return {
        data: {
          businesses: [],
          total,
        },
      };
    }

    const businessIds = await query
      .where(whereClause)
      .orderBy(...orderByList)
      .limit(limit)
      .offset(offset);
    const paginatedIds = businessIds.map((business) => business.id);

    if (paginatedIds.length === 0) {
      return {
        data: {
          businesses: [],
          total,
        },
      };
    }

    const res = await db.query.businesses.findMany({
      where: inArray(businesses.id, paginatedIds),
      orderBy: orderByList,
      with: {
        owner: true,
        category: true,
        subcategory: true,
        city: true,
        province: true,
        region: true,
      }
    });
    
    const formatted = res.map(formatPublicBusinessRow);

    return {
      data: {
        businesses: formatted,
        total,
      },
    };
  },

  async getSearchSuggestions(variables) {
    const q = variables.q;
    if (!q || q.length < 2) return { data: { suggestions: [] } };

    const searchPattern = `%${q}%`;

    const res = await db.select({
      id: businesses.id,
      name: businesses.name,
      slug: businesses.slug,
      categoryName: categories.name,
      cityName: cities.name,
      provinceName: provinces.name,
    })
    .from(businesses)
    .leftJoin(categories, eq(businesses.categoryId, categories.id))
    .leftJoin(cities, eq(businesses.cityId, cities.id))
    .leftJoin(provinces, eq(businesses.provinceId, provinces.id))
    .where(and(
      eq(businesses.status, 'APPROVED'),
      or(
        ilike(businesses.name, searchPattern),
        ilike(categories.name, searchPattern),
        ilike(cities.name, searchPattern),
        ilike(provinces.name, searchPattern),
        ilike(businesses.keywords, searchPattern)
      )
    ))
    .limit(10);

    const suggestions = res.map(r => ({
      id: r.id,
      slug: r.slug,
      text: r.name,
      subtext: `${r.categoryName} • ${r.cityName}, ${r.provinceName}`,
      type: 'business'
    }));

    return { data: { suggestions } };
  },

  async getApprovedBusinessBySlug(variables) {
    if (!variables.slug) return { data: { business: null } };
    
    const res = await db.query.businesses.findFirst({
      where: and(
        // Case-insensitive exact match: escape LIKE wildcards so /business/% cannot match a listing.
        ilike(businesses.slug, variables.slug.replace(/[\\%_]/g, '\\$&')),
        eq(businesses.status, 'APPROVED')
      ),
      with: {
        owner: true,
        category: true,
        subcategory: true,
        city: true,
        province: true,
        region: true,
      }
    });
    
    if (!res) return { data: { business: null } };
    return { data: { business: formatPublicBusinessRow(res) } };
  },

  async getFeaturedApprovedBusinesses() {
    const res = await db.query.businesses.findMany({
      where: and(
        eq(businesses.isFeatured, true),
        eq(businesses.status, 'APPROVED')
      ),
      limit: 6,
      with: {
        owner: true,
        category: true,
        subcategory: true,
        city: true,
        province: true,
        region: true,
      }
    });
    
    const formatted = res.map(formatPublicBusinessRow);
    return { data: { businesses: formatted } };
  },

  async getRecentlyApprovedBusinesses() {
    const res = await db.query.businesses.findMany({
      where: eq(businesses.status, 'APPROVED'),
      limit: 6,
      orderBy: [desc(businesses.createdAt)],
      with: {
        owner: true,
        category: true,
        subcategory: true,
        city: true,
        province: true,
        region: true,
      }
    });
    
    const formatted = res.map(formatPublicBusinessRow);
    return { data: { businesses: formatted } };
  },

  // Metadata operations
  async getRegions() {
    const res = await db.query.regions.findMany({
      where: eq(regions.status, true),
      orderBy: [asc(regions.name)],
    });
    return { data: { regions: res } };
  },
  async getProvinces(variables) {
    const filters = [eq(provinces.status, true)];
    if (variables?.regionId) {
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(variables.regionId)) {
        filters.push(eq(provinces.regionId, variables.regionId));
      } else {
        const r = await db.query.regions.findFirst({ where: eq(regions.slug, variables.regionId) });
        if (r) {
          filters.push(eq(provinces.regionId, r.id));
        } else {
          return { data: { provinces: [] } };
        }
      }
    }
    const res = await db.query.provinces.findMany({
      where: and(...filters),
      orderBy: [asc(provinces.name)],
    });
    return { data: { provinces: res } };
  },
  async getCities(variables) {
    const filters = [eq(cities.status, true)];
    if (variables?.provinceId) {
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(variables.provinceId)) {
        filters.push(eq(cities.provinceId, variables.provinceId));
      } else {
        const p = await db.query.provinces.findFirst({ where: eq(provinces.slug, variables.provinceId) });
        if (p) {
          filters.push(eq(cities.provinceId, p.id));
        } else {
          return { data: { cities: [] } };
        }
      }
    }
    const res = await db.query.cities.findMany({
      where: and(...filters),
      orderBy: [asc(cities.name)],
    });
    return { data: { cities: res } };
  },
  async getCategories() {
    const res = await db.query.categories.findMany({
      where: and(
        eq(categories.status, true),
        notInArray(categories.slug, legacyCategorySlugs),
      ),
      orderBy: [asc(categories.name)],
    });
    return { data: { categories: res } };
  },
  async getSubcategories(variables) {
    const filters = [eq(subcategories.status, true)];
    if (variables?.categoryId) {
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(variables.categoryId)) {
        filters.push(eq(subcategories.categoryId, variables.categoryId));
      } else {
        const c = await db.query.categories.findFirst({ where: eq(categories.slug, variables.categoryId) });
        if (c) {
          filters.push(eq(subcategories.categoryId, c.id));
        } else {
          return { data: { subcategories: [] } };
        }
      }
    }
    const res = await db.query.subcategories.findMany({
      where: and(...filters),
      orderBy: [asc(subcategories.name)],
    });
    return { data: { subcategories: res } };
  },

  async upsertRegion(variables) {
    const res = await db.insert(regions)
      .values({
        name: variables.name,
        slug: variables.slug,
      })
      .onConflictDoUpdate({
        target: regions.slug,
        set: { name: variables.name }
      })
      .returning({ id: regions.id });
    return { data: { region_upsert: res[0].id } };
  },
  async upsertProvince(variables) {
    const res = await db.insert(provinces)
      .values({
        name: variables.name,
        slug: variables.slug,
        regionId: variables.regionId,
      })
      .onConflictDoUpdate({
        target: provinces.slug,
        set: { name: variables.name, regionId: variables.regionId }
      })
      .returning({ id: provinces.id });
    return { data: { province_upsert: res[0].id } };
  },
  async upsertCity(variables) {
    const res = await db.insert(cities)
      .values({
        name: variables.name,
        slug: variables.slug,
        provinceId: variables.provinceId,
      })
      .onConflictDoUpdate({
        target: cities.slug,
        set: { name: variables.name, provinceId: variables.provinceId }
      })
      .returning({ id: cities.id });
    return { data: { city_upsert: res[0].id } };
  },
  async upsertCategory(variables) {
    const res = await db.insert(categories)
      .values({
        name: variables.name,
        slug: variables.slug,
        description: variables.description,
      })
      .onConflictDoUpdate({
        target: categories.slug,
        set: {
          name: variables.name,
          description: variables.description,
          status: true,
        }
      })
      .returning({ id: categories.id });
    return { data: { category_upsert: res[0].id } };
  },
  async upsertSubcategory(variables) {
    const res = await db.insert(subcategories)
      .values({
        name: variables.name,
        slug: variables.slug,
        categoryId: variables.categoryId,
      })
      .onConflictDoUpdate({
        target: subcategories.slug,
        set: {
          name: variables.name,
          categoryId: variables.categoryId,
          status: true,
        }
      })
      .returning({ id: subcategories.id });
    return { data: { subcategory_upsert: res[0].id } };
  },
};
