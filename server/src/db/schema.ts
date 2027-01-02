/**
 * Database tables. After changing this file run `npm run db:generate`
 * to create the SQL migration in drizzle/.
 *
 * Every business table carries the audit columns from the spec:
 * created_by, updated_by, created_at, updated_at, and deleted_at
 * (soft delete: rows are never removed, only marked).
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  date,
  primaryKey,
  index,
  jsonb,
  integer,
  numeric,
  pgSequence,
  pgTable,
  serial,
  text,
  timestamp,
  unique,
  uniqueIndex,
  varchar,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

// Login users. Roles arrive with module 1.13; for now: admin or not.
export const ADMIN_ROLE = 'Admin';

/** 1.13 User: a login. Log in with the username or the email. */
export const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    username: varchar('username', { length: 80 }).notNull().unique(),
    fullName: varchar('full_name', { length: 140 }).notNull().default(''),
    email: varchar('email', { length: 140 }),
    emailSignature: text('email_signature').notNull().default(''), // HTML, added to emails on request
    mobile: varchar('mobile', { length: 20 }).notNull().default(''),
    telegramChatId: varchar('telegram_chat_id', { length: 40 }).notNull().default(''),
    passwordHash: text('password_hash').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    // ERPNext-style: a role profile gives the user that profile's roles
    roleProfileId: integer('role_profile_id').references((): AnyPgColumn => roleProfiles.id, { onDelete: 'set null' }),
    // ---- Onboarding ----
    // Active | Invited (waiting for activation) | Unverified (signed up, email not verified)
    // | Pending Approval (signed up, waiting for an Admin) | Inactive. Login needs Active (is_active mirrors it).
    accountStatus: varchar('account_status', { length: 20 }).notNull().default('Active'),
    accessType: varchar('access_type', { length: 30 }).notNull().default('Manual'), // Manual | Invitation | Self-registration
    designation: varchar('designation', { length: 140 }).notNull().default(''),
    department: varchar('department', { length: 140 }).notNull().default(''),
    reportingManagerId: integer('reporting_manager_id').references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    createdBy: integer('created_by').references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('users_email_unique').on(sql`lower(${t.email})`).where(sql`${t.email} is not null`),
  ],
);

const audit = {
  createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  updatedBy: integer('updated_by').references(() => users.id, { onDelete: 'set null' }),
  ...timestamps,
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
};

export const CUSTOMER_STATUSES = ['Active', 'Blocked'] as const;
export type CustomerStatus = (typeof CUSTOMER_STATUSES)[number];

/** 1.1 Customer: read-only here, written only by the ERPNext sync. */
export const customers = pgTable(
  'customers',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    customerName: varchar('customer_name', { length: 255 }).notNull(),
    erpnextId: varchar('erpnext_id', { length: 255 }).notNull().unique(),
    customerGroup: varchar('customer_group', { length: 140 }).notNull().default(''),
    gstin: varchar('gstin', { length: 15 }).notNull().default(''),
    billingAddress: text('billing_address').notNull().default(''),
    status: varchar('status', { length: 20 }).$type<CustomerStatus>().notNull().default('Active'),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    ...audit,
  },
  (t) => [
    index('customers_name_idx').on(t.customerName),
    index('customers_status_idx').on(t.status),
    index('customers_deleted_at_idx').on(t.deletedAt),
    check('customers_status_check', sql`${t.status} in ('Active', 'Blocked')`),
  ],
);

/** 1.2 Contact: child of Customer. From ERPNext (erpnext_id set) or added here. */
export const contacts = pgTable(
  'contacts',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    contactName: varchar('contact_name', { length: 140 }).notNull(),
    customerId: bigint('customer_id', { mode: 'number' })
      .notNull()
      .references(() => customers.id, { onDelete: 'restrict' }),
    // Optional: the site this contact belongs to (module 1.3)
    siteId: bigint('site_id', { mode: 'number' }).references((): AnyPgColumn => sites.id, { onDelete: 'restrict' }),
    designation: varchar('designation', { length: 140 }).notNull().default(''),
    mobile: varchar('mobile', { length: 20 }).notNull().default(''),
    whatsapp: varchar('whatsapp', { length: 20 }).notNull().default(''),
    email: varchar('email', { length: 140 }).notNull().default(''),
    isPrimary: boolean('is_primary').notNull().default(false),
    erpnextId: varchar('erpnext_id', { length: 255 }),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    ...audit,
  },
  (t) => [
    index('contacts_customer_idx').on(t.customerId),
    index('contacts_mobile_idx').on(t.mobile),
    index('contacts_site_idx').on(t.siteId),
    // An ERPNext contact can be linked to several customers there,
    // so the same erpnext_id may appear once per customer here.
    uniqueIndex('contacts_erpnext_id_per_customer')
      .on(t.erpnextId, t.customerId)
      .where(sql`${t.erpnextId} is not null`),
    // The database itself refuses a second primary contact.
    uniqueIndex('contacts_one_primary_per_customer')
      .on(t.customerId)
      .where(sql`${t.isPrimary} and ${t.deletedAt} is null`),
  ],
);

/** Service zones (used for sites, engineers and dispatch). Users can add more. */
export const zones = pgTable(
  'zones',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    name: varchar('name', { length: 60 }).notNull(),
    // State the zone is in (blank = covers more than one state, e.g. "Other")
    state: varchar('state', { length: 60 }).notNull().default(''),
    // Cities / districts / areas in the zone: a site in one of these gets this zone
    locations: text('locations').array().notNull().default(sql`'{}'::text[]`),
    notes: text('notes').notNull().default(''),
    isActive: boolean('is_active').notNull().default(true),
    ...audit,
  },
  (t) => [uniqueIndex('zones_name_unique').on(sql`lower(${t.name})`).where(sql`${t.deletedAt} is null`)],
);

export const SITE_STATUSES = ['Active', 'Inactive'] as const;
export type SiteStatus = (typeof SITE_STATUSES)[number];

// SITE-0001, SITE-0002, ... from a database sequence: never repeats,
// even when two people save at the same moment.
export const siteCodeSeq = pgSequence('site_code_seq', { startWith: 1 });

/** 1.3 Site: a customer's location where Dreamzcraft does service work. */
export const sites = pgTable(
  'sites',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    siteCode: varchar('site_code', { length: 20 })
      .notNull()
      .unique()
      .default(sql`'SITE-' || lpad(nextval('site_code_seq')::text, 4, '0')`),
    siteName: varchar('site_name', { length: 140 }).notNull(),
    customerId: bigint('customer_id', { mode: 'number' })
      .notNull()
      .references(() => customers.id, { onDelete: 'restrict' }),
    address: text('address').notNull(),
    city: varchar('city', { length: 80 }).notNull(),
    state: varchar('state', { length: 60 }).notNull(),
    pincode: varchar('pincode', { length: 6 }).notNull(),
    zoneId: bigint('zone_id', { mode: 'number' })
      .notNull()
      .references(() => zones.id, { onDelete: 'restrict' }),
    // Blank until known: the customer can send it from a link (location_requests)
    latitude: numeric('latitude', { precision: 9, scale: 6, mode: 'number' }),
    longitude: numeric('longitude', { precision: 9, scale: 6, mode: 'number' }),
    geofenceM: integer('geofence_m').notNull().default(200),
    // How the location was set: Entered | Map pin | Customer link | Engineer at site
    locationSource: varchar('location_source', { length: 30 }).notNull().default('Entered'),
    locationSetAt: timestamp('location_set_at', { withTimezone: true }),
    locationAccuracyM: integer('location_accuracy_m'),
    contactId: bigint('contact_id', { mode: 'number' }).references((): AnyPgColumn => contacts.id, {
      onDelete: 'set null',
    }),
    accessNotes: text('access_notes').notNull().default(''),
    status: varchar('status', { length: 20 }).$type<SiteStatus>().notNull().default('Active'),
    // ERPNext Address this site comes from (blank = added in HelpDesk Pro). Address fields follow ERPNext; location stays ours.
    erpnextAddressId: varchar('erpnext_address_id', { length: 255 }),
    addressType: varchar('address_type', { length: 40 }).notNull().default(''),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    ...audit,
  },
  (t) => [
    index('sites_customer_idx').on(t.customerId),
    uniqueIndex('sites_erpnext_address_per_customer').on(t.customerId, t.erpnextAddressId).where(sql`${t.erpnextAddressId} is not null`),
    index('sites_zone_idx').on(t.zoneId),
    index('sites_name_idx').on(t.siteName),
    // One customer cannot have two sites with the same name (any letter case)
    uniqueIndex('sites_name_per_customer')
      .on(t.customerId, sql`lower(${t.siteName})`)
      .where(sql`${t.deletedAt} is null`),
    check('sites_status_check', sql`${t.status} in ('Active', 'Inactive')`),
    check('sites_pincode_check', sql`${t.pincode} ~ '^[1-9][0-9]{5}$'`),
    check('sites_lat_check', sql`${t.latitude} between 6 and 38`),
    check('sites_latlng_both', sql`(${t.latitude} is null) = (${t.longitude} is null)`),
    check('sites_lng_check', sql`${t.longitude} between 68 and 98`),
    check('sites_geofence_check', sql`${t.geofenceM} between 50 and 2000`),
  ],
);

/** Floors (or blocks / areas) of a site, e.g. Basement, Ground Floor, ICU Floor. Work orders can name one. */
export const siteFloors = pgTable(
  'site_floors',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    siteId: bigint('site_id', { mode: 'number' })
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 60 }).notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
    isActive: boolean('is_active').notNull().default(true),
    createdBy: integer('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('site_floors_site_name_unique').on(t.siteId, sql`lower(${t.name})`), index('site_floors_site_idx').on(t.siteId, t.sortOrder)],
);

export const ASSET_CATEGORIES = ['CCTV', 'Fire Alarm', 'Network', 'Access Control', 'PA', 'AV', 'Server/IT', 'Other'] as const;
export type AssetCategory = (typeof ASSET_CATEGORIES)[number];
export const ASSET_STATUSES = ['Active', 'Under repair', 'Replaced', 'Scrapped'] as const;
export type AssetStatus = (typeof ASSET_STATUSES)[number];

// AST-00001, AST-00002 ... never reused
export const assetCodeSeq = pgSequence('asset_code_seq', { startWith: 1 });

/** 1.4 Asset: equipment Dreamzcraft installed or maintains at a site. */
export const assets = pgTable(
  'assets',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    assetCode: varchar('asset_code', { length: 20 })
      .notNull()
      .unique()
      .default(sql`'AST-' || lpad(nextval('asset_code_seq')::text, 5, '0')`),
    customerId: bigint('customer_id', { mode: 'number' })
      .notNull()
      .references(() => customers.id, { onDelete: 'restrict' }),
    siteId: bigint('site_id', { mode: 'number' })
      .notNull()
      .references(() => sites.id, { onDelete: 'restrict' }),
    category: varchar('category', { length: 40 }).notNull(),
    erpnextItemCode: varchar('erpnext_item_code', { length: 140 }).notNull().default(''),
    brand: varchar('brand', { length: 80 }).notNull(),
    modelNo: varchar('model_no', { length: 80 }).notNull(),
    serialNo: varchar('serial_no', { length: 80 }).notNull().default(''),
    locationDetail: varchar('location_detail', { length: 200 }).notNull().default(''),
    parentAssetId: bigint('parent_asset_id', { mode: 'number' }).references((): AnyPgColumn => assets.id, {
      onDelete: 'restrict',
    }),
    ipAddress: varchar('ip_address', { length: 45 }).notNull().default(''),
    installedOn: date('installed_on', { mode: 'string' }),
    erpnextSo: varchar('erpnext_so', { length: 140 }).notNull().default(''),
    warrantyEnd: date('warranty_end', { mode: 'string' }),
    // The AMC contract covering this asset (module 1.5)
    amcId: bigint('amc_id', { mode: 'number' }).references((): AnyPgColumn => amcContracts.id, { onDelete: 'restrict' }),
    status: varchar('status', { length: 20 }).notNull().default('Active'),
    // Where the asset came from: Manual | ERPNext Delivery Note
    source: varchar('source', { length: 30 }).notNull().default('Manual'),
    // Name shown in HelpDesk Pro (starts as the ERPNext item name; editable here)
    assetName: varchar('asset_name', { length: 200 }).notNull().default(''),
    floorId: bigint('floor_id', { mode: 'number' }).references(() => siteFloors.id, { onDelete: 'set null' }),
    remarks: text('remarks').notNull().default(''),
    // ---- From the ERPNext Delivery Note (refreshed by the import; never edited here) ----
    itemName: varchar('item_name', { length: 200 }).notNull().default(''),
    itemGroup: varchar('item_group', { length: 140 }).notNull().default(''),
    description: text('description').notNull().default(''),
    batchNo: varchar('batch_no', { length: 140 }).notNull().default(''),
    deliveredQty: numeric('delivered_qty', { precision: 14, scale: 3, mode: 'number' }),
    uom: varchar('uom', { length: 40 }).notNull().default(''),
    erpDeliveryNote: varchar('erp_delivery_note', { length: 140 }),
    erpDnItem: varchar('erp_dn_item', { length: 140 }),
    deliveryDate: date('delivery_date', { mode: 'string' }),
    erpProject: varchar('erp_project', { length: 140 }).notNull().default(''),
    erpSyncedAt: timestamp('erp_synced_at', { withTimezone: true }),
    ...audit,
  },
  (t) => [
    index('assets_customer_idx').on(t.customerId),
    index('assets_dn_idx').on(t.erpDeliveryNote),
    // One asset per Delivery Note row and serial number (blank serial: one per row). Removed assets count too.
    uniqueIndex('assets_dn_row_serial').on(t.erpDnItem, sql`lower(${t.serialNo})`).where(sql`${t.erpDnItem} is not null`),
    index('assets_site_idx').on(t.siteId),
    index('assets_parent_idx').on(t.parentAssetId),
    index('assets_category_idx').on(t.category),
    index('assets_ip_idx').on(t.ipAddress),
    index('assets_amc_idx').on(t.amcId),
    // The same serial number of the same brand cannot be registered twice
    uniqueIndex('assets_serial_per_brand')
      .on(sql`lower(${t.brand})`, sql`lower(${t.serialNo})`)
      .where(sql`${t.serialNo} <> '' and ${t.deletedAt} is null`),
    check('assets_warranty_after_install', sql`${t.warrantyEnd} is null or ${t.installedOn} is null or ${t.warrantyEnd} >= ${t.installedOn}`),
    check('assets_not_own_parent', sql`${t.parentAssetId} is null or ${t.parentAssetId} <> ${t.id}`),
  ],
);

/** Running numbers for document codes that restart each year (e.g. AMC-2026-001). */
export const docCounters = pgTable('doc_counters', {
  key: varchar('key', { length: 40 }).primaryKey(),
  last: integer('last').notNull(),
});

export const AMC_CONTRACT_TYPES = ['Comprehensive', 'Non-comprehensive', 'Labour only'] as const;
export type AmcContractType = (typeof AMC_CONTRACT_TYPES)[number];

/** 1.5 AMC Contract: an annual maintenance contract with a customer. */
export const amcContracts = pgTable(
  'amc_contracts',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    contractNo: varchar('contract_no', { length: 20 }).notNull().unique(),
    customerId: bigint('customer_id', { mode: 'number' })
      .notNull()
      .references(() => customers.id, { onDelete: 'restrict' }),
    contractType: varchar('contract_type', { length: 30 }).notNull(),
    startDate: date('start_date', { mode: 'string' }).notNull(),
    endDate: date('end_date', { mode: 'string' }).notNull(),
    contractValue: numeric('contract_value', { precision: 14, scale: 2, mode: 'number' }).notNull(),
    categories: text('categories').array().notNull(),
    pmVisitsPerYear: integer('pm_visits_per_year').notNull(),
    partsCovered: boolean('parts_covered').notNull().default(false),
    // SLA Policy for this customer's tickets under the contract (blank = default policy)
    slaPolicyId: bigint('sla_policy_id', { mode: 'number' }).references((): AnyPgColumn => slaPolicies.id, { onDelete: 'restrict' }),
    erpnextSo: varchar('erpnext_so', { length: 140 }).notNull().default(''),
    renewalAlertDays: integer('renewal_alert_days').notNull().default(30),
    notes: text('notes').notNull().default(''),
    // Draft = being prepared, not yet in force (and the only kind that can be removed)
    isDraft: boolean('is_draft').notNull().default(true),
    renewedFromId: bigint('renewed_from_id', { mode: 'number' }).references((): AnyPgColumn => amcContracts.id, {
      onDelete: 'restrict',
    }),
    renewedById: bigint('renewed_by_id', { mode: 'number' }).references((): AnyPgColumn => amcContracts.id, {
      onDelete: 'restrict',
    }),
    ...audit,
  },
  (t) => [
    index('amc_customer_idx').on(t.customerId),
    index('amc_end_date_idx').on(t.endDate),
    check('amc_dates_check', sql`${t.endDate} >= ${t.startDate}`),
    check('amc_value_check', sql`${t.contractValue} >= 0`),
    check('amc_pm_visits_check', sql`${t.pmVisitsPerYear} between 0 and 52`),
    check('amc_alert_days_check', sql`${t.renewalAlertDays} between 0 and 365`),
    check('amc_categories_check', sql`cardinality(${t.categories}) > 0`),
  ],
);

/** Sites covered by an AMC contract (one contract can cover several sites). */
export const amcContractSites = pgTable(
  'amc_contract_sites',
  {
    contractId: bigint('contract_id', { mode: 'number' })
      .notNull()
      .references(() => amcContracts.id, { onDelete: 'cascade' }),
    siteId: bigint('site_id', { mode: 'number' })
      .notNull()
      .references(() => sites.id, { onDelete: 'restrict' }),
  },
  (t) => [primaryKey({ columns: [t.contractId, t.siteId] }), index('amc_sites_site_idx').on(t.siteId)],
);

export const ENGINEER_STATUSES = ['Active', 'On leave', 'Left'] as const;
export type EngineerStatus = (typeof ENGINEER_STATUSES)[number];
export const SKILL_LEVELS = [1, 2, 3] as const;

/** Skill master (1.6): what an engineer can do. Category matches asset categories. */
export const skills = pgTable(
  'skills',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    name: varchar('name', { length: 80 }).notNull(),
    category: varchar('category', { length: 40 }).notNull(),
    isActive: boolean('is_active').notNull().default(true),
    ...audit,
  },
  (t) => [
    uniqueIndex('skills_name_unique').on(sql`lower(${t.name})`).where(sql`${t.deletedAt} is null`),
  ],
);

/** 1.6 Engineer: field / service engineer who gets jobs. */
export const engineers = pgTable(
  'engineers',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    engineerName: varchar('engineer_name', { length: 140 }).notNull(),
    erpnextEmployeeId: varchar('erpnext_employee_id', { length: 140 }).notNull(),
    lystlocEmployeeId: varchar('lystloc_employee_id', { length: 60 }).notNull().default(''),
    mobile: varchar('mobile', { length: 20 }).notNull(),
    whatsapp: varchar('whatsapp', { length: 20 }).notNull().default(''),
    designation: varchar('designation', { length: 140 }).notNull().default(''),
    baseZoneId: bigint('base_zone_id', { mode: 'number' })
      .notNull()
      .references(() => zones.id, { onDelete: 'restrict' }),
    canLead: boolean('can_lead').notNull().default(false),
    maxJobsPerDay: integer('max_jobs_per_day').notNull().default(4),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    status: varchar('status', { length: 20 }).notNull().default('Active'),
    // Travel allowance starts here (blank = the office in Travel Settings)
    baseLabel: varchar('base_label', { length: 140 }).notNull().default(''),
    baseLatitude: numeric('base_latitude', { precision: 9, scale: 6, mode: 'number' }),
    baseLongitude: numeric('base_longitude', { precision: 9, scale: 6, mode: 'number' }),
    // Last known position (app or Lystloc)
    lastLatitude: numeric('last_latitude', { precision: 9, scale: 6, mode: 'number' }),
    lastLongitude: numeric('last_longitude', { precision: 9, scale: 6, mode: 'number' }),
    lastAccuracyM: integer('last_accuracy_m'),
    lastSpeedKmh: numeric('last_speed_kmh', { precision: 6, scale: 1, mode: 'number' }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    lastSource: varchar('last_source', { length: 10 }),
    lastAddress: varchar('last_address', { length: 300 }).notNull().default(''), // from Lystloc live tracking
    // ---- ERPNext Employee (master; refreshed by the Employee sync, never edited here) ----
    source: varchar('source', { length: 20 }).notNull().default('Manual'), // Manual | ERPNext
    department: varchar('department', { length: 140 }).notNull().default(''),
    company: varchar('company', { length: 140 }).notNull().default(''),
    officialEmail: varchar('official_email', { length: 200 }).notNull().default(''),
    employmentStatus: varchar('employment_status', { length: 30 }).notNull().default(''), // ERPNext: Active / Inactive / Suspended / Left
    dateOfJoining: date('date_of_joining', { mode: 'string' }),
    branch: varchar('branch', { length: 140 }).notNull().default(''),
    reportsTo: varchar('reports_to', { length: 140 }).notNull().default(''), // ERPNext Employee ID
    reportsToName: varchar('reports_to_name', { length: 140 }).notNull().default(''),
    erpUserId: varchar('erp_user_id', { length: 200 }).notNull().default(''),
    imageUrl: varchar('image_url', { length: 500 }).notNull().default(''),
    erpSyncedAt: timestamp('erp_synced_at', { withTimezone: true }),
    erpSyncStatus: varchar('erp_sync_status', { length: 30 }).notNull().default(''), // Synced | Left in ERPNext | Not an engineer designation
    deactivatedBySync: boolean('deactivated_by_sync').notNull().default(false),
    // Synced with a blank mobile or the default zone: the team fills these in here
    detailsPending: boolean('details_pending').notNull().default(false),
    ...audit,
  },
  (t) => [
    index('engineers_zone_idx').on(t.baseZoneId),
    index('engineers_name_idx').on(t.engineerName),
    uniqueIndex('engineers_erpnext_id_unique').on(sql`lower(${t.erpnextEmployeeId})`).where(sql`${t.deletedAt} is null`),
    uniqueIndex('engineers_lystloc_id_unique')
      .on(sql`lower(${t.lystlocEmployeeId})`)
      .where(sql`${t.lystlocEmployeeId} <> '' and ${t.deletedAt} is null`),
    // Blank allowed for engineers synced from ERPNext without a mobile (filled in later)
    uniqueIndex('engineers_mobile_unique').on(t.mobile).where(sql`${t.deletedAt} is null and ${t.mobile} <> ''`),
    uniqueIndex('engineers_user_unique').on(t.userId).where(sql`${t.userId} is not null and ${t.deletedAt} is null`),
    check('engineers_max_jobs_check', sql`${t.maxJobsPerDay} between 1 and 20`),
  ],
);

/** Engineer's skills (child table): one row per skill, level 1-3. */
export const engineerSkills = pgTable(
  'engineer_skills',
  {
    engineerId: bigint('engineer_id', { mode: 'number' })
      .notNull()
      .references(() => engineers.id, { onDelete: 'cascade' }),
    skillId: bigint('skill_id', { mode: 'number' })
      .notNull()
      .references(() => skills.id, { onDelete: 'restrict' }),
    /** 1 Beginner · 2 Intermediate · 3 Advanced · 4 Expert */
    level: integer('level').notNull(),
    yearsExperience: numeric('years_experience', { precision: 4, scale: 1, mode: 'number' }),
    isCertified: boolean('is_certified').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    remarks: varchar('remarks', { length: 300 }).notNull().default(''),
  },
  (t) => [
    primaryKey({ columns: [t.engineerId, t.skillId] }),
    index('engineer_skills_skill_idx').on(t.skillId),
    check('engineer_skills_level_check', sql`${t.level} between 1 and 4`),
    check('engineer_skills_years_check', sql`${t.yearsExperience} is null or ${t.yearsExperience} between 0 and 60`),
  ],
);

/** Skills an administrator marked as related / equivalent (both ways), e.g. Projector ~ Display Systems. */
export const skillRelations = pgTable(
  'skill_relations',
  {
    skillId: bigint('skill_id', { mode: 'number' })
      .notNull()
      .references(() => skills.id, { onDelete: 'cascade' }),
    relatedSkillId: bigint('related_skill_id', { mode: 'number' })
      .notNull()
      .references(() => skills.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.skillId, t.relatedSkillId] }), check('skill_relations_not_self', sql`${t.skillId} <> ${t.relatedSkillId}`)],
);

export const PRIORITIES = ['P1', 'P2', 'P3', 'P4'] as const;
export type Priority = (typeof PRIORITIES)[number];

/** 1.7 Ticket Category: two levels (category > sub-category). */
export const ticketCategories = pgTable(
  'ticket_categories',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    categoryName: varchar('category_name', { length: 80 }).notNull(),
    // Blank = top level; otherwise the top-level category this sits under
    parentId: bigint('parent_id', { mode: 'number' }).references((): AnyPgColumn => ticketCategories.id, { onDelete: 'restrict' }),
    defaultPriority: varchar('default_priority', { length: 2 }).$type<Priority>().notNull(),
    skillId: bigint('skill_id', { mode: 'number' }).references(() => skills.id, { onDelete: 'restrict' }),
    estHours: numeric('est_hours', { precision: 5, scale: 2, mode: 'number' }),
    isActive: boolean('is_active').notNull().default(true),
    ...audit,
  },
  (t) => [
    index('ticket_categories_parent_idx').on(t.parentId),
    // No two categories with the same name at the same level (any letter case)
    uniqueIndex('ticket_categories_name_unique')
      .on(sql`coalesce(${t.parentId}, 0)`, sql`lower(${t.categoryName})`)
      .where(sql`${t.deletedAt} is null`),
    check('ticket_categories_priority_check', sql`${t.defaultPriority} in ('P1', 'P2', 'P3', 'P4')`),
    check('ticket_categories_hours_check', sql`${t.estHours} is null or (${t.estHours} > 0 and ${t.estHours} <= 200)`),
    check('ticket_categories_not_own_parent', sql`${t.parentId} is null or ${t.parentId} <> ${t.id}`),
  ],
);

/** 1.8 SLA Policy: one per service level (e.g. Standard, Premium AMC). */
export const slaPolicies = pgTable(
  'sla_policies',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    policyName: varchar('policy_name', { length: 80 }).notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    notes: text('notes').notNull().default(''),
    ...audit,
  },
  (t) => [
    uniqueIndex('sla_policies_name_unique').on(sql`lower(${t.policyName})`).where(sql`${t.deletedAt} is null`),
    // Only one default policy (used when no AMC applies)
    uniqueIndex('sla_policies_one_default').on(t.isDefault).where(sql`${t.isDefault} and ${t.deletedAt} is null`),
  ],
);

/** One row per priority (P1-P4) of a policy. */
export const slaPolicyRules = pgTable(
  'sla_policy_rules',
  {
    policyId: bigint('policy_id', { mode: 'number' })
      .notNull()
      .references(() => slaPolicies.id, { onDelete: 'cascade' }),
    priority: varchar('priority', { length: 2 }).$type<Priority>().notNull(),
    responseHrs: numeric('response_hrs', { precision: 6, scale: 2, mode: 'number' }).notNull(),
    resolutionHrs: numeric('resolution_hrs', { precision: 6, scale: 2, mode: 'number' }).notNull(),
    // Off = clock runs 24x7 (e.g. P1)
    businessHoursOnly: boolean('business_hours_only').notNull().default(true),
    // Saturday counts as a working day for this priority (urgent work)
    includeSaturday: boolean('include_saturday').notNull().default(false),
    escalateL1UserId: integer('escalate_l1_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    escalateL2UserId: integer('escalate_l2_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
  },
  (t) => [
    primaryKey({ columns: [t.policyId, t.priority] }),
    check('sla_rules_priority_check', sql`${t.priority} in ('P1', 'P2', 'P3', 'P4')`),
    check('sla_rules_hours_check', sql`${t.responseHrs} > 0 and ${t.resolutionHrs} >= ${t.responseHrs} and ${t.resolutionHrs} <= 2160`),
  ],
);

/** Working hours per weekday (0 = Sunday ... 6 = Saturday). Used by the SLA clock. */
export const businessHours = pgTable(
  'business_hours',
  {
    dayOfWeek: integer('day_of_week').primaryKey(),
    isWorking: boolean('is_working').notNull(),
    startTime: varchar('start_time', { length: 5 }).notNull(), // HH:MM
    endTime: varchar('end_time', { length: 5 }).notNull(),
    updatedBy: integer('updated_by').references(() => users.id, { onDelete: 'set null' }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('business_hours_day_check', sql`${t.dayOfWeek} between 0 and 6`),
    check('business_hours_time_check', sql`${t.startTime} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' and ${t.endTime} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' and ${t.endTime} > ${t.startTime}`),
  ],
);

/** Holidays: the SLA clock stops on these days. From ERPNext Holiday List or added here. */
export const holidays = pgTable(
  'holidays',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    holidayDate: date('holiday_date', { mode: 'string' }).notNull().unique(),
    description: varchar('description', { length: 140 }).notNull().default(''),
    source: varchar('source', { length: 10 }).notNull().default('manual'), // manual | erpnext
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [check('holidays_source_check', sql`${t.source} in ('manual', 'erpnext')`)],
);

export const TICKET_SOURCES = ['Phone', 'WhatsApp', 'Email', 'Walk-in', 'Portal', 'Internal'] as const;
export const TICKET_STATUSES = [
  'New', 'Acknowledged', 'In Progress', 'Visit Required', 'On Hold: Customer', 'On Hold: Material', 'Resolved', 'Closed', 'Cancelled',
] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];
export const COVERAGES = ['Warranty', 'AMC', 'Chargeable'] as const;
export type Coverage = (typeof COVERAGES)[number];
export const CHARGE_TYPES = ['Free (AMC)', 'Free (Warranty)', 'Visit charge', 'Quoted'] as const;
/** Set by coverage, never chosen. Chargeable types are an editable list (Dropdown Options → Charge Type). */
export const FREE_CHARGE_TYPES = ['Free (AMC)', 'Free (Warranty)'] as const;
export const CHARGEABLE_TYPES = ['Visit charge', 'Quoted'] as const;
export type ChargeType = string;
export const RESOLUTION_TYPES = ['Fixed remotely', 'Fixed on site', 'Duplicate', 'Out of scope', 'Cancelled by customer'] as const;
export const SLA_STATUSES = ['On track', 'At risk', 'Breached', 'Met'] as const;
export type SlaStatus = (typeof SLA_STATUSES)[number];

const inList = (col: AnyPgColumn, list: readonly string[]) => sql`${col} in (${sql.raw(list.map((v) => `'${v}'`).join(', '))})`;

/** 1.9 Ticket: the main record. */
export const tickets = pgTable(
  'tickets',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    ticketNo: varchar('ticket_no', { length: 20 }).notNull().unique(),
    source: varchar('source', { length: 20 }).notNull(),
    customerId: bigint('customer_id', { mode: 'number' }).notNull().references(() => customers.id, { onDelete: 'restrict' }),
    siteId: bigint('site_id', { mode: 'number' }).notNull().references(() => sites.id, { onDelete: 'restrict' }),
    contactId: bigint('contact_id', { mode: 'number' }).notNull().references(() => contacts.id, { onDelete: 'restrict' }),
    callerName: varchar('caller_name', { length: 140 }).notNull().default(''),
    callerMobile: varchar('caller_mobile', { length: 20 }).notNull().default(''),
    affectedCount: integer('affected_count'),
    categoryId: bigint('category_id', { mode: 'number' }).notNull().references(() => ticketCategories.id, { onDelete: 'restrict' }),
    subcategoryId: bigint('subcategory_id', { mode: 'number' }).notNull().references(() => ticketCategories.id, { onDelete: 'restrict' }),
    subject: varchar('subject', { length: 120 }).notNull(),
    description: text('description').notNull(),
    amcId: bigint('amc_id', { mode: 'number' }).references(() => amcContracts.id, { onDelete: 'restrict' }),
    coverage: varchar('coverage', { length: 20 }).$type<Coverage>().notNull(),
    coverageOverridden: boolean('coverage_overridden').notNull().default(false),
    priority: varchar('priority', { length: 2 }).$type<Priority>().notNull(),
    slaPolicyId: bigint('sla_policy_id', { mode: 'number' }).notNull().references(() => slaPolicies.id, { onDelete: 'restrict' }),
    responseDueAt: timestamp('response_due_at', { withTimezone: true }).notNull(),
    resolutionDueAt: timestamp('resolution_due_at', { withTimezone: true }).notNull(),
    firstResponseAt: timestamp('first_response_at', { withTimezone: true }),
    slaStatus: varchar('sla_status', { length: 20 }).$type<SlaStatus>().notNull().default('On track'),
    // Time spent in "On Hold: Customer" (office minutes for office-hours priorities); the clock pauses
    slaPausedMinutes: integer('sla_paused_minutes').notNull().default(0),
    holdStartedAt: timestamp('hold_started_at', { withTimezone: true }),
    status: varchar('status', { length: 30 }).$type<TicketStatus>().notNull().default('New'),
    agentId: integer('agent_id').references(() => users.id, { onDelete: 'restrict' }),
    /** Timestamp when the current agentId was assigned; null when unassigned or for historical records with unknown assignment time. */
    assignedAt: timestamp('assigned_at', { withTimezone: true }),
    chargeType: varchar('charge_type', { length: 40 }).notNull(),
    serviceCharge: numeric('service_charge', { precision: 12, scale: 2, mode: 'number' }),
    visitNeeded: boolean('visit_needed').notNull().default(false),
    resolutionType: varchar('resolution_type', { length: 30 }),
    resolutionNotes: text('resolution_notes').notNull().default(''),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    reopenCount: integer('reopen_count').notNull().default(0),
    feedbackRating: integer('feedback_rating'),
    feedbackComment: text('feedback_comment').notNull().default(''),
    feedbackAt: timestamp('feedback_at', { withTimezone: true }),
    // Customer feedback: feedbackRating = service quality; experience = overall experience (1-5)
    feedbackExperience: integer('feedback_experience'),
    feedbackSource: varchar('feedback_source', { length: 20 }), // 'Staff' | 'Customer link'
    feedbackBy: varchar('feedback_by', { length: 140 }).notNull().default(''),
    feedbackToken: varchar('feedback_token', { length: 64 }).unique(), // customer's feedback link
    // ERPNext Project of this work order (ERPNext Project ID); visits and reports follow it through the work order
    projectId: varchar('project_id', { length: 140 }).references((): AnyPgColumn => erpProjects.name, { onUpdate: 'cascade' }),
    projectSetAt: timestamp('project_set_at', { withTimezone: true }),
    projectSetBy: integer('project_set_by'),
    /** Why a project of another customer was used (empty when it matches). */
    projectMismatchReason: text('project_mismatch_reason').notNull().default(''),
    parentTicketId: bigint('parent_ticket_id', { mode: 'number' }).references((): AnyPgColumn => tickets.id, { onDelete: 'restrict' }),
    fsmWoId: varchar('fsm_wo_id', { length: 60 }).notNull().default(''),
    /** Serial number of the item the complaint is about, verified against ERPNext (copy of the check at logging time). */
    floorId: bigint('floor_id', { mode: 'number' }).references(() => siteFloors.id, { onDelete: 'restrict' }),
    serialNo: varchar('serial_no', { length: 140 }).notNull().default(''),
    serialInfo: jsonb('serial_info').$type<SerialSnapshot | null>(),
    // ---- Two-way sync with ERPNext (Maintenance Visit) ----
    /** The ERPNext Maintenance Visit that mirrors this work order (one per work order, never two). */
    erpMvName: varchar('erp_mv_name', { length: 140 }),
    /** Where the work order was first created: 'helpdesk' or 'erpnext'. */
    erpSource: varchar('erp_source', { length: 10 }).notNull().default('helpdesk'),
    /** Old work order approved for sending in the initial sync. */
    erpInclude: boolean('erp_include').notNull().default(false),
    /** null = not synced (before the sync start); pending | synced | failed | skipped | conflict */
    erpSyncStatus: varchar('erp_sync_status', { length: 12 }),
    erpSyncedAt: timestamp('erp_synced_at', { withTimezone: true }),
    erpSyncError: text('erp_sync_error').notNull().default(''),
    erpAttempts: integer('erp_attempts').notNull().default(0),
    erpNextRetryAt: timestamp('erp_next_retry_at', { withTimezone: true }),
    /** Hash of the fields last sent: a change in HelpDesk Pro shows up as a different hash. */
    erpPayloadHash: varchar('erp_payload_hash', { length: 64 }),
    /** Hash of the data of the last failed try: unchanged data that failed for a data reason is not sent again. */
    erpAttemptHash: varchar('erp_attempt_hash', { length: 64 }),
    /** The values last written to ERPNext, to tell an edit made in ERPNext since (a conflict). */
    erpPushed: jsonb('erp_pushed').$type<Record<string, unknown> | null>(),
    erpDocstatus: integer('erp_docstatus'),
    ...audit,
  },
  (t) => [
    uniqueIndex('tickets_erp_mv_unique').on(t.erpMvName),
    index('tickets_erp_sync_idx').on(t.erpSyncStatus),
    index('tickets_project_idx').on(t.projectId),
    index('tickets_customer_idx').on(t.customerId),
    index('tickets_site_idx').on(t.siteId),
    index('tickets_status_idx').on(t.status),
    index('tickets_agent_idx').on(t.agentId),
    index('tickets_assigned_at_idx').on(t.assignedAt),
    index('tickets_created_idx').on(t.createdAt),
    check('tickets_status_check', inList(t.status, TICKET_STATUSES)),
    check('tickets_coverage_check', inList(t.coverage, COVERAGES)),
    check('tickets_priority_check', sql`${t.priority} in ('P1', 'P2', 'P3', 'P4')`),
    check('tickets_sla_status_check', inList(t.slaStatus, SLA_STATUSES)),
    check('tickets_rating_check', sql`${t.feedbackRating} is null or ${t.feedbackRating} between 1 and 5`),
    check('tickets_experience_check', sql`${t.feedbackExperience} is null or ${t.feedbackExperience} between 1 and 5`),
    check('tickets_affected_check', sql`${t.affectedCount} is null or ${t.affectedCount} >= 0`),
    check('tickets_charge_value_check', sql`${t.serviceCharge} is null or ${t.serviceCharge} >= 0`),
    check('tickets_not_own_parent', sql`${t.parentTicketId} is null or ${t.parentTicketId} <> ${t.id}`),
  ],
);

/** Assets affected by a ticket (only the ticket site's assets). */
export const ticketAssets = pgTable(
  'ticket_assets',
  {
    ticketId: bigint('ticket_id', { mode: 'number' }).notNull().references(() => tickets.id, { onDelete: 'cascade' }),
    assetId: bigint('asset_id', { mode: 'number' }).notNull().references(() => assets.id, { onDelete: 'restrict' }),
  },
  (t) => [primaryKey({ columns: [t.ticketId, t.assetId] }), index('ticket_assets_asset_idx').on(t.assetId)],
);

export const ACTIVITY_TYPES = ['Note', 'Call', 'WhatsApp', 'Email', 'Status change', 'Assignment', 'System'] as const;

/** 1.11 Ticket Activity: the timeline. Status changes, assignments and overrides write here. */
export const ticketActivities = pgTable(
  'ticket_activities',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    ticketId: bigint('ticket_id', { mode: 'number' }).notNull().references(() => tickets.id, { onDelete: 'cascade' }),
    activityType: varchar('activity_type', { length: 20 }).notNull(),
    message: text('message').notNull(),
    isPublic: boolean('is_public').notNull().default(false),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('ticket_activities_ticket_idx').on(t.ticketId, t.createdAt), check('ticket_activities_type_check', inList(t.activityType, ACTIVITY_TYPES))],
);

export const ATTACHMENT_MODULES = ['Ticket', 'Asset', 'AMC', 'Site', 'Call', 'Customer', 'Engineer'] as const;
export type AttachmentModule = (typeof ATTACHMENT_MODULES)[number];
export const FILE_TYPES = ['Photo', 'Video', 'Document'] as const;

/** 1.12 Attachment: a file kept on the server, linked to a ticket, asset, AMC or site. */
export const attachments = pgTable(
  'attachments',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    refModule: varchar('ref_module', { length: 10 }).$type<AttachmentModule>().notNull(),
    refId: bigint('ref_id', { mode: 'number' }).notNull(),
    filePath: varchar('file_path', { length: 255 }).notNull().unique(), // inside UPLOAD_DIR
    fileName: varchar('file_name', { length: 255 }).notNull(), // original name, for download
    fileType: varchar('file_type', { length: 10 }).$type<(typeof FILE_TYPES)[number]>().notNull(),
    mimeType: varchar('mime_type', { length: 100 }).notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    caption: varchar('caption', { length: 300 }).notNull().default(''),
    uploadedBy: integer('uploaded_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('attachments_ref_idx').on(t.refModule, t.refId),
    check('attachments_module_check', inList(t.refModule, ATTACHMENT_MODULES)),
    check('attachments_type_check', inList(t.fileType, FILE_TYPES)),
    check('attachments_size_check', sql`${t.sizeBytes} > 0`),
  ],
);

// ---- 1.13 Roles and permissions (ERPNext style) ---------------------------------

/** A role, e.g. "Support Agent". Admin is a system role with every permission. */
export const roles = pgTable(
  'roles',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 60 }).notNull(),
    description: varchar('description', { length: 300 }).notNull().default(''),
    isSystem: boolean('is_system').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    ...timestamps,
  },
  (t) => [uniqueIndex('roles_name_unique').on(sql`lower(${t.name})`)],
);

/** Roles a user has (a user can have many). */
export const userRoles = pgTable(
  'user_roles',
  {
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    roleId: integer('role_id').notNull().references(() => roles.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.roleId] }), index('user_roles_role_idx').on(t.roleId)],
);

/** A named set of roles, e.g. "Business Developer" = Sales User + Support Team. */
export const roleProfiles = pgTable(
  'role_profiles',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 60 }).notNull(),
    description: varchar('description', { length: 300 }).notNull().default(''),
    ...timestamps,
  },
  (t) => [uniqueIndex('role_profiles_name_unique').on(sql`lower(${t.name})`)],
);

export const roleProfileRoles = pgTable(
  'role_profile_roles',
  {
    profileId: integer('profile_id').notNull().references(() => roleProfiles.id, { onDelete: 'cascade' }),
    roleId: integer('role_id').notNull().references(() => roles.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.profileId, t.roleId] })],
);

/** Role Permission Manager: what a role may do on a document type. */
export const docPermissions = pgTable(
  'doc_permissions',
  {
    id: serial('id').primaryKey(),
    roleId: integer('role_id').notNull().references(() => roles.id, { onDelete: 'cascade' }),
    doctype: varchar('doctype', { length: 40 }).notNull(),
    actions: text('actions').array().notNull().default(sql`'{}'::text[]`),
    // ERPNext "Only If Creator": only records the user created (tickets: or is assigned to)
    onlyIfOwner: boolean('only_if_owner').notNull().default(false),
    /** Permission level: 0 = the document; 1, 2 ... = groups of sensitive fields (read / write only). */
    permlevel: integer('permlevel').notNull().default(0),
    isEnabled: boolean('is_enabled').notNull().default(true),
    /** Added by an administrator (not part of the original setup). */
    isCustom: boolean('is_custom').notNull().default(false),
    createdBy: integer('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedBy: integer('updated_by'), // who changed it last (no link, so it survives user clean-ups)
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('doc_permissions_role_doctype_level_unique').on(t.roleId, t.doctype, t.permlevel), index('doc_permissions_doctype_idx').on(t.doctype), check('doc_permissions_level_check', sql`${t.permlevel} between 0 and 9`)],
);

/** Names of permission levels per document type (level 0 is always "Document"). */
export const permissionLevels = pgTable(
  'permission_levels',
  {
    id: serial('id').primaryKey(),
    doctype: varchar('doctype', { length: 40 }).notNull(),
    level: integer('level').notNull(),
    name: varchar('name', { length: 60 }).notNull(),
    description: varchar('description', { length: 300 }).notNull().default(''),
  },
  (t) => [uniqueIndex('permission_levels_unique').on(t.doctype, t.level), check('permission_levels_level_check', sql`${t.level} between 1 and 9`)],
);

/** Which permission level a protected field belongs to (fields not listed are level 0). */
export const permissionLevelFields = pgTable(
  'permission_level_fields',
  {
    id: serial('id').primaryKey(),
    doctype: varchar('doctype', { length: 40 }).notNull(),
    fieldName: varchar('field_name', { length: 60 }).notNull(),
    permlevel: integer('permlevel').notNull(),
  },
  (t) => [uniqueIndex('permission_level_fields_unique').on(t.doctype, t.fieldName), check('permission_level_fields_level_check', sql`${t.permlevel} between 0 and 9`)],
);

/** The original permission setup ("Restore Original Permissions" goes back to this). Stored by role name. */
export const permissionDefaults = pgTable(
  'permission_defaults',
  {
    id: serial('id').primaryKey(),
    roleName: varchar('role_name', { length: 60 }).notNull(),
    doctype: varchar('doctype', { length: 40 }).notNull(),
    permlevel: integer('permlevel').notNull().default(0),
    actions: text('actions').array().notNull().default(sql`'{}'::text[]`),
    onlyIfOwner: boolean('only_if_owner').notNull().default(false),
  },
  (t) => [uniqueIndex('permission_defaults_unique').on(t.roleName, t.doctype, t.permlevel)],
);

/** Full copy of the permission rules taken before a restore (and on request): the way back. */
export const permissionSnapshots = pgTable('permission_snapshots', {
  id: serial('id').primaryKey(),
  reason: varchar('reason', { length: 300 }).notNull().default(''),
  data: jsonb('data').$type<{ roleName: string; doctype: string; permlevel: number; actions: string[]; onlyIfOwner: boolean; isEnabled: boolean; isCustom: boolean }[]>().notNull(),
  takenBy: integer('taken_by'),
  takenAt: timestamp('taken_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Every change to roles, permission rules, levels, user roles and restores. */
export const permissionAuditLogs = pgTable(
  'permission_audit_logs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    changedBy: integer('changed_by'),
    action: varchar('action', { length: 40 }).notNull(),
    targetType: varchar('target_type', { length: 30 }).notNull(),
    target: varchar('target', { length: 200 }).notNull().default(''),
    doctype: varchar('doctype', { length: 40 }),
    previousValues: jsonb('previous_values'),
    newValues: jsonb('new_values'),
    remarks: varchar('remarks', { length: 500 }).notNull().default(''),
    ip: varchar('ip', { length: 60 }).notNull().default(''),
    changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('permission_audit_logs_at_idx').on(t.changedAt), index('permission_audit_logs_doctype_idx').on(t.doctype)],
);

// ---- Phase 2: Call Planner ------------------------------------------------------

export const CALL_TYPES = ['Complaint', 'AMC Visit', 'Warranty', 'Installation', 'Inspection', 'Preventive Maintenance'] as const;
export const CALL_STATUSES = ['Pending Assignment', 'Scheduled', 'In Progress', 'Reschedule Required', 'Awaiting Material', 'Awaiting Approval', 'Completed', 'Cancelled'] as const;
export const RESCHEDULE_BY = ['Customer', 'Engineer', 'Office'] as const;
export const LEAVE_REASONS = ['More time needed', 'Customer not available', 'Material needed', 'Site not ready', 'Other'] as const;
export type CallStatus = (typeof CALL_STATUSES)[number];
export const MATERIAL_STATUSES = ['Not required', 'Required', 'Pending', 'Available'] as const;
export const APPROVAL_STATUSES = ['Not needed', 'Pending', 'Approved', 'Rejected'] as const;
export const APPROVAL_METHODS = ['Phone', 'WhatsApp', 'Email', 'Signed document', 'In person'] as const;
export const INVOICE_STATUSES = ['Not invoiced', 'Invoiced', 'Not billable'] as const;
export const PAYMENT_STATUSES = ['Unpaid', 'Part paid', 'Paid', 'Not applicable'] as const;
export const CHARGE_LINE_TYPES = ['Visit charge', 'Special service', 'Labour', 'Travel', 'Transportation', 'Material', 'Additional visit', 'Discount'] as const;

/** A service call = one planned site visit. A ticket can have several (follow-ups, extra work). */
export const serviceCalls = pgTable(
  'service_calls',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    callNo: varchar('call_no', { length: 20 }).notNull().unique(),
    ticketId: bigint('ticket_id', { mode: 'number' }).references(() => tickets.id, { onDelete: 'restrict' }),
    parentCallId: bigint('parent_call_id', { mode: 'number' }).references((): AnyPgColumn => serviceCalls.id, { onDelete: 'set null' }),
    callType: varchar('call_type', { length: 30 }).notNull(),
    customerId: bigint('customer_id', { mode: 'number' }).notNull().references(() => customers.id, { onDelete: 'restrict' }),
    siteId: bigint('site_id', { mode: 'number' }).notNull().references(() => sites.id, { onDelete: 'restrict' }),
    contactId: bigint('contact_id', { mode: 'number' }).references(() => contacts.id, { onDelete: 'set null' }),
    categoryId: bigint('category_id', { mode: 'number' }).notNull().references(() => ticketCategories.id, { onDelete: 'restrict' }),
    subject: varchar('subject', { length: 120 }).notNull(),
    description: text('description').notNull().default(''),
    priority: varchar('priority', { length: 2 }).$type<Priority>().notNull(),
    coverage: varchar('coverage', { length: 20 }).$type<Coverage>().notNull(),
    amcId: bigint('amc_id', { mode: 'number' }).references(() => amcContracts.id, { onDelete: 'restrict' }),
    status: varchar('status', { length: 30 }).$type<CallStatus>().notNull().default('Pending Assignment'),
    scheduledDate: date('scheduled_date', { mode: 'string' }),
    slotStart: varchar('slot_start', { length: 5 }), // HH:MM
    slotEnd: varchar('slot_end', { length: 5 }),
    estHours: numeric('est_hours', { precision: 5, scale: 2, mode: 'number' }),
    materialStatus: varchar('material_status', { length: 20 }).notNull().default('Not required'),
    materialNotes: text('material_notes').notNull().default(''),
    coordinatorId: integer('coordinator_id').references(() => users.id, { onDelete: 'set null' }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    completedBy: integer('completed_by').references(() => users.id, { onDelete: 'set null' }), // whoever of the team finished it
    workDone: text('work_done').notNull().default(''),
    cancelReason: text('cancel_reason').notNull().default(''),
    // Charges (lines in service_charge_lines)
    chargeType: varchar('charge_type', { length: 40 }).notNull(),
    taxRate: numeric('tax_rate', { precision: 5, scale: 2, mode: 'number' }).notNull().default(18),
    estimatedTotal: numeric('estimated_total', { precision: 12, scale: 2, mode: 'number' }).notNull().default(0),
    approvalStatus: varchar('approval_status', { length: 20 }).notNull().default('Not needed'),
    approvedAmount: numeric('approved_amount', { precision: 12, scale: 2, mode: 'number' }),
    approvedByName: varchar('approved_by_name', { length: 140 }).notNull().default(''),
    approvalMethod: varchar('approval_method', { length: 20 }).notNull().default(''),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    approvalNote: text('approval_note').notNull().default(''),
    actualCharge: numeric('actual_charge', { precision: 12, scale: 2, mode: 'number' }),
    invoiceStatus: varchar('invoice_status', { length: 20 }).notNull().default('Not invoiced'),
    invoiceRef: varchar('invoice_ref', { length: 140 }).notNull().default(''),
    paymentStatus: varchar('payment_status', { length: 20 }).notNull().default('Unpaid'),
    erpnextVisitRef: varchar('erpnext_visit_ref', { length: 140 }).notNull().default(''), // Maintenance Visit (Phase 3)
    trackToken: varchar('track_token', { length: 64 }).unique(), // customer's live-tracking link
    ...audit,
  },
  (t) => [
    index('service_calls_ticket_idx').on(t.ticketId),
    index('service_calls_customer_idx').on(t.customerId),
    index('service_calls_site_idx').on(t.siteId),
    index('service_calls_date_idx').on(t.scheduledDate),
    index('service_calls_status_idx').on(t.status),
    check('service_calls_status_check', inList(t.status, CALL_STATUSES)),
    check('service_calls_material_check', inList(t.materialStatus, MATERIAL_STATUSES)),
    check('service_calls_approval_check', inList(t.approvalStatus, APPROVAL_STATUSES)),
    check('service_calls_invoice_check', inList(t.invoiceStatus, INVOICE_STATUSES)),
    check('service_calls_payment_check', inList(t.paymentStatus, PAYMENT_STATUSES)),
    check('service_calls_coverage_check', inList(t.coverage, COVERAGES)),
    check('service_calls_priority_check', sql`${t.priority} in ('P1', 'P2', 'P3', 'P4')`),
    check('service_calls_slot_check', sql`(${t.slotStart} is null and ${t.slotEnd} is null) or (${t.slotStart} is not null and ${t.slotEnd} is not null and ${t.slotEnd} > ${t.slotStart})`),
    check('service_calls_tax_check', sql`${t.taxRate} between 0 and 50`),
    check('service_calls_scheduled_check', sql`${t.status} in ('Pending Assignment', 'Cancelled') or ${t.scheduledDate} is not null`),
  ],
);

/** Engineers on a call: one lead, any helpers. */
export const callEngineers = pgTable(
  'call_engineers',
  {
    callId: bigint('call_id', { mode: 'number' }).notNull().references(() => serviceCalls.id, { onDelete: 'cascade' }),
    engineerId: bigint('engineer_id', { mode: 'number' }).notNull().references(() => engineers.id, { onDelete: 'restrict' }),
    isLead: boolean('is_lead').notNull().default(false),
    assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow(), // first put on this job (kept across reschedules)
    // Trip, from the engineer's phone
    onTheWayAt: timestamp('on_the_way_at', { withTimezone: true }),
    reachedAt: timestamp('reached_at', { withTimezone: true }),
    reachedDistanceM: integer('reached_distance_m'), // how far from the site pin "Reached" was pressed
  },
  (t) => [
    primaryKey({ columns: [t.callId, t.engineerId] }),
    index('call_engineers_engineer_idx').on(t.engineerId),
    uniqueIndex('call_engineers_one_lead').on(t.callId).where(sql`${t.isLead}`),
  ],
);

/** Charge lines of a call (estimate). Discount lines reduce the total. */
export const serviceChargeLines = pgTable(
  'service_charge_lines',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    callId: bigint('call_id', { mode: 'number' }).notNull().references(() => serviceCalls.id, { onDelete: 'cascade' }),
    lineType: varchar('line_type', { length: 20 }).notNull(),
    description: varchar('description', { length: 200 }).notNull().default(''),
    qty: numeric('qty', { precision: 10, scale: 2, mode: 'number' }).notNull().default(1),
    rate: numeric('rate', { precision: 12, scale: 2, mode: 'number' }).notNull(),
    amount: numeric('amount', { precision: 12, scale: 2, mode: 'number' }).notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (t) => [
    index('service_charge_lines_call_idx').on(t.callId),
    check('service_charge_lines_values_check', sql`${t.qty} > 0 and ${t.rate} >= 0 and ${t.amount} >= 0`),
  ],
);

/** Rate card: standard charges the coordinator picks from (configurable, nothing hardcoded). */
export const chargeRates = pgTable(
  'charge_rates',
  {
    id: serial('id').primaryKey(),
    lineType: varchar('line_type', { length: 20 }).notNull(),
    name: varchar('name', { length: 100 }).notNull(),
    unit: varchar('unit', { length: 20 }).notNull().default('per visit'),
    rate: numeric('rate', { precision: 12, scale: 2, mode: 'number' }).notNull(),
    isActive: boolean('is_active').notNull().default(true),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('charge_rates_name_unique').on(sql`lower(${t.name})`),
    check('charge_rates_rate_check', sql`${t.rate} >= 0`),
  ],
);

/**
 * Dropdown options that Admin can change (Setup → Dropdown Options).
 * Stored values are plain text in each table, so a hidden option still shows on old records.
 * is_system = the program depends on this value: it cannot be renamed, hidden or deleted.
 */
export const selectOptions = pgTable(
  'select_options',
  {
    id: serial('id').primaryKey(),
    listKey: varchar('list_key', { length: 40 }).notNull(),
    value: varchar('value', { length: 60 }).notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
    isActive: boolean('is_active').notNull().default(true),
    isSystem: boolean('is_system').notNull().default(false),
    updatedBy: integer('updated_by'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('select_options_value_unique').on(t.listKey, sql`lower(${t.value})`),
    index('select_options_list_idx').on(t.listKey, t.sortOrder),
  ],
);

/** Settings that admins can change (e.g. default GST rate). */
export const appSettings = pgTable('app_settings', {
  key: varchar('key', { length: 60 }).primaryKey(),
  value: text('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Every date change of a visit after it was first scheduled: who asked and why. */
export const callReschedules = pgTable(
  'call_reschedules',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    callId: bigint('call_id', { mode: 'number' }).notNull().references(() => serviceCalls.id, { onDelete: 'cascade' }),
    fromDate: date('from_date', { mode: 'string' }),
    fromSlot: varchar('from_slot', { length: 20 }).notNull().default(''),
    toDate: date('to_date', { mode: 'string' }).notNull(),
    toSlot: varchar('to_slot', { length: 20 }).notNull().default(''),
    requestedBy: varchar('requested_by', { length: 10 }).notNull(), // Customer | Engineer | Office
    reason: text('reason').notNull(),
    userId: integer('user_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('call_reschedules_call_idx').on(t.callId), check('call_reschedules_by_check', inList(t.requestedBy, RESCHEDULE_BY))],
);

/** One row per day an engineer team worked on a call and left with work pending (or finished). */
export const callVisitDays = pgTable(
  'call_visit_days',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    callId: bigint('call_id', { mode: 'number' }).notNull().references(() => serviceCalls.id, { onDelete: 'cascade' }),
    visitDate: date('visit_date', { mode: 'string' }).notNull(),
    engineerNames: text('engineer_names').notNull().default(''),
    reachedAt: timestamp('reached_at', { withTimezone: true }),
    leftAt: timestamp('left_at', { withTimezone: true }).notNull().defaultNow(),
    workDone: text('work_done').notNull().default(''),
    pendingWork: text('pending_work').notNull().default(''),
    reason: varchar('reason', { length: 30 }).notNull().default(''),
    note: text('note').notNull().default(''),
    userId: integer('user_id'),
  },
  (t) => [index('call_visit_days_call_idx').on(t.callId)],
);

// ---- Form sidebar: Assigned To, comments, activity (every record page) ----------------------

/** Record kinds that have the sidebar (URL key). */
export const RECORD_KEYS = ['ticket', 'call', 'customer', 'site', 'asset', 'amc', 'engineer'] as const;
export type RecordKey = (typeof RECORD_KEYS)[number];

/** People assigned to a record (like ERPNext "Assigned To"). */
export const recordAssignments = pgTable(
  'record_assignments',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    recordKey: varchar('record_key', { length: 20 }).notNull(),
    recordId: bigint('record_id', { mode: 'number' }).notNull(),
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    note: varchar('note', { length: 300 }).notNull().default(''),
    assignedBy: integer('assigned_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('record_assignments_unique').on(t.recordKey, t.recordId, t.userId),
    index('record_assignments_user_idx').on(t.userId),
    check('record_assignments_key_check', inList(t.recordKey, RECORD_KEYS)),
  ],
);

/** Comments anyone who can open the record may write. */
export const recordComments = pgTable(
  'record_comments',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    recordKey: varchar('record_key', { length: 20 }).notNull(),
    recordId: bigint('record_id', { mode: 'number' }).notNull(),
    userId: integer('user_id'),
    body: text('body').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    editedAt: timestamp('edited_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [index('record_comments_record_idx').on(t.recordKey, t.recordId), check('record_comments_key_check', inList(t.recordKey, RECORD_KEYS))],
);

/** Every change to a record: created, field changes (from → to), assigned, comment… */
export const recordActivity = pgTable(
  'record_activity',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    recordKey: varchar('record_key', { length: 20 }).notNull(),
    recordId: bigint('record_id', { mode: 'number' }).notNull(),
    userId: integer('user_id'),
    action: varchar('action', { length: 20 }).notNull(), // created | changed | deleted | assigned | unassigned | attachment
    changes: jsonb('changes').$type<{ field: string; label: string; from: string; to: string }[]>().notNull().default(sql`'[]'::jsonb`),
    message: text('message').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('record_activity_record_idx').on(t.recordKey, t.recordId, t.createdAt), check('record_activity_key_check', inList(t.recordKey, RECORD_KEYS))],
);

// ---- Maps, tracking, travel allowance -------------------------------------------

/** One-time link the customer opens to send the site's location. */
export const locationRequests = pgTable(
  'location_requests',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    token: varchar('token', { length: 64 }).notNull().unique(),
    siteId: bigint('site_id', { mode: 'number' }).notNull().references(() => sites.id, { onDelete: 'cascade' }),
    createdBy: integer('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    latitude: numeric('latitude', { precision: 9, scale: 6, mode: 'number' }),
    longitude: numeric('longitude', { precision: 9, scale: 6, mode: 'number' }),
    accuracyM: integer('accuracy_m'),
    method: varchar('method', { length: 20 }), // current | map | link
  },
  (t) => [index('location_requests_site_idx').on(t.siteId)],
);

export const LOCATION_SOURCES = ['App', 'Lystloc', 'Traccar'] as const;

/** Engineer GPS points (kept 90 days). */
export const engineerLocations = pgTable(
  'engineer_locations',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    engineerId: bigint('engineer_id', { mode: 'number' }).notNull().references(() => engineers.id, { onDelete: 'cascade' }),
    latitude: numeric('latitude', { precision: 9, scale: 6, mode: 'number' }).notNull(),
    longitude: numeric('longitude', { precision: 9, scale: 6, mode: 'number' }).notNull(),
    accuracyM: integer('accuracy_m'),
    speedKmh: numeric('speed_kmh', { precision: 6, scale: 1, mode: 'number' }),
    heading: integer('heading'),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    source: varchar('source', { length: 10 }).notNull(),
    callId: bigint('call_id', { mode: 'number' }).references(() => serviceCalls.id, { onDelete: 'set null' }),
    // Background GPS (Traccar Client): which device / tracking session, and why a point was not used
    deviceId: integer('device_id'),
    sessionId: bigint('session_id', { mode: 'number' }),
    quality: varchar('quality', { length: 20 }), // null = valid; poor_accuracy | jump | out_of_order | mock
    batteryPct: integer('battery_pct'),
  },
  (t) => [
    index('engineer_locations_session_idx').on(t.sessionId, t.recordedAt),
    index('engineer_locations_engineer_time_idx').on(t.engineerId, t.recordedAt),
    index('engineer_locations_time_idx').on(t.recordedAt),
    check('engineer_locations_source_check', inList(t.source, LOCATION_SOURCES)),
  ],
);

/** Road distances already looked up (points rounded to ~1 m). */
export const routeCache = pgTable(
  'route_cache',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    fromLat: numeric('from_lat', { precision: 9, scale: 5, mode: 'number' }).notNull(),
    fromLng: numeric('from_lng', { precision: 9, scale: 5, mode: 'number' }).notNull(),
    toLat: numeric('to_lat', { precision: 9, scale: 5, mode: 'number' }).notNull(),
    toLng: numeric('to_lng', { precision: 9, scale: 5, mode: 'number' }).notNull(),
    distanceKm: numeric('distance_km', { precision: 8, scale: 2, mode: 'number' }).notNull(),
    minutes: integer('minutes').notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('route_cache_points_unique').on(t.fromLat, t.fromLng, t.toLat, t.toLng)],
);

export const TRAVEL_STATUSES = ['Pending', 'Approved', 'Rejected', 'Paid'] as const;
export const DISTANCE_METHODS = ['road', 'estimated', 'manual'] as const;

/** Travel allowance: one row per engineer per visit (road km base → site, round trip × rate). */
export const travelClaims = pgTable(
  'travel_claims',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    callId: bigint('call_id', { mode: 'number' }).notNull().references(() => serviceCalls.id, { onDelete: 'restrict' }),
    engineerId: bigint('engineer_id', { mode: 'number' }).notNull().references(() => engineers.id, { onDelete: 'restrict' }),
    siteId: bigint('site_id', { mode: 'number' }).notNull().references(() => sites.id, { onDelete: 'restrict' }),
    visitDate: date('visit_date', { mode: 'string' }).notNull(),
    fromLabel: varchar('from_label', { length: 140 }).notNull().default(''),
    oneWayKm: numeric('one_way_km', { precision: 8, scale: 2, mode: 'number' }).notNull().default(0),
    roundTripKm: numeric('round_trip_km', { precision: 8, scale: 2, mode: 'number' }).notNull().default(0),
    method: varchar('method', { length: 10 }).notNull(), // road | estimated (straight line × factor) | manual
    ratePerKm: numeric('rate_per_km', { precision: 8, scale: 2, mode: 'number' }).notNull().default(0),
    amount: numeric('amount', { precision: 12, scale: 2, mode: 'number' }).notNull().default(0),
    reachedAt: timestamp('reached_at', { withTimezone: true }), // GPS check-in at site (blank = not pressed)
    reachedDistanceM: integer('reached_distance_m'),
    status: varchar('status', { length: 10 }).notNull().default('Pending'),
    adjustReason: text('adjust_reason').notNull().default(''),
    decidedBy: integer('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionNote: text('decision_note').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // One claim per engineer per visit day (a job can take several days)
    uniqueIndex('travel_claims_call_engineer_day_unique').on(t.callId, t.engineerId, t.visitDate),
    index('travel_claims_engineer_date_idx').on(t.engineerId, t.visitDate),
    index('travel_claims_date_idx').on(t.visitDate),
    check('travel_claims_status_check', inList(t.status, TRAVEL_STATUSES)),
    check('travel_claims_method_check', inList(t.method, DISTANCE_METHODS)),
    check('travel_claims_km_check', sql`${t.oneWayKm} >= 0 and ${t.oneWayKm} <= 2000`),
  ],
);
export type TravelClaim = typeof travelClaims.$inferSelect;

/** Timeline of a service call. */
export const callActivities = pgTable(
  'call_activities',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    callId: bigint('call_id', { mode: 'number' }).notNull().references(() => serviceCalls.id, { onDelete: 'cascade' }),
    activityType: varchar('activity_type', { length: 20 }).notNull(),
    message: text('message').notNull(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('call_activities_call_idx').on(t.callId, t.createdAt)],
);

// ---- Notifications (in-app + phone push) -------------------------------------------

/** One notification for one user. Shown under the bell; also pushed to their phone. */
export const notifications = pgTable(
  'notifications',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    kind: varchar('kind', { length: 40 }).notNull(), // e.g. call.assigned
    title: varchar('title', { length: 140 }).notNull(),
    body: text('body').notNull().default(''),
    link: varchar('link', { length: 200 }).notNull().default(''),
    refModule: varchar('ref_module', { length: 20 }),
    refId: bigint('ref_id', { mode: 'number' }),
    actorId: integer('actor_id').references(() => users.id, { onDelete: 'set null' }),
    readAt: timestamp('read_at', { withTimezone: true }),
    // Delivery log: none (no phone set up) / sent / failed
    pushStatus: varchar('push_status', { length: 10 }).notNull().default('none'),
    pushError: varchar('push_error', { length: 300 }).notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('notifications_user_idx').on(t.userId, t.createdAt), index('notifications_unread_idx').on(t.userId).where(sql`${t.readAt} is null`)],
);

/** A phone / browser that receives push notifications for a user. */
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull().unique(),
    p256dh: varchar('p256dh', { length: 200 }).notNull(),
    auth: varchar('auth', { length: 100 }).notNull(),
    deviceLabel: varchar('device_label', { length: 200 }).notNull().default(''),
    failedCount: integer('failed_count').notNull().default(0),
    lastSentAt: timestamp('last_sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('push_subscriptions_user_idx').on(t.userId)],
);

/** One row per sync run with ERPNext: when, what changed, why it failed. */
export const syncLogs = pgTable(
  'sync_logs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    source: varchar('source', { length: 30 }).notNull().default('erpnext'),
    entity: varchar('entity', { length: 30 }).notNull(), // customers | contacts | holidays
    direction: varchar('direction', { length: 3 }).notNull().default('in'), // in = ERPNext -> here, out = here -> ERPNext
    mode: varchar('mode', { length: 15 }).notNull(), // incremental | full
    trigger: varchar('trigger', { length: 15 }).notNull().default('schedule'), // schedule | manual | retry
    triggeredBy: integer('triggered_by'), // user id; plain number so logs outlive users
    retryOfId: bigint('retry_of_id', { mode: 'number' }), // the failed run this one retried
    status: varchar('status', { length: 15 }).notNull().default('running'), // running | success | failed
    createdCount: integer('created_count').notNull().default(0),
    updatedCount: integer('updated_count').notNull().default(0),
    skippedCount: integer('skipped_count').notNull().default(0),
    message: text('message').notNull().default(''),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [index('sync_logs_lookup_idx').on(t.source, t.entity, t.status), index('sync_logs_retry_idx').on(t.retryOfId)],
);

/** Runo telephone calls are distinct from field-service visits in service_calls. */
export const runoCallLogs = pgTable('runo_call_logs', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  externalCallId: varchar('external_call_id', { length: 140 }).notNull().unique(),
  sourceFingerprint: varchar('source_fingerprint', { length: 64 }),
  sourceDate: date('source_date', { mode: 'string' }).notNull(),
  processName: varchar('process_name', { length: 140 }).notNull().default('all'),
  runoUserId: varchar('runo_user_id', { length: 140 }),
  runoCustomerId: varchar('runo_customer_id', { length: 140 }),
  phoneNumber: varchar('phone_number', { length: 40 }).notNull(),
  normalizedPhone: varchar('normalized_phone', { length: 20 }),
  contactMatchStatus: varchar('contact_match_status', { length: 12 }).notNull().default('unmatched'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  durationSeconds: integer('duration_seconds').notNull(),
  direction: varchar('direction', { length: 30 }).notNull(),
  sourceStatus: varchar('source_status', { length: 140 }),
  sourceTag: varchar('source_tag', { length: 140 }),
  customerId: bigint('customer_id', { mode: 'number' }).references(() => customers.id, { onDelete: 'set null' }),
  contactId: bigint('contact_id', { mode: 'number' }).references(() => contacts.id, { onDelete: 'set null' }),
  engineerId: bigint('engineer_id', { mode: 'number' }).references(() => engineers.id, { onDelete: 'set null' }),
  importedAt: timestamp('imported_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index('runo_calls_date_idx').on(t.sourceDate, t.startedAt),
  index('runo_calls_customer_idx').on(t.customerId, t.startedAt),
  index('runo_calls_engineer_idx').on(t.engineerId, t.startedAt),
  index('runo_calls_phone_idx').on(t.normalizedPhone),
  index('runo_calls_direction_idx').on(t.direction, t.sourceDate),
  check('runo_calls_duration_check', sql`${t.durationSeconds} >= 0`),
]);

export const runoSyncState = pgTable('runo_sync_state', {
  id: serial('id').primaryKey(),
  processName: varchar('process_name', { length: 140 }).notNull().unique(),
  lastCompletedDate: date('last_completed_date', { mode: 'string' }),
  currentDate: date('current_date', { mode: 'string' }),
  currentPage: integer('current_page'),
  lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
  lastErrorCode: varchar('last_error_code', { length: 40 }),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  leaseToken: varchar('lease_token', { length: 64 }),
  ...timestamps,
});

/** One company account's shared cooldown; request reservations are serialized on this row. */
export const runoApiBudget = pgTable('runo_api_budget', {
  accountKey: varchar('account_key', { length: 140 }).primaryKey(),
  cooldownUntil: timestamp('cooldown_until', { withTimezone: true }),
});

export const runoApiReservations = pgTable('runo_api_reservations', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  accountKey: varchar('account_key', { length: 140 }).notNull().references(() => runoApiBudget.accountKey, { onDelete: 'cascade' }),
  reservedAt: timestamp('reserved_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('runo_api_reservations_window_idx').on(t.accountKey, t.reservedAt)]);

// ---- Director Phase 2: Auditable Runo Call Attribution & Outcomes -------------------------

export const CALL_DISPOSITIONS = [
  'new_sales_enquiry',
  'existing_customer_support',
  'service_complaint',
  'amc_enquiry',
  'warranty_enquiry',
  'quotation_followup',
  'payment_followup',
  'general_followup',
  'no_answer',
  'wrong_number',
  'other',
  'unclassified',
] as const;
export type CallDisposition = (typeof CALL_DISPOSITIONS)[number];

export const SERVICE_ENTITLEMENTS = ['chargeable', 'amc', 'warranty', 'complimentary', 'unclassified'] as const;
export type ServiceEntitlement = (typeof SERVICE_ENTITLEMENTS)[number];

export const CALL_BILLING_STATUSES = ['not_invoiced', 'invoiced', 'outstanding', 'partially_paid', 'paid', 'unknown'] as const;
export type CallBillingStatus = (typeof CALL_BILLING_STATUSES)[number];

export const CALLBACK_STATUSES = ['not_required', 'pending', 'attempted', 'completed', 'overdue'] as const;
export type CallbackStatus = (typeof CALLBACK_STATUSES)[number];

export const directorCallAttributions = pgTable('director_call_attributions', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  callId: bigint('call_id', { mode: 'number' }).notNull().unique().references(() => runoCallLogs.id, { onDelete: 'cascade' }),
  disposition: varchar('disposition', { length: 40 }).$type<CallDisposition>().notNull().default('unclassified'),
  opportunityKey: varchar('opportunity_key', { length: 80 }),
  isQualifiedEnquiry: boolean('is_qualified_enquiry').notNull().default(false),
  serviceEntitlement: varchar('service_entitlement', { length: 24 }).$type<ServiceEntitlement>().notNull().default('unclassified'),
  billingStatus: varchar('billing_status', { length: 24 }).$type<CallBillingStatus>().notNull().default('unknown'),
  linkedTicketId: bigint('linked_ticket_id', { mode: 'number' }).references(() => tickets.id, { onDelete: 'set null' }),
  customerId: bigint('customer_id', { mode: 'number' }).references(() => customers.id, { onDelete: 'set null' }),
  contactId: bigint('contact_id', { mode: 'number' }).references(() => contacts.id, { onDelete: 'set null' }),
  callbackStatus: varchar('callback_status', { length: 24 }).$type<CallbackStatus>().notNull().default('not_required'),
  callbackDueAt: timestamp('callback_due_at', { withTimezone: true }),
  callbackCompletedAt: timestamp('callback_completed_at', { withTimezone: true }),
  callbackCallId: bigint('callback_call_id', { mode: 'number' }).references(() => runoCallLogs.id, { onDelete: 'set null' }),
  ownerUserId: integer('owner_user_id').references(() => users.id, { onDelete: 'set null' }),
  notes: text('notes').notNull().default(''),
  reviewedBy: integer('reviewed_by').references(() => users.id, { onDelete: 'set null' }),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  ...timestamps,
}, (t) => [
  index('director_call_attr_disp_idx').on(t.disposition, t.callbackStatus),
  index('director_call_attr_opp_idx').on(t.opportunityKey),
  index('director_call_attr_owner_idx').on(t.ownerUserId),
  index('director_call_attr_ticket_idx').on(t.linkedTicketId),
]);

export const directorCallAttributionAudit = pgTable('director_call_attribution_audit', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  attributionId: bigint('attribution_id', { mode: 'number' }).notNull().references(() => directorCallAttributions.id, { onDelete: 'cascade' }),
  callId: bigint('call_id', { mode: 'number' }).notNull().references(() => runoCallLogs.id, { onDelete: 'cascade' }),
  actorUserId: integer('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  action: varchar('action', { length: 40 }).notNull(),
  reason: text('reason').notNull().default(''),
  beforeJson: jsonb('before_json'),
  afterJson: jsonb('after_json').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index('director_call_attr_audit_call_idx').on(t.callId, t.createdAt),
]);

// ---- Director Phase 3: ERPNext Financial Intelligence (additive, read-only cache) ---------

export const ERP_FIN_DOCTYPES = ['Quotation', 'Sales Order', 'Sales Invoice', 'Payment Entry', 'Purchase Invoice'] as const;
export type ErpFinDoctype = (typeof ERP_FIN_DOCTYPES)[number];

export const erpFinancialDocuments = pgTable('erp_financial_documents', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  doctype: varchar('doctype', { length: 40 }).$type<ErpFinDoctype>().notNull(),
  docname: varchar('docname', { length: 140 }).notNull(),
  docstatus: integer('docstatus').notNull().default(1),
  isReturn: boolean('is_return').notNull().default(false),
  returnAgainst: varchar('return_against', { length: 140 }),
  status: varchar('status', { length: 60 }).notNull().default(''),
  customerId: bigint('customer_id', { mode: 'number' }).references(() => customers.id, { onDelete: 'set null' }),
  erpCustomer: varchar('erp_customer', { length: 255 }).notNull().default(''),
  projectName: varchar('project_name', { length: 140 }).notNull().default(''),
  department: varchar('department', { length: 140 }).notNull().default(''),
  postingDate: date('posting_date', { mode: 'string' }).notNull(),
  dueDate: date('due_date', { mode: 'string' }),
  currency: varchar('currency', { length: 10 }).notNull().default('INR'),
  conversionRate: numeric('conversion_rate', { precision: 14, scale: 6, mode: 'number' }).notNull().default(1),
  netTotal: numeric('net_total', { precision: 16, scale: 2, mode: 'number' }).notNull().default(0),
  taxTotal: numeric('tax_total', { precision: 16, scale: 2, mode: 'number' }).notNull().default(0),
  grandTotal: numeric('grand_total', { precision: 16, scale: 2, mode: 'number' }).notNull().default(0),
  baseNetTotal: numeric('base_net_total', { precision: 16, scale: 2, mode: 'number' }).notNull().default(0),
  baseTaxTotal: numeric('base_tax_total', { precision: 16, scale: 2, mode: 'number' }).notNull().default(0),
  baseGrandTotal: numeric('base_grand_total', { precision: 16, scale: 2, mode: 'number' }).notNull().default(0),
  baseOutstandingAmount: numeric('base_outstanding_amount', { precision: 16, scale: 2, mode: 'number' }).notNull().default(0),
  costVerified: boolean('cost_verified').notNull().default(false),
  serviceClassification: varchar('service_classification', { length: 24 }).notNull().default('unclassified'),
  sourceModifiedAt: timestamp('source_modified_at', { withTimezone: true }),
  syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('erp_fin_docs_unique').on(t.doctype, t.docname),
  index('erp_fin_docs_type_date_idx').on(t.doctype, t.postingDate, t.docstatus),
  index('erp_fin_docs_customer_idx').on(t.customerId, t.postingDate),
]);

export const erpPaymentAllocations = pgTable('erp_payment_allocations', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  paymentDocname: varchar('payment_docname', { length: 140 }).notNull(),
  referenceDoctype: varchar('reference_doctype', { length: 40 }).notNull(),
  referenceName: varchar('reference_name', { length: 140 }).notNull(),
  allocatedAmountBase: numeric('allocated_amount_base', { precision: 16, scale: 2, mode: 'number' }).notNull().default(0),
  postingDate: date('posting_date', { mode: 'string' }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('erp_pay_alloc_unique').on(t.paymentDocname, t.referenceDoctype, t.referenceName),
  index('erp_pay_alloc_ref_idx').on(t.referenceDoctype, t.referenceName),
]);

export const directorFinancialTargets = pgTable('director_financial_targets', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  periodMonth: varchar('period_month', { length: 7 }).notNull(),
  department: varchar('department', { length: 140 }).notNull().default(''),
  targetNetSales: numeric('target_net_sales', { precision: 16, scale: 2, mode: 'number' }).notNull(),
  currency: varchar('currency', { length: 10 }).notNull().default('INR'),
  approvedBy: integer('approved_by').references(() => users.id, { onDelete: 'set null' }),
  approvedAt: timestamp('approved_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const directorFinancialAudit = pgTable('director_financial_audit', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  actorUserId: integer('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  action: varchar('action', { length: 40 }).notNull(),
  filtersJson: jsonb('filters_json').notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---- Director Phase 5: Employee Performance Framework & Role-Based Scorecards -------------

export const employeeKpiTemplates = pgTable('employee_kpi_templates', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  templateKey: varchar('template_key', { length: 60 }).notNull(),
  roleLabel: varchar('role_label', { length: 100 }).notNull(),
  version: integer('version').notNull().default(1),
  status: varchar('status', { length: 20 }).notNull().default('draft'),
  weightsJson: jsonb('weights_json').notNull(),
  minSampleSize: integer('min_sample_size').notNull().default(5),
  approvedBy: integer('approved_by').references(() => users.id, { onDelete: 'set null' }),
  approvedAt: timestamp('approved_at', { withTimezone: true }),
  createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  ...timestamps,
});

export const employeeScorecardReviews = pgTable('employee_scorecard_reviews', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  templateId: bigint('template_id', { mode: 'number' }).notNull().references(() => employeeKpiTemplates.id, { onDelete: 'restrict' }),
  periodFrom: date('period_from', { mode: 'string' }).notNull(),
  periodTo: date('period_to', { mode: 'string' }).notNull(),
  scoreStatus: varchar('score_status', { length: 20 }).notNull().default('provisional'),
  normalizedScore: numeric('normalized_score', { precision: 6, scale: 2, mode: 'number' }),
  rawMetricsJson: jsonb('raw_metrics_json').notNull().default({}),
  explanationJson: jsonb('explanation_json').notNull().default({}),
  dataCoveragePct: numeric('data_coverage_pct', { precision: 5, scale: 2, mode: 'number' }).notNull().default(0),
  confidence: varchar('confidence', { length: 12 }).notNull().default('low'),
  eligibilityNote: text('eligibility_note').notNull().default(''),
  reviewStatus: varchar('review_status', { length: 24 }).notNull().default('draft'),
  isPrivateCoaching: boolean('is_private_coaching').notNull().default(true),
  reviewerId: integer('reviewer_id').references(() => users.id, { onDelete: 'set null' }),
  reviewNotes: text('review_notes').notNull().default(''),
  ...timestamps,
});

export const employeeRecognitions = pgTable('employee_recognitions', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  awardType: varchar('award_type', { length: 60 }).notNull(),
  category: varchar('category', { length: 60 }).notNull().default('best_engineer'),
  periodLabel: varchar('period_label', { length: 40 }).notNull(),
  status: varchar('status', { length: 24 }).notNull().default('candidate'),
  reason: text('reason').notNull().default(''),
  highlightsJson: jsonb('highlights_json').notNull().default({}),
  consentVerified: boolean('consent_verified').notNull().default(false),
  approvedBy: integer('approved_by').references(() => users.id, { onDelete: 'set null' }),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  revokedBy: integer('revoked_by').references(() => users.id, { onDelete: 'set null' }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokeReason: text('revoke_reason').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const employeeImprovementPlans = pgTable('employee_improvement_plans', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  reviewId: bigint('review_id', { mode: 'number' }).references(() => employeeScorecardReviews.id, { onDelete: 'set null' }),
  managerUserId: integer('manager_user_id').references(() => users.id, { onDelete: 'set null' }),
  summary: text('summary').notNull(),
  contributingFactors: text('contributing_factors').notNull().default(''),
  coachingTasksJson: jsonb('coaching_tasks_json').notNull().default([]),
  reviewDueDate: date('review_due_date', { mode: 'string' }),
  status: varchar('status', { length: 24 }).notNull().default('open'),
  employeeFeedback: text('employee_feedback').notNull().default(''),
  isConfidential: boolean('is_confidential').notNull().default(true),
  ...timestamps,
});

// ---- Director Phase 7: Executive Alerts & Business Action Centre -------------------------

export const directorActionItems = pgTable('director_action_items', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  occurrenceKey: varchar('occurrence_key', { length: 160 }).notNull().unique(),
  title: varchar('title', { length: 200 }).notNull(),
  category: varchar('category', { length: 60 }).notNull(),
  severity: varchar('severity', { length: 16 }).notNull().default('medium'),
  sourceSystem: varchar('source_system', { length: 60 }).notNull(),
  sourceRef: varchar('source_ref', { length: 120 }).notNull().default(''),
  escalationId: bigint('escalation_id', { mode: 'number' }).references(() => escalations.id, { onDelete: 'set null' }),
  department: varchar('department', { length: 140 }).notNull().default(''),
  ownerUserId: integer('owner_user_id').references(() => users.id, { onDelete: 'set null' }),
  recommendedAction: text('recommended_action').notNull().default(''),
  dueDate: date('due_date', { mode: 'string' }),
  status: varchar('status', { length: 24 }).notNull().default('open'),
  verifiedFinancialImpact: numeric('verified_financial_impact', { precision: 16, scale: 2, mode: 'number' }),
  impactKind: varchar('impact_kind', { length: 32 }).notNull().default('unavailable'),
  confidence: varchar('confidence', { length: 12 }).notNull().default('medium'),
  resolutionNote: text('resolution_note').notNull().default(''),
  resolvedBy: integer('resolved_by').references(() => users.id, { onDelete: 'set null' }),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  ...timestamps,
});

export const directorActionAudit = pgTable('director_action_audit', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  actionItemId: bigint('action_item_id', { mode: 'number' }).notNull().references(() => directorActionItems.id, { onDelete: 'cascade' }),
  actorUserId: integer('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  action: varchar('action', { length: 40 }).notNull(),
  note: text('note').notNull().default(''),
  beforeJson: jsonb('before_json'),
  afterJson: jsonb('after_json').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const employeeScoreAudit = pgTable('employee_score_audit', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  entityType: varchar('entity_type', { length: 30 }).notNull(),
  entityId: bigint('entity_id', { mode: 'number' }).notNull(),
  actorUserId: integer('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  action: varchar('action', { length: 40 }).notNull(),
  reason: text('reason').notNull().default(''),
  beforeJson: jsonb('before_json'),
  afterJson: jsonb('after_json').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Manual, reviewed cross-reference; never a second employee master. */
export const runoUserMappings = pgTable('runo_user_mappings', {
  runoUserId: varchar('runo_user_id', { length: 140 }).primaryKey(),
  engineerId: bigint('engineer_id', { mode: 'number' }).references(() => engineers.id, { onDelete: 'restrict' }),
  userId: integer('user_id').references(() => users.id, { onDelete: 'restrict' }),
  reviewedBy: integer('reviewed_by').references(() => users.id, { onDelete: 'set null' }),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }).notNull(),
}, (t) => [uniqueIndex('runo_user_mapping_engineer_unique').on(t.engineerId).where(sql`${t.engineerId} is not null`)]);

/** Cached local directory of Runo users; never auto-creates HelpDesk logins or permissions. */
export const runoUserDirectory = pgTable('runo_user_directory', {
  runoUserId: varchar('runo_user_id', { length: 140 }).primaryKey(),
  displayName: varchar('display_name', { length: 140 }).notNull().default(''),
  phoneNumber: varchar('phone_number', { length: 40 }).notNull().default(''),
  email: varchar('email', { length: 140 }).notNull().default(''),
  designation: varchar('designation', { length: 140 }).notNull().default(''),
  processes: text('processes').array().notNull().default(sql`'{}'::text[]`),
  syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Persistent local operational follow-up, note, and Work Order link for a Runo call. */
export const runoCallFollowUps = pgTable('runo_call_follow_ups', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  callId: bigint('call_id', { mode: 'number' }).notNull().unique().references(() => runoCallLogs.id, { onDelete: 'cascade' }),
  followUpStatus: varchar('follow_up_status', { length: 16 }).notNull().default('none'),
  followUpAt: timestamp('follow_up_at', { withTimezone: true }),
  note: text('note').notNull().default(''),
  linkedTicketId: bigint('linked_ticket_id', { mode: 'number' }).references(() => tickets.id, { onDelete: 'set null' }),
  updatedBy: integer('updated_by').references(() => users.id, { onDelete: 'set null' }),
  ...timestamps,
}, (t) => [
  index('runo_call_follow_ups_status_idx').on(t.followUpStatus),
  index('runo_call_follow_ups_ticket_idx').on(t.linkedTicketId),
  check('runo_call_follow_ups_status_check', sql`${t.followUpStatus} in ('none', 'pending', 'completed')`),
]);

/** Phase 9A — Local employee-scoped follow-ups for verified read-only historical snapshot calls.
 *  Stores zero duplicated customer PII (phone/name enriched live from verified snapshot by fingerprint). */
export const runoSnapshotFollowUps = pgTable('runo_snapshot_follow_ups', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  runoUserId: varchar('runo_user_id', { length: 140 }).notNull(),
  snapshotFingerprint: varchar('snapshot_fingerprint', { length: 64 }).notNull(),
  sourceDate: varchar('source_date', { length: 10 }).notNull(),
  externalCallId: varchar('external_call_id', { length: 140 }).notNull(),
  direction: varchar('direction', { length: 16 }).notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  followUpStatus: varchar('follow_up_status', { length: 16 }).notNull().default('pending'),
  priority: varchar('priority', { length: 16 }).notNull().default('medium'),
  followUpAt: timestamp('follow_up_at', { withTimezone: true }).notNull(),
  note: text('note').notNull().default(''),
  createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  updatedBy: integer('updated_by').references(() => users.id, { onDelete: 'set null' }),
  ...timestamps,
}, (t) => [
  unique('runo_snap_fu_unique_record').on(t.userId, t.runoUserId, t.snapshotFingerprint),
  index('runo_snap_fu_owner_status_idx').on(t.userId, t.runoUserId, t.followUpStatus),
  index('runo_snap_fu_due_idx').on(t.followUpAt),
  check('runo_snap_fu_direction_check', sql`${t.direction} in ('incoming', 'outgoing', 'missed')`),
  check('runo_snap_fu_status_check', sql`${t.followUpStatus} in ('pending', 'completed')`),
  check('runo_snap_fu_priority_check', sql`${t.priority} in ('low', 'medium', 'high', 'urgent')`),
]);

/** Phase 9B — Auditable per-record manual customer associations for read-only historical snapshots. */
export const runoSnapshotCustomerLinks = pgTable('runo_snapshot_customer_links', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  runoUserId: varchar('runo_user_id', { length: 140 }).notNull(),
  snapshotFingerprint: varchar('snapshot_fingerprint', { length: 64 }).notNull(),
  customerId: integer('customer_id').notNull().references(() => customers.id, { onDelete: 'cascade' }),
  contactId: integer('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
  reason: text('reason').notNull(),
  linkedBy: integer('linked_by').references(() => users.id, { onDelete: 'set null' }),
  updatedBy: integer('updated_by').references(() => users.id, { onDelete: 'set null' }),
  ...timestamps,
}, (t) => [
  unique('runo_snap_cl_unique_record').on(t.userId, t.runoUserId, t.snapshotFingerprint),
  index('runo_snap_cl_owner_idx').on(t.userId, t.runoUserId),
  index('runo_snap_cl_customer_idx').on(t.customerId),
  check('runo_snap_cl_reason_nonempty', sql`length(trim(${t.reason})) > 0`),
]);

/** Phase 9B — Append-only audit log for manual snapshot customer associations. */
export const runoSnapshotCustomerLinkAudit = pgTable('runo_snapshot_customer_link_audit', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  runoUserId: varchar('runo_user_id', { length: 140 }).notNull(),
  snapshotFingerprint: varchar('snapshot_fingerprint', { length: 64 }).notNull(),
  action: varchar('action', { length: 16 }).notNull(),
  prevCustomerId: integer('prev_customer_id'),
  prevContactId: integer('prev_contact_id'),
  newCustomerId: integer('new_customer_id'),
  newContactId: integer('new_contact_id'),
  reason: text('reason').notNull(),
  actorUserId: integer('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index('runo_snap_cl_audit_owner_idx').on(t.userId, t.runoUserId, t.snapshotFingerprint),
  check('runo_snap_cl_audit_action_check', sql`${t.action} in ('link', 'update', 'unlink')`),
  check('runo_snap_cl_audit_reason_nonempty', sql`length(trim(${t.reason})) > 0`),
]);

export type User = typeof users.$inferSelect;
export type Customer = typeof customers.$inferSelect;
export type Contact = typeof contacts.$inferSelect;
export type SyncLog = typeof syncLogs.$inferSelect;
export type Site = typeof sites.$inferSelect;
export type Zone = typeof zones.$inferSelect;
export type Asset = typeof assets.$inferSelect;
export type AmcContract = typeof amcContracts.$inferSelect;
export type Skill = typeof skills.$inferSelect;
export type Engineer = typeof engineers.$inferSelect;
export type TicketCategory = typeof ticketCategories.$inferSelect;
export type SlaPolicy = typeof slaPolicies.$inferSelect;
export type SlaRule = typeof slaPolicyRules.$inferSelect;
export type BusinessHour = typeof businessHours.$inferSelect;
export type Ticket = typeof tickets.$inferSelect;
export type ServiceCall = typeof serviceCalls.$inferSelect;

/** Customer's rating of each engineer who worked on a ticket's visits (from the feedback form). */
export const ticketEngineerRatings = pgTable(
  'ticket_engineer_ratings',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    ticketId: bigint('ticket_id', { mode: 'number' }).notNull().references(() => tickets.id, { onDelete: 'cascade' }),
    engineerId: bigint('engineer_id', { mode: 'number' }).notNull().references(() => engineers.id, { onDelete: 'cascade' }),
    rating: integer('rating').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('ticket_engineer_ratings_unique').on(t.ticketId, t.engineerId),
    index('ticket_engineer_ratings_engineer_idx').on(t.engineerId),
    check('ticket_engineer_ratings_rating_check', sql`${t.rating} between 1 and 5`),
  ],
);

export const COMM_CHANNELS = ['Email', 'WhatsApp', 'Call'] as const;
export type CommChannel = (typeof COMM_CHANNELS)[number];
export const COMM_STATUSES = ['Sent', 'Failed', 'Opened'] as const;

/** Emails, WhatsApp messages and calls to a customer (customer page and tickets). */
export const communications = pgTable(
  'communications',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    channel: varchar('channel', { length: 20 }).$type<CommChannel>().notNull(),
    customerId: bigint('customer_id', { mode: 'number' }).notNull().references(() => customers.id, { onDelete: 'cascade' }),
    contactId: bigint('contact_id', { mode: 'number' }).references(() => contacts.id, { onDelete: 'set null' }),
    ticketId: bigint('ticket_id', { mode: 'number' }).references(() => tickets.id, { onDelete: 'set null' }),
    fromAddress: varchar('from_address', { length: 200 }).notNull().default(''),
    toAddress: text('to_address').notNull(), // emails (comma separated) or a mobile
    cc: text('cc').array().notNull().default(sql`'{}'::text[]`),
    bcc: text('bcc').array().notNull().default(sql`'{}'::text[]`),
    subject: varchar('subject', { length: 300 }).notNull().default(''),
    body: text('body').notNull().default(''), // HTML for email, text for WhatsApp
    files: jsonb('files').$type<{ name: string; size: number; attachmentId?: number }[]>().notNull().default(sql`'[]'::jsonb`),
    status: varchar('status', { length: 20 }).notNull().default('Sent'),
    error: text('error').notNull().default(''),
    messageId: varchar('message_id', { length: 300 }).notNull().default(''),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('communications_customer_idx').on(t.customerId, t.createdAt),
    index('communications_ticket_idx').on(t.ticketId),
    check('communications_channel_check', inList(t.channel, COMM_CHANNELS)),
    check('communications_status_check', inList(t.status, COMM_STATUSES)),
  ],
);

/** Standard email texts to pick in the email box. Shared = everyone sees it; else only its owner. */
export const emailTemplates = pgTable(
  'email_templates',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    name: varchar('name', { length: 100 }).notNull(),
    subject: varchar('subject', { length: 300 }).notNull().default(''),
    body: text('body').notNull().default(''), // HTML; {{customer_name}} etc. are filled in when chosen
    isShared: boolean('is_shared').notNull().default(true),
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('email_templates_owner_idx').on(t.createdBy)],
);

// ---- Engineer performance & Lystloc check-ins -------------------------------------------

export const VERIFICATION_STATUSES = ['VERIFIED', 'FLAGGED', 'UNVERIFIED', 'NEEDS_REVIEW'] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];
export const CHECKIN_SOURCES = ['push', 'erpnext', 'lystloc'] as const;
export const EVENT_MATCH = ['PENDING', 'MATCHED', 'NO_VISIT', 'NEEDS_REVIEW', 'UNKNOWN_ENGINEER'] as const;

/** Lystloc check-ins / check-outs as received (kept as sent, for audit). One row per source event. */
export const lystlocEvents = pgTable(
  'lystloc_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    source: varchar('source', { length: 10 }).notNull(), // push | erpnext | lystloc
    externalId: varchar('external_id', { length: 140 }).notNull(), // the source's own event id
    employeeRef: varchar('employee_ref', { length: 140 }).notNull(), // Lystloc ID or ERPNext Employee as sent
    engineerId: bigint('engineer_id', { mode: 'number' }).references(() => engineers.id, { onDelete: 'cascade' }),
    eventType: varchar('event_type', { length: 10 }).notNull(), // check_in | check_out
    eventAt: timestamp('event_at', { withTimezone: true }).notNull(),
    latitude: numeric('latitude', { precision: 9, scale: 6, mode: 'number' }),
    longitude: numeric('longitude', { precision: 9, scale: 6, mode: 'number' }),
    accuracyM: integer('accuracy_m'),
    raw: jsonb('raw').notNull().default(sql`'{}'::jsonb`),
    matchStatus: varchar('match_status', { length: 20 }).notNull().default('PENDING'),
    callId: bigint('call_id', { mode: 'number' }).references(() => serviceCalls.id, { onDelete: 'set null' }),
    distanceM: integer('distance_m'), // from the matched site's pin
    candidates: jsonb('candidates').$type<number[]>().notNull().default(sql`'[]'::jsonb`),
    matchNote: text('match_note').notNull().default(''),
    matchedBy: integer('matched_by').references(() => users.id, { onDelete: 'set null' }), // set when an admin linked it by hand
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('lystloc_events_source_ext_unique').on(t.source, t.externalId),
    index('lystloc_events_engineer_time_idx').on(t.engineerId, t.eventAt),
    index('lystloc_events_call_idx').on(t.callId),
    check('lystloc_events_type_check', inList(t.eventType, ['check_in', 'check_out'] as const)),
    check('lystloc_events_source_check', inList(t.source, CHECKIN_SOURCES)),
    check('lystloc_events_match_check', inList(t.matchStatus, EVENT_MATCH)),
  ],
);

/** Was the engineer really at the site? One row per engineer per visit. */
export const visitVerifications = pgTable(
  'visit_verifications',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    callId: bigint('call_id', { mode: 'number' }).notNull().references(() => serviceCalls.id, { onDelete: 'cascade' }),
    engineerId: bigint('engineer_id', { mode: 'number' }).notNull().references(() => engineers.id, { onDelete: 'cascade' }),
    status: varchar('status', { length: 20 }).$type<VerificationStatus>().notNull(), // shown (an admin's review wins)
    autoStatus: varchar('auto_status', { length: 20 }).$type<VerificationStatus>().notNull(), // from the check-ins
    checkInEventId: bigint('check_in_event_id', { mode: 'number' }).references(() => lystlocEvents.id, { onDelete: 'set null' }),
    checkOutEventId: bigint('check_out_event_id', { mode: 'number' }).references(() => lystlocEvents.id, { onDelete: 'set null' }),
    distanceM: integer('distance_m'),
    geofenceM: integer('geofence_m'),
    // Arrival recovered from a verified check-in when "Reached" was not tapped (the engineer's own time is never changed)
    recoveredReachedAt: timestamp('recovered_reached_at', { withTimezone: true }),
    recoveredLeftAt: timestamp('recovered_left_at', { withTimezone: true }), // check-out: shown only, never "work completed"
    recoveryReason: text('recovery_reason').notNull().default(''),
    reviewedBy: integer('reviewed_by').references(() => users.id, { onDelete: 'set null' }),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    reviewNote: text('review_note').notNull().default(''),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('visit_verifications_call_engineer_unique').on(t.callId, t.engineerId),
    index('visit_verifications_engineer_idx').on(t.engineerId),
    check('visit_verifications_status_check', inList(t.status, VERIFICATION_STATUSES)),
    check('visit_verifications_auto_check', inList(t.autoStatus, VERIFICATION_STATUSES)),
  ],
);

// ---- Lystloc: attendance day, live employees, customers ---------------------------------------

export const ATTENDANCE_STATES = ['Present', 'Checked out', 'Absent'] as const;

/** One Lystloc employee's day (from v1.1/checkins/day): login sessions + site visits with times and places. */
export const lystlocAttendance = pgTable(
  'lystloc_attendance',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    empId: varchar('emp_id', { length: 140 }).notNull(),
    empName: varchar('emp_name', { length: 140 }).notNull().default(''),
    engineerId: bigint('engineer_id', { mode: 'number' }).references(() => engineers.id, { onDelete: 'set null' }),
    day: date('day', { mode: 'string' }).notNull(),
    status: varchar('status', { length: 20 }).notNull(),
    firstIn: timestamp('first_in', { withTimezone: true }),
    lastOut: timestamp('last_out', { withTimezone: true }),
    workedMin: integer('worked_min').notNull().default(0),
    visitCount: integer('visit_count').notNull().default(0),
    visitMin: integer('visit_min').notNull().default(0),
    sessions: jsonb('sessions').notNull().default([]),
    visits: jsonb('visits').notNull().default([]),
    lystlocStatus: varchar('lystloc_status', { length: 60 }).notNull().default(''), // Lystloc's own "attendance" text
    raw: jsonb('raw'), // what Lystloc sent for this employee and day (to check problems)
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('lystloc_attendance_emp_day_unique').on(t.empId, t.day),
    index('lystloc_attendance_day_idx').on(t.day),
    index('lystloc_attendance_engineer_idx').on(t.engineerId, t.day),
    check('lystloc_attendance_status_check', inList(t.status, ATTENDANCE_STATES)),
  ],
);

/** Lystloc employees as last seen by live tracking (v1.0/get/lt_record). */
export const lystlocEmployees = pgTable('lystloc_employees', {
  empId: varchar('emp_id', { length: 140 }).primaryKey(),
  name: varchar('name', { length: 140 }).notNull().default(''),
  latitude: numeric('latitude', { precision: 9, scale: 6, mode: 'number' }),
  longitude: numeric('longitude', { precision: 9, scale: 6, mode: 'number' }),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  shortAddress: varchar('short_address', { length: 300 }).notNull().default(''),
  longAddress: text('long_address').notNull().default(''),
  syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Customers entered in Lystloc by field staff (v1.1/get/customer_details). Can be linked to a HelpDesk site. */
export const lystlocCustomers = pgTable(
  'lystloc_customers',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    customerId: varchar('customer_id', { length: 60 }).notNull().unique(),
    customerCode: varchar('customer_code', { length: 60 }).notNull().default(''),
    customerName: varchar('customer_name', { length: 200 }).notNull(),
    address: text('address').notNull().default(''),
    latitude: numeric('latitude', { precision: 9, scale: 6, mode: 'number' }),
    longitude: numeric('longitude', { precision: 9, scale: 6, mode: 'number' }),
    addedOn: varchar('added_on', { length: 30 }).notNull().default(''),
    contactsCount: integer('contacts_count').notNull().default(0),
    empId: varchar('emp_id', { length: 140 }).notNull().default(''),
    empName: varchar('emp_name', { length: 140 }).notNull().default(''),
    siteId: bigint('site_id', { mode: 'number' }).references(() => sites.id, { onDelete: 'set null' }),
    contactsSyncedAt: timestamp('contacts_synced_at', { withTimezone: true }),
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('lystloc_customers_name_idx').on(t.customerName), index('lystloc_customers_site_idx').on(t.siteId)],
);

/** Contacts of a Lystloc customer (v1.1/get/customer_contact_details), refreshed on demand. */
export const lystlocCustomerContacts = pgTable(
  'lystloc_customer_contacts',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    lystlocCustomerId: bigint('lystloc_customer_id', { mode: 'number' })
      .notNull()
      .references(() => lystlocCustomers.id, { onDelete: 'cascade' }),
    addedOn: varchar('added_on', { length: 30 }).notNull().default(''),
    name: varchar('name', { length: 200 }).notNull().default(''),
    phone: varchar('phone', { length: 40 }).notNull().default(''),
    email: varchar('email', { length: 200 }).notNull().default(''),
    address: text('address').notNull().default(''),
    website: varchar('website', { length: 300 }).notNull().default(''),
    cardImage: varchar('card_image', { length: 500 }).notNull().default(''),
  },
  (t) => [index('lystloc_customer_contacts_customer_idx').on(t.lystlocCustomerId)],
);

// ---- Service reports (engineer's completion report for one visit) -------------------------------

export const SR_STATUSES = ['Draft', 'Submitted', 'Verified', 'Rejected'] as const;
export type SrStatus = (typeof SR_STATUSES)[number];
export const EQUIPMENT_STATUSES = ['Fully Operational', 'Partially Operational', 'Temporarily Restored', 'Not Resolved', 'Further Visit Required', 'Awaiting Material', 'Awaiting Customer Approval'] as const;
export const SR_PHOTO_CATEGORIES = ['Before', 'During', 'After', 'Equipment', 'Additional'] as const;
export const SR_SIGNERS = ['Customer', 'Engineer'] as const;

/** One report per visit; a work order with repeat visits has one report per visit. */
export const serviceReports = pgTable(
  'service_reports',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    reportNo: varchar('report_no', { length: 30 }).notNull().unique(),
    callId: bigint('call_id', { mode: 'number' }).notNull().references(() => serviceCalls.id, { onDelete: 'restrict' }),
    ticketId: bigint('ticket_id', { mode: 'number' }).references(() => tickets.id, { onDelete: 'set null' }),
    customerId: bigint('customer_id', { mode: 'number' }).notNull().references(() => customers.id, { onDelete: 'restrict' }),
    siteId: bigint('site_id', { mode: 'number' }).notNull().references(() => sites.id, { onDelete: 'restrict' }),
    engineerId: bigint('engineer_id', { mode: 'number' }).references(() => engineers.id, { onDelete: 'set null' }),
    status: varchar('status', { length: 20 }).$type<SrStatus>().notNull().default('Draft'),
    revision: integer('revision').notNull().default(0),
    // Section A: alternate site contact (masters are never changed from here)
    altContactName: varchar('alt_contact_name', { length: 140 }).notNull().default(''),
    altContactMobile: varchar('alt_contact_mobile', { length: 20 }).notNull().default(''),
    altContactDesignation: varchar('alt_contact_designation', { length: 100 }).notNull().default(''),
    technicalNotes: text('technical_notes').notNull().default(''),
    // Section C: work performed
    problemObserved: text('problem_observed').notNull().default(''),
    initialInspection: text('initial_inspection').notNull().default(''),
    diagnosis: text('diagnosis').notNull().default(''),
    workPerformed: text('work_performed').notNull().default(''),
    rectification: text('rectification').notNull().default(''),
    testing: text('testing').notNull().default(''),
    equipmentStatus: varchar('equipment_status', { length: 40 }).notNull().default(''),
    statusReason: text('status_reason').notNull().default(''),
    pendingIssues: text('pending_issues').notNull().default(''),
    recommendations: text('recommendations').notNull().default(''),
    followUpRequired: boolean('follow_up_required').notNull().default(false),
    followUpNote: text('follow_up_note').notNull().default(''),
    remarks: text('remarks').notNull().default(''),
    photoException: text('photo_exception').notNull().default(''),
    // Section F: labour and visit
    arrivalAt: timestamp('arrival_at', { withTimezone: true }),
    workStartAt: timestamp('work_start_at', { withTimezone: true }),
    workEndAt: timestamp('work_end_at', { withTimezone: true }),
    checkoutAt: timestamp('checkout_at', { withTimezone: true }),
    labourHours: numeric('labour_hours', { precision: 6, scale: 2, mode: 'number' }),
    travelMinutes: integer('travel_minutes'),
    technicians: integer('technicians').notNull().default(1),
    // Section 4: extra work needing a revised estimate (engineer cannot change charges)
    additionalWorkNote: text('additional_work_note').notNull().default(''),
    // Section G: customer feedback
    rating: integer('rating'),
    feedback: text('feedback').notNull().default(''),
    customerRemarks: text('customer_remarks').notNull().default(''),
    issueResolved: boolean('issue_resolved'),
    equipmentWorking: boolean('equipment_working'),
    anotherVisit: boolean('another_visit'),
    wouldRecommend: boolean('would_recommend'),
    feedbackName: varchar('feedback_name', { length: 140 }).notNull().default(''),
    feedbackDesignation: varchar('feedback_designation', { length: 100 }).notNull().default(''),
    feedbackAt: timestamp('feedback_at', { withTimezone: true }),
    customerNotAvailable: boolean('customer_not_available').notNull().default(false),
    notAvailableReason: text('not_available_reason').notNull().default(''),
    // Section H: acknowledgement
    ackConfirmed: boolean('ack_confirmed').notNull().default(false),
    ackAt: timestamp('ack_at', { withTimezone: true }),
    ackDevice: varchar('ack_device', { length: 300 }).notNull().default(''),
    signatureRefused: boolean('signature_refused').notNull().default(false),
    refusalReason: text('refusal_reason').notNull().default(''),
    // Workflow
    submitToken: varchar('submit_token', { length: 64 }),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    submittedBy: integer('submitted_by').references(() => users.id, { onDelete: 'set null' }),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    verifiedBy: integer('verified_by').references(() => users.id, { onDelete: 'set null' }),
    reviewRemarks: text('review_remarks').notNull().default(''),
    pdfAttachmentId: bigint('pdf_attachment_id', { mode: 'number' }).references(() => attachments.id, { onDelete: 'set null' }),
    pdfError: text('pdf_error').notNull().default(''),
    ...audit,
  },
  (t) => [
    uniqueIndex('service_reports_call_unique').on(t.callId),
    index('service_reports_ticket_idx').on(t.ticketId),
    index('service_reports_status_idx').on(t.status, t.submittedAt),
    index('service_reports_engineer_idx').on(t.engineerId),
    check('service_reports_status_check', inList(t.status, SR_STATUSES)),
    check('service_reports_rating_check', sql`${t.rating} is null or ${t.rating} between 1 and 5`),
  ],
);

export const serviceReportPhotos = pgTable(
  'service_report_photos',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    reportId: bigint('report_id', { mode: 'number' }).notNull().references(() => serviceReports.id, { onDelete: 'cascade' }),
    category: varchar('category', { length: 20 }).notNull(),
    filePath: varchar('file_path', { length: 300 }).notNull(),
    mimeType: varchar('mime_type', { length: 40 }).notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    width: integer('width'),
    height: integer('height'),
    caption: varchar('caption', { length: 300 }).notNull().default(''),
    uploadedBy: integer('uploaded_by').references(() => users.id, { onDelete: 'set null' }),
    uploadedAt: timestamp('uploaded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('service_report_photos_report_idx').on(t.reportId), check('service_report_photos_category_check', inList(t.category, SR_PHOTO_CATEGORIES))],
);

export const serviceReportMaterials = pgTable(
  'service_report_materials',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    reportId: bigint('report_id', { mode: 'number' }).notNull().references(() => serviceReports.id, { onDelete: 'cascade' }),
    itemCode: varchar('item_code', { length: 140 }).notNull().default(''),
    itemName: varchar('item_name', { length: 200 }).notNull(),
    description: text('description').notNull().default(''),
    qty: numeric('qty', { precision: 12, scale: 3, mode: 'number' }).notNull(),
    uom: varchar('uom', { length: 20 }).notNull().default('Nos'),
    serialNo: varchar('serial_no', { length: 140 }).notNull().default(''),
    remarks: text('remarks').notNull().default(''),
    estCost: numeric('est_cost', { precision: 12, scale: 2, mode: 'number' }),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (t) => [index('service_report_materials_report_idx').on(t.reportId), check('service_report_materials_qty_check', sql`${t.qty} > 0`)],
);

export const serviceReportSignatures = pgTable(
  'service_report_signatures',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    reportId: bigint('report_id', { mode: 'number' }).notNull().references(() => serviceReports.id, { onDelete: 'cascade' }),
    signerType: varchar('signer_type', { length: 10 }).notNull(),
    signerName: varchar('signer_name', { length: 140 }).notNull(),
    designation: varchar('designation', { length: 100 }).notNull().default(''),
    filePath: varchar('file_path', { length: 300 }).notNull(),
    signedAt: timestamp('signed_at', { withTimezone: true }).notNull().defaultNow(),
    device: varchar('device', { length: 300 }).notNull().default(''),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [uniqueIndex('service_report_signatures_unique').on(t.reportId, t.signerType), check('service_report_signatures_type_check', inList(t.signerType, SR_SIGNERS))],
);

export const serviceReportRevisions = pgTable(
  'service_report_revisions',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    reportId: bigint('report_id', { mode: 'number' }).notNull().references(() => serviceReports.id, { onDelete: 'cascade' }),
    revisionNo: integer('revision_no').notNull(),
    previousData: jsonb('previous_data'),
    updatedData: jsonb('updated_data').notNull(),
    reason: text('reason').notNull().default(''),
    revisedBy: integer('revised_by').references(() => users.id, { onDelete: 'set null' }),
    revisedAt: timestamp('revised_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('service_report_revisions_unique').on(t.reportId, t.revisionNo)],
);

export const serviceReportApprovals = pgTable(
  'service_report_approvals',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    reportId: bigint('report_id', { mode: 'number' }).notNull().references(() => serviceReports.id, { onDelete: 'cascade' }),
    action: varchar('action', { length: 20 }).notNull(), // Submitted | Approved | Rejected
    actionBy: integer('action_by').references(() => users.id, { onDelete: 'set null' }),
    remarks: text('remarks').notNull().default(''),
    actionAt: timestamp('action_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('service_report_approvals_report_idx').on(t.reportId, t.actionAt)],
);


// ---- Serial Number & Warranty Verification (reference copy of ERPNext data; ERPNext stays the source of truth) ----

export const WARRANTY_STATUSES = ['Under Warranty', 'Warranty Expired', 'Warranty Not Started', 'Warranty Information Missing', 'Warranty Not Applicable'] as const;
export type WarrantyStatus = (typeof WARRANTY_STATUSES)[number];
export const TRACE_STATUSES = ['Verified', 'Original Sales Order Not Found', 'Multiple Transactions', 'Inconsistent', 'Not Delivered'] as const;
/** One ERPNext document that proves where a serial number went. */
export type SerialEvidence = {
  doctype: 'Delivery Note' | 'Sales Invoice' | 'Sales Order' | 'Serial No' | 'Warranty Claim';
  name: string;
  date: string | null;
  customer: string | null;
  isReturn?: boolean;
  docstatus?: number;
  status?: string;
  via: string; // how the link was proven, e.g. "Serial and Batch Bundle SABB-0001" or "serial no field"
  salesOrder?: string | null;
};
export type SerialSnapshot = {
  serialNo: string;
  itemCode: string;
  itemName: string;
  customer: string | null;
  salesOrder: string | null;
  deliveryNote: string | null;
  deliveryDate: string | null;
  warrantyStart: string | null;
  warrantyExpiry: string | null;
  warrantyStatus: WarrantyStatus;
  ownership: 'Matches' | 'Other customer' | 'Unknown';
  checkedAt: string;
};

export const erpSerials = pgTable(
  'erp_serials',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    serialNo: varchar('serial_no', { length: 140 }).notNull(),
    existsInErpnext: boolean('exists_in_erpnext').notNull().default(true), // a Serial No document exists (else: only typed on a Delivery Note)
    itemCode: varchar('item_code', { length: 140 }).notNull().default(''),
    itemName: varchar('item_name', { length: 200 }).notNull().default(''),
    description: text('description').notNull().default(''),
    itemGroup: varchar('item_group', { length: 140 }).notNull().default(''),
    brand: varchar('brand', { length: 140 }).notNull().default(''),
    erpStatus: varchar('erp_status', { length: 40 }).notNull().default(''),
    warehouse: varchar('warehouse', { length: 140 }).notNull().default(''),
    company: varchar('company', { length: 140 }).notNull().default(''),
    /** ERPNext Customer name (id) the item was last delivered to, and the matching HelpDesk Pro customer. */
    erpCustomer: varchar('erp_customer', { length: 255 }),
    customerId: bigint('customer_id', { mode: 'number' }).references(() => customers.id, { onDelete: 'set null' }),
    ownership: varchar('ownership', { length: 30 }).notNull().default('Unknown'), // Delivered | Returned | Transferred | In stock | Unknown
    salesOrder: varchar('sales_order', { length: 140 }),
    salesOrderDate: date('sales_order_date', { mode: 'string' }),
    salesOrderStatus: varchar('sales_order_status', { length: 40 }).notNull().default(''),
    salesOrderQty: numeric('sales_order_qty', { precision: 14, scale: 3, mode: 'number' }),
    salesperson: varchar('salesperson', { length: 200 }).notNull().default(''),
    deliveryNote: varchar('delivery_note', { length: 140 }),
    deliveryDate: date('delivery_date', { mode: 'string' }),
    salesInvoice: varchar('sales_invoice', { length: 140 }),
    invoiceDate: date('invoice_date', { mode: 'string' }),
    warrantyPeriodDays: integer('warranty_period_days'),
    warrantyStart: date('warranty_start', { mode: 'string' }),
    warrantyExpiry: date('warranty_expiry', { mode: 'string' }),
    warrantySource: varchar('warranty_source', { length: 120 }).notNull().default(''),
    amcExpiry: date('amc_expiry', { mode: 'string' }),
    traceStatus: varchar('trace_status', { length: 40 }).notNull().default('Original Sales Order Not Found'),
    issues: jsonb('issues').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    evidence: jsonb('evidence').$type<SerialEvidence[]>().notNull().default(sql`'[]'::jsonb`),
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('erp_serials_serial_unique').on(sql`lower(${t.serialNo})`),
    index('erp_serials_customer_idx').on(t.customerId),
    index('erp_serials_erp_customer_idx').on(t.erpCustomer),
    index('erp_serials_item_idx').on(t.itemCode),
    index('erp_serials_so_idx').on(t.salesOrder),
  ],
);

/** ERPNext Delivery Note → Asset import: one row per delivered item (or serial) per run. */
export const erpDnAssetLog = pgTable(
  'erp_dn_asset_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    runId: varchar('run_id', { length: 40 }).notNull(),
    mode: varchar('mode', { length: 20 }).notNull(), // test | import | schedule
    deliveryNote: varchar('delivery_note', { length: 140 }).notNull().default(''),
    dnItem: varchar('dn_item', { length: 140 }).notNull().default(''),
    itemCode: varchar('item_code', { length: 140 }).notNull().default(''),
    serialNo: varchar('serial_no', { length: 140 }).notNull().default(''),
    erpCustomer: varchar('erp_customer', { length: 255 }).notNull().default(''),
    customerId: bigint('customer_id', { mode: 'number' }).references(() => customers.id, { onDelete: 'set null' }),
    assetId: bigint('asset_id', { mode: 'number' }).references(() => assets.id, { onDelete: 'set null' }),
    action: varchar('action', { length: 20 }).notNull(), // created | updated | existing | skipped | attention | failed
    message: text('message').notNull().default(''),
    byUser: integer('by_user'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('erp_dn_asset_log_run_idx').on(t.runId), index('erp_dn_asset_log_dn_idx').on(t.deliveryNote), index('erp_dn_asset_log_created_idx').on(t.createdAt)],
);

/** Customer-wise fetches from ERPNext: when, how many, what went wrong. */
export const erpSerialSyncs = pgTable('erp_serial_syncs', {
  customerId: bigint('customer_id', { mode: 'number' })
    .primaryKey()
    .references(() => customers.id, { onDelete: 'cascade' }),
  syncedAt: timestamp('synced_at', { withTimezone: true }),
  serials: integer('serials').notNull().default(0),
  error: text('error').notNull().default(''),
  byUser: integer('by_user'),
});


/** Who was assigned to a visit, how they were ranked by the recommendation engine at that moment, and any override. */
export const assignmentAudits = pgTable(
  'assignment_audits',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    callId: bigint('call_id', { mode: 'number' })
      .notNull()
      .references(() => serviceCalls.id, { onDelete: 'cascade' }),
    ticketId: bigint('ticket_id', { mode: 'number' }),
    engineerId: bigint('engineer_id', { mode: 'number' })
      .notNull()
      .references(() => engineers.id, { onDelete: 'cascade' }),
    isLead: boolean('is_lead').notNull().default(false),
    rank: integer('rank'),
    score: integer('score'),
    match: varchar('match', { length: 20 }).notNull().default(''),
    availability: varchar('availability', { length: 30 }).notNull().default(''),
    reasons: jsonb('reasons').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    overrideReason: text('override_reason').notNull().default(''),
    assignedBy: integer('assigned_by'),
    assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('assignment_audits_call_idx').on(t.callId), index('assignment_audits_engineer_idx').on(t.engineerId)],
);

// ---- Customer feedback portal -------------------------------------------------------------

export const FEEDBACK_STATUSES = ['Link Generated', 'WhatsApp Opened', 'Sent', 'Received', 'Revoked'] as const;
export const FEEDBACK_BEHAVIOUR = ['Excellent', 'Good', 'Average', 'Poor'] as const;
export const FEEDBACK_RESOLUTION = ['Yes', 'Partial', 'No'] as const;

/**
 * One feedback request per completed work order (a new one only when the old link is replaced or the
 * work order is reopened after feedback). The link token is stored as a SHA-256 hash (lookup) and
 * encrypted (so staff can copy the same link again); the public form never sees any database id.
 */
export const feedbackRequests = pgTable(
  'feedback_requests',
  {
    id: serial('id').primaryKey(),
    feedbackNo: varchar('feedback_no', { length: 20 }).notNull().unique(),
    ticketId: integer('ticket_id').notNull().references(() => tickets.id),
    customerId: integer('customer_id').notNull().references(() => customers.id),
    contactId: integer('contact_id').references(() => contacts.id),
    contactName: varchar('contact_name', { length: 140 }).notNull().default(''),
    contactMobile: varchar('contact_mobile', { length: 20 }).notNull().default(''),
    engineerId: integer('engineer_id').references(() => engineers.id),
    callId: integer('call_id').references(() => serviceCalls.id),
    reportId: integer('report_id').references(() => serviceReports.id),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    tokenHash: varchar('token_hash', { length: 64 }).notNull().unique(),
    tokenEnc: text('token_enc'),
    status: varchar('status', { length: 20 }).notNull().default('Link Generated'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    openedAt: timestamp('opened_at', { withTimezone: true }),
    whatsappOpenedAt: timestamp('whatsapp_opened_at', { withTimezone: true }),
    whatsappTo: varchar('whatsapp_to', { length: 20 }).notNull().default(''),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    overallRating: integer('overall_rating'),
    behaviour: varchar('behaviour', { length: 12 }),
    resolution: varchar('resolution', { length: 10 }),
    comment: text('comment').notNull().default(''),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    source: varchar('source', { length: 20 }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: integer('revoked_by').references(() => users.id),
    revokedReason: text('revoked_reason').notNull().default(''),
    createdBy: integer('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('feedback_requests_one_active').on(t.ticketId).where(sql`${t.status} <> 'Revoked' and ${t.submittedAt} is null`),
    index('feedback_requests_ticket_idx').on(t.ticketId),
    index('feedback_requests_customer_idx').on(t.customerId, t.submittedAt),
    index('feedback_requests_engineer_idx').on(t.engineerId, t.submittedAt),
    check('feedback_requests_status_check', sql`${t.status} in ('Link Generated', 'WhatsApp Opened', 'Sent', 'Received', 'Revoked')`),
    check('feedback_requests_rating_check', sql`${t.overallRating} is null or ${t.overallRating} between 1 and 5`),
    check('feedback_requests_behaviour_check', sql`${t.behaviour} is null or ${t.behaviour} in ('Excellent', 'Good', 'Average', 'Poor')`),
    check('feedback_requests_resolution_check', sql`${t.resolution} is null or ${t.resolution} in ('Yes', 'Partial', 'No')`),
  ],
);

/** What happened to a feedback request: generated, WhatsApp opened, link copied, opened by the customer, received, replaced. */
export const feedbackEvents = pgTable(
  'feedback_events',
  {
    id: serial('id').primaryKey(),
    requestId: integer('request_id').notNull().references(() => feedbackRequests.id, { onDelete: 'cascade' }),
    event: varchar('event', { length: 30 }).notNull(),
    detail: text('detail').notNull().default(''),
    userId: integer('user_id').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('feedback_events_request_idx').on(t.requestId, t.createdAt)],
);

// ---- Module guides (help box) -------------------------------------------------------------

/** Administrator changes to a module guide. Default content lives in code (guides/defaults.ts). */
export const moduleGuides = pgTable('module_guides', {
  key: varchar('key', { length: 40 }).primaryKey(),
  title: varchar('title', { length: 120 }),
  summary: text('summary'),
  steps: jsonb('steps').$type<string[]>(),
  notes: jsonb('notes').$type<string[]>(),
  enabled: boolean('enabled').notNull().default(true),
  /** Raised when an administrator marks a change as important: users who hid the guide see it again. */
  version: integer('version').notNull().default(1),
  updatedBy: integer('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Each user's own choice per guide: expanded, collapsed or dismissed (and the guide version it applies to). */
export const userGuidePrefs = pgTable(
  'user_guide_prefs',
  {
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    guideKey: varchar('guide_key', { length: 40 }).notNull(),
    state: varchar('state', { length: 12 }).notNull(),
    version: integer('version').notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.guideKey] }), check('user_guide_prefs_state_check', sql`${t.state} in ('expanded', 'collapsed', 'dismissed')`)],
);

// ---- ERPNext Projects (read-only copy; ERPNext is the master) ---------------------------------

/**
 * Projects synced from ERPNext. `name` is the ERPNext Project ID — the stable reference work orders keep.
 * `id` is only a short local key for addresses (/projects/12). Nothing is written back to ERPNext.
 */
export const erpProjects = pgTable(
  'erp_projects',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 140 }).notNull().unique(),
    projectName: varchar('project_name', { length: 255 }).notNull().default(''),
    status: varchar('status', { length: 40 }).notNull().default(''),
    projectType: varchar('project_type', { length: 140 }).notNull().default(''),
    priority: varchar('priority', { length: 40 }).notNull().default(''),
    customerErpnextId: varchar('customer_erpnext_id', { length: 140 }).notNull().default(''),
    customerId: bigint('customer_id', { mode: 'number' }).references(() => customers.id, { onDelete: 'set null' }),
    company: varchar('company', { length: 140 }).notNull().default(''),
    department: varchar('department', { length: 140 }).notNull().default(''),
    salesOrder: varchar('sales_order', { length: 140 }).notNull().default(''),
    expectedStart: date('expected_start', { mode: 'string' }),
    expectedEnd: date('expected_end', { mode: 'string' }),
    actualStart: date('actual_start', { mode: 'string' }),
    actualEnd: date('actual_end', { mode: 'string' }),
    percentComplete: numeric('percent_complete', { precision: 5, scale: 1, mode: 'number' }),
    notes: text('notes').notNull().default(''),
    isActive: boolean('is_active').notNull().default(true),
    erpModifiedAt: timestamp('erp_modified_at', { withTimezone: true }),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('erp_projects_customer_idx').on(t.customerId), index('erp_projects_status_idx').on(t.status)],
);

/** Two-way work order sync with ERPNext: one row per attempt or event (successes, failures, conflicts, skips). */
export const erpWoSyncLog = pgTable(
  'erp_wo_sync_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    ticketId: bigint('ticket_id', { mode: 'number' }).references(() => tickets.id, { onDelete: 'cascade' }),
    customerId: bigint('customer_id', { mode: 'number' }),
    /** hdp_to_erp | erp_to_hdp */
    direction: varchar('direction', { length: 12 }).notNull(),
    /** create | link | update | submit | skip | conflict | prepare | initial */
    operation: varchar('operation', { length: 12 }).notNull(),
    /** success | failed | skipped | conflict */
    status: varchar('status', { length: 10 }).notNull(),
    sourceDoc: varchar('source_doc', { length: 140 }).notNull().default(''),
    destDoc: varchar('dest_doc', { length: 140 }).notNull().default(''),
    message: text('message').notNull().default(''),
    attempt: integer('attempt').notNull().default(1),
    nextRetryAt: timestamp('next_retry_at', { withTimezone: true }),
    /** What was sent; for a conflict, the ERPNext values that were replaced (kept for review). */
    sent: jsonb('sent').$type<Record<string, unknown> | null>(),
    previous: jsonb('previous').$type<Record<string, unknown> | null>(),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    reviewedBy: integer('reviewed_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('erp_wo_sync_log_ticket_idx').on(t.ticketId), index('erp_wo_sync_log_created_idx').on(t.createdAt), index('erp_wo_sync_log_status_idx').on(t.status)],
);

/** Password reset links (Forgot password). Only a hash of the token is stored; one use; short life. */
export const passwordResets = pgTable(
  'password_resets',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: varchar('token_hash', { length: 64 }).notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    requestedIp: varchar('requested_ip', { length: 64 }).notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('password_resets_user_idx').on(t.userId)],
);

// ---------------------------------------------------------------------------------------------
// Error Management: one row per distinct open error (repeats are grouped), every occurrence,
// and a timeline of every action. Messages are sanitized before they are stored.
// ---------------------------------------------------------------------------------------------
export const ERROR_CATEGORIES = ['User input', 'Validation', 'API', 'Integration', 'Database', 'Permission', 'System'] as const;
export const ERROR_SEVERITIES = ['Critical', 'High', 'Medium', 'Low'] as const;
export const ERROR_SOURCES = ['Frontend', 'Backend', 'API', 'Database', 'Background Job'] as const;
export const ERROR_STATUSES = ['New', 'Acknowledged', 'Investigating', 'Resolved', 'Ignored'] as const;

export const errorLogs = pgTable(
  'error_logs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    code: varchar('code', { length: 20 }).notNull().unique(), // ERR-000123
    fingerprint: varchar('fingerprint', { length: 64 }).notNull(),
    title: varchar('title', { length: 300 }).notNull(),
    message: text('message').notNull().default(''),
    category: varchar('category', { length: 20 }).notNull(),
    module: varchar('module', { length: 60 }).notNull().default('System'),
    page: varchar('page', { length: 300 }).notNull().default(''),
    fieldName: varchar('field_name', { length: 120 }).notNull().default(''),
    recordId: varchar('record_id', { length: 60 }).notNull().default(''),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }), // first user
    role: varchar('role', { length: 200 }).notNull().default(''),
    severity: varchar('severity', { length: 10 }).notNull(),
    source: varchar('source', { length: 20 }).notNull(),
    operation: varchar('operation', { length: 200 }).notNull().default(''), // e.g. POST /api/customers/:id/assets
    httpStatus: integer('http_status'),
    assignedTo: integer('assigned_to').references(() => users.id, { onDelete: 'set null' }),
    status: varchar('status', { length: 15 }).notNull().default('New'),
    resolutionNotes: text('resolution_notes').notNull().default(''),
    resolvedBy: integer('resolved_by').references(() => users.id, { onDelete: 'set null' }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    occurrences: integer('occurrences').notNull().default(1),
    firstAt: timestamp('first_at', { withTimezone: true }).notNull().defaultNow(),
    lastAt: timestamp('last_at', { withTimezone: true }).notNull().defaultNow(),
    traceId: varchar('trace_id', { length: 40 }).notNull(), // latest occurrence
    technical: text('technical').notNull().default(''), // sanitized stack / details: Admin only
    retry: text('retry'), // JSON { kind, ... } when a safe retry exists
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
    escalatedAt: timestamp('escalated_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Repeats of an open error are grouped into one row
    uniqueIndex('error_logs_open_fp').on(t.fingerprint).where(sql`${t.status} in ('New', 'Acknowledged', 'Investigating')`),
    index('error_logs_last_idx').on(t.lastAt),
    index('error_logs_status_idx').on(t.status, t.severity),
    index('error_logs_module_idx').on(t.module),
    index('error_logs_category_idx').on(t.category),
    index('error_logs_assigned_idx').on(t.assignedTo),
    index('error_logs_trace_idx').on(t.traceId),
  ],
);

export const errorOccurrences = pgTable(
  'error_occurrences',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    logId: bigint('log_id', { mode: 'number' }).notNull().references(() => errorLogs.id, { onDelete: 'cascade' }),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    role: varchar('role', { length: 200 }).notNull().default(''),
    page: varchar('page', { length: 300 }).notNull().default(''),
    recordId: varchar('record_id', { length: 60 }).notNull().default(''),
    traceId: varchar('trace_id', { length: 40 }).notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('error_occ_log_idx').on(t.logId, t.at), index('error_occ_user_idx').on(t.userId, t.at), index('error_occ_trace_idx').on(t.traceId)],
);

export const errorLogEvents = pgTable(
  'error_log_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    logId: bigint('log_id', { mode: 'number' }).notNull().references(() => errorLogs.id, { onDelete: 'cascade' }),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    action: varchar('action', { length: 30 }).notNull(), // created | viewed | status | assigned | severity | note | escalated | retry | notified | reopened
    detail: text('detail').notNull().default(''),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('error_events_log_idx').on(t.logId, t.at)],
);

/** Deleted error logs (Admin, resolved/ignored only, or retention): who, when, what. */
export const errorLogDeletions = pgTable('error_log_deletions', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  code: varchar('code', { length: 20 }).notNull(),
  title: varchar('title', { length: 300 }).notNull(),
  status: varchar('status', { length: 15 }).notNull(),
  byUser: integer('by_user').references(() => users.id, { onDelete: 'set null' }), // null = retention
  reason: text('reason').notNull().default(''),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
});

// ---- Escalation Matrix (Phase 2 safe foundation) ---------------------------------

export const ESCALATION_TRIGGERS = [
  'ticket_unassigned',
  'ticket_unacknowledged',
  'first_response_sla_breached',
  'resolution_sla_breached',
  'scheduled_visit_missed',
  'work_order_overdue',
  'complaint_reopened',
  'repeated_complaint',
  'critical_complaint',
  'manual',
] as const;
export type EscalationTrigger = (typeof ESCALATION_TRIGGERS)[number];

export const ESCALATION_LEVELS = ['L0', 'L1', 'L2'] as const;
export type EscalationLevel = (typeof ESCALATION_LEVELS)[number];

export const ESCALATION_STATUSES = ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED', 'CANCELLED'] as const;
export type EscalationStatus = (typeof ESCALATION_STATUSES)[number];

export const ESCALATION_SOURCE_TYPES = ['ticket', 'service_call'] as const;
export type EscalationSourceType = (typeof ESCALATION_SOURCE_TYPES)[number];

export const ESCALATION_RECIPIENT_MODES = ['user', 'role', 'sla_policy_l1', 'sla_policy_l2', 'coordinator'] as const;
export type EscalationRecipientMode = (typeof ESCALATION_RECIPIENT_MODES)[number];

export const ESCALATION_CHANNELS = ['in_app', 'email'] as const;
export type EscalationChannel = (typeof ESCALATION_CHANNELS)[number];

export const ESCALATION_DELIVERY_STATUSES = ['PENDING', 'SENT', 'FAILED', 'SKIPPED'] as const;
export type EscalationDeliveryStatus = (typeof ESCALATION_DELIVERY_STATUSES)[number];

export const ESCALATION_RUN_STATUSES = ['RUNNING', 'COMPLETED', 'FAILED', 'SKIPPED_LOCKED'] as const;
export type EscalationRunStatus = (typeof ESCALATION_RUN_STATUSES)[number];

export const escalationRules = pgTable(
  'escalation_rules',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    name: varchar('name', { length: 120 }).notNull(),
    description: text('description').notNull().default(''),
    isActive: boolean('is_active').notNull().default(false),
    sourceType: varchar('source_type', { length: 20 }).$type<EscalationSourceType>().notNull().default('ticket'),
    triggerType: varchar('trigger_type', { length: 40 }).$type<EscalationTrigger>().notNull(),
    targetLevel: varchar('target_level', { length: 2 }).$type<EscalationLevel>().notNull().default('L2'),
    directToManagement: boolean('direct_to_management').notNull().default(false),
    priority: varchar('priority', { length: 2 }).$type<Priority | null>(),
    customerId: bigint('customer_id', { mode: 'number' }).references(() => customers.id, { onDelete: 'restrict' }),
    customerGroup: varchar('customer_group', { length: 140 }),
    coverage: varchar('coverage', { length: 20 }).$type<Coverage | null>(),
    categoryId: bigint('category_id', { mode: 'number' }).references(() => ticketCategories.id, { onDelete: 'restrict' }),
    slaPolicyId: bigint('sla_policy_id', { mode: 'number' }).references(() => slaPolicies.id, { onDelete: 'restrict' }),
    thresholdMinutes: integer('threshold_minutes').notNull().default(0),
    useBusinessHours: boolean('use_business_hours').notNull().default(true),
    includeSaturday: boolean('include_saturday').notNull().default(false),
    reminderIntervalMinutes: integer('reminder_interval_minutes').notNull().default(60),
    maxReminders: integer('max_reminders').notNull().default(0),
    recipientMode: varchar('recipient_mode', { length: 20 }).$type<EscalationRecipientMode>().notNull().default('user'),
    recipientUserId: integer('recipient_user_id').references(() => users.id, { onDelete: 'restrict' }),
    recipientRoleId: integer('recipient_role_id').references(() => roles.id, { onDelete: 'restrict' }),
    channels: jsonb('channels').$type<EscalationChannel[]>().notNull().default(['in_app']),
    resolveCondition: jsonb('resolve_condition').$type<Record<string, unknown>>().notNull().default({ autoResolveOnTicketClose: false }),
    includeExistingOpen: boolean('include_existing_open').notNull().default(false),
    effectiveFrom: timestamp('effective_from', { withTimezone: true }),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    activatedBy: integer('activated_by').references(() => users.id, { onDelete: 'set null' }),
    ...audit,
  },
  (t) => [
    uniqueIndex('escalation_rules_name_unique').on(sql`lower(${t.name})`).where(sql`${t.deletedAt} is null`),
    index('escalation_rules_active_trigger_idx').on(t.isActive, t.sourceType, t.triggerType),
    index('escalation_rules_customer_idx').on(t.customerId),
    index('escalation_rules_sla_idx').on(t.slaPolicyId),
    check('escalation_rules_source_check', inList(t.sourceType, ESCALATION_SOURCE_TYPES)),
    check('escalation_rules_trigger_check', inList(t.triggerType, ESCALATION_TRIGGERS)),
    check('escalation_rules_level_check', sql`${t.targetLevel} in ('L1', 'L2')`),
    check('escalation_rules_priority_check', sql`${t.priority} is null or ${t.priority} in ('P1', 'P2', 'P3', 'P4')`),
    check('escalation_rules_coverage_check', sql`${t.coverage} is null or ${t.coverage} in ('Warranty', 'AMC', 'Chargeable')`),
    check('escalation_rules_recipient_mode_check', inList(t.recipientMode, ESCALATION_RECIPIENT_MODES)),
    check('escalation_rules_threshold_check', sql`${t.thresholdMinutes} >= 0`),
    check('escalation_rules_reminder_interval_check', sql`${t.reminderIntervalMinutes} >= 0`),
    check('escalation_rules_max_reminders_check', sql`${t.maxReminders} >= 0 and ${t.maxReminders} <= 50`),
    check('escalation_rules_direct_level_check', sql`not ${t.directToManagement} or ${t.targetLevel} = 'L2'`),
  ],
);

export const escalationRuleAudit = pgTable(
  'escalation_rule_audit',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    ruleId: bigint('rule_id', { mode: 'number' }).notNull().references(() => escalationRules.id, { onDelete: 'restrict' }),
    action: varchar('action', { length: 30 }).notNull(),
    actorId: integer('actor_id').references(() => users.id, { onDelete: 'set null' }),
    oldValues: jsonb('old_values').$type<Record<string, unknown> | null>(),
    newValues: jsonb('new_values').$type<Record<string, unknown> | null>(),
    remarks: varchar('remarks', { length: 500 }).notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('escalation_rule_audit_rule_idx').on(t.ruleId, t.createdAt)],
);

export const escalations = pgTable(
  'escalations',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    escalationNo: varchar('escalation_no', { length: 24 }).notNull().unique(),
    ruleId: bigint('rule_id', { mode: 'number' }).references(() => escalationRules.id, { onDelete: 'restrict' }),
    sourceType: varchar('source_type', { length: 20 }).$type<EscalationSourceType>().notNull(),
    ticketId: bigint('ticket_id', { mode: 'number' }).references(() => tickets.id, { onDelete: 'restrict' }),
    serviceCallId: bigint('service_call_id', { mode: 'number' }).references(() => serviceCalls.id, { onDelete: 'restrict' }),
    customerId: bigint('customer_id', { mode: 'number' }).notNull().references(() => customers.id, { onDelete: 'restrict' }),
    assignedUserId: integer('assigned_user_id').references(() => users.id, { onDelete: 'set null' }),
    coordinatorUserId: integer('coordinator_user_id').references(() => users.id, { onDelete: 'set null' }),
    triggerType: varchar('trigger_type', { length: 40 }).$type<EscalationTrigger>().notNull(),
    level: varchar('level', { length: 2 }).$type<EscalationLevel>().notNull(),
    directManagement: boolean('direct_management').notNull().default(false),
    status: varchar('status', { length: 20 }).$type<EscalationStatus>().notNull().default('OPEN'),
    reason: text('reason').notNull(),
    occurrenceKey: varchar('occurrence_key', { length: 240 }).notNull(),
    slaDeadlineAt: timestamp('sla_deadline_at', { withTimezone: true }),
    breachedAt: timestamp('breached_at', { withTimezone: true }).notNull().defaultNow(),
    reminderCount: integer('reminder_count').notNull().default(0),
    lastRemindedAt: timestamp('last_reminded_at', { withTimezone: true }),
    nextReminderAt: timestamp('next_reminder_at', { withTimezone: true }),
    acknowledgedBy: integer('acknowledged_by').references(() => users.id, { onDelete: 'set null' }),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
    acknowledgementNote: text('acknowledgement_note').notNull().default(''),
    resolvedBy: integer('resolved_by').references(() => users.id, { onDelete: 'set null' }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolutionNote: text('resolution_note').notNull().default(''),
    cancelledBy: integer('cancelled_by').references(() => users.id, { onDelete: 'set null' }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelReason: text('cancel_reason').notNull().default(''),
    contextSnapshot: jsonb('context_snapshot').$type<Record<string, unknown>>().notNull().default({}),
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('escalations_occurrence_key_unique').on(t.occurrenceKey),
    index('escalations_status_level_idx').on(t.status, t.level, t.breachedAt),
    index('escalations_ticket_idx').on(t.ticketId),
    index('escalations_service_call_idx').on(t.serviceCallId),
    index('escalations_customer_idx').on(t.customerId),
    index('escalations_assigned_idx').on(t.assignedUserId),
    index('escalations_reminder_idx').on(t.status, t.nextReminderAt),
    check('escalations_source_check', inList(t.sourceType, ESCALATION_SOURCE_TYPES)),
    check(
      'escalations_exactly_one_source_check',
      sql`(${t.sourceType} = 'ticket' and ${t.ticketId} is not null and ${t.serviceCallId} is null) or (${t.sourceType} = 'service_call' and ${t.serviceCallId} is not null and ${t.ticketId} is null)`,
    ),
    check('escalations_trigger_check', inList(t.triggerType, ESCALATION_TRIGGERS)),
    check('escalations_level_check', inList(t.level, ESCALATION_LEVELS)),
    check('escalations_status_check', inList(t.status, ESCALATION_STATUSES)),
    check('escalations_reminder_count_check', sql`${t.reminderCount} >= 0`),
    check('escalations_ack_consistency_check', sql`${t.status} <> 'ACKNOWLEDGED' or ${t.acknowledgedAt} is not null`),
  ],
);

export const escalationActions = pgTable(
  'escalation_actions',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    escalationId: bigint('escalation_id', { mode: 'number' }).notNull().references(() => escalations.id, { onDelete: 'restrict' }),
    actionType: varchar('action_type', { length: 40 }).notNull(),
    fromStatus: varchar('from_status', { length: 20 }),
    toStatus: varchar('to_status', { length: 20 }),
    actorId: integer('actor_id').references(() => users.id, { onDelete: 'set null' }),
    note: text('note').notNull().default(''),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('escalation_actions_escalation_idx').on(t.escalationId, t.createdAt)],
);

export const escalationDeliveries = pgTable(
  'escalation_deliveries',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    escalationId: bigint('escalation_id', { mode: 'number' }).notNull().references(() => escalations.id, { onDelete: 'restrict' }),
    recipientUserId: integer('recipient_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    channel: varchar('channel', { length: 20 }).$type<EscalationChannel>().notNull(),
    dedupeKey: varchar('dedupe_key', { length: 260 }).notNull(),
    status: varchar('status', { length: 12 }).$type<EscalationDeliveryStatus>().notNull().default('PENDING'),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    nextRetryAt: timestamp('next_retry_at', { withTimezone: true }),
    lastError: text('last_error').notNull().default(''),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    payloadSnapshot: jsonb('payload_snapshot').$type<Record<string, unknown>>().notNull().default({}),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('escalation_deliveries_dedupe_unique').on(t.dedupeKey),
    index('escalation_deliveries_queue_idx').on(t.status, t.nextRetryAt),
    index('escalation_deliveries_escalation_idx').on(t.escalationId),
    check('escalation_deliveries_channel_check', inList(t.channel, ESCALATION_CHANNELS)),
    check('escalation_deliveries_status_check', inList(t.status, ESCALATION_DELIVERY_STATUSES)),
    check('escalation_deliveries_attempts_check', sql`${t.attempts} >= 0 and ${t.maxAttempts} >= 1`),
  ],
);

export const escalationRuns = pgTable(
  'escalation_runs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    triggerSource: varchar('trigger_source', { length: 30 }).notNull().default('scheduler'),
    status: varchar('status', { length: 20 }).$type<EscalationRunStatus>().notNull().default('RUNNING'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    evaluatedCount: integer('evaluated_count').notNull().default(0),
    openedCount: integer('opened_count').notNull().default(0),
    remindedCount: integer('reminded_count').notNull().default(0),
    resolvedCount: integer('resolved_count').notNull().default(0),
    errorSummary: text('error_summary').notNull().default(''),
  },
  (t) => [
    index('escalation_runs_started_idx').on(t.startedAt),
    check('escalation_runs_status_check', inList(t.status, ESCALATION_RUN_STATUSES)),
    check('escalation_runs_counts_check', sql`${t.evaluatedCount} >= 0 and ${t.openedCount} >= 0 and ${t.remindedCount} >= 0 and ${t.resolvedCount} >= 0`),
  ],
);

// ---------------------------------------------------------------------------------------------
// ERPNext Employee → Engineer sync log, and the ERPNext → HelpDesk assignment review list
// ---------------------------------------------------------------------------------------------
export const erpEmployeeSyncLog = pgTable(
  'erp_employee_sync_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    runId: varchar('run_id', { length: 40 }).notNull(),
    mode: varchar('mode', { length: 20 }).notNull(), // initial | schedule | retry | assignment
    employeeId: varchar('employee_id', { length: 140 }).notNull().default(''),
    employeeName: varchar('employee_name', { length: 200 }).notNull().default(''),
    engineerId: bigint('engineer_id', { mode: 'number' }).references(() => engineers.id, { onDelete: 'set null' }),
    operation: varchar('operation', { length: 30 }).notNull(), // created | updated | unchanged | deactivated | reactivated | linked-login | failed | ...
    direction: varchar('direction', { length: 20 }).notNull().default('erp_to_hdp'),
    status: varchar('status', { length: 15 }).notNull(), // success | failed | skipped
    message: text('message').notNull().default(''),
    retryCount: integer('retry_count').notNull().default(0),
    byUser: integer('by_user').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('erp_emp_log_created_idx').on(t.createdAt), index('erp_emp_log_emp_idx').on(t.employeeId), index('erp_emp_log_status_idx').on(t.status)],
);

/** Engineer on an ERPNext Maintenance Visit differs from the Work Order's "Assigned to": proposed change or admin review. */
export const erpAssignReviews = pgTable(
  'erp_assign_reviews',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    ticketId: bigint('ticket_id', { mode: 'number' }).notNull().references(() => tickets.id, { onDelete: 'cascade' }),
    mvName: varchar('mv_name', { length: 140 }).notNull(),
    salesPerson: varchar('sales_person', { length: 140 }).notNull().default(''),
    erpEmployeeId: varchar('erp_employee_id', { length: 140 }).notNull().default(''),
    engineerId: bigint('engineer_id', { mode: 'number' }).references(() => engineers.id, { onDelete: 'set null' }),
    proposedUserId: integer('proposed_user_id').references(() => users.id, { onDelete: 'set null' }),
    currentUserId: integer('current_user_id').references(() => users.id, { onDelete: 'set null' }),
    state: varchar('state', { length: 15 }).notNull().default('review'), // proposed | review | applied | dismissed
    reason: text('reason').notNull().default(''),
    erpModified: varchar('erp_modified', { length: 40 }).notNull().default(''),
    decidedBy: integer('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('erp_assign_reviews_open').on(t.ticketId).where(sql`${t.state} in ('proposed', 'review')`),
    index('erp_assign_reviews_state_idx').on(t.state, t.createdAt),
  ],
);

// ---------------------------------------------------------------------------------------------
// Onboarding: account invitations / email verification links (only a SHA-256 hash of the token is
// stored; single use; expiry) and the account audit trail.
// ---------------------------------------------------------------------------------------------
export const INVITATION_STATUSES = ['Draft', 'Sent', 'Pending Acceptance', 'Accepted', 'Expired', 'Revoked', 'Failed'] as const;
export const userInvitations = pgTable(
  'user_invitations',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    kind: varchar('kind', { length: 12 }).notNull().default('invite'), // invite | verify
    email: varchar('email', { length: 140 }).notNull(), // the address it was meant for
    tokenHash: varchar('token_hash', { length: 64 }).notNull().unique(),
    status: varchar('status', { length: 20 }).notNull().default('Draft'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    sentBy: integer('sent_by').references(() => users.id, { onDelete: 'set null' }),
    delivery: varchar('delivery', { length: 12 }).notNull().default('email'), // email | link (copied by an Admin in development)
    openedAt: timestamp('opened_at', { withTimezone: true }),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: integer('revoked_by').references(() => users.id, { onDelete: 'set null' }),
    failReason: text('fail_reason').notNull().default(''),
    failedAttempts: integer('failed_attempts').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('user_invitations_user_idx').on(t.userId, t.createdAt)],
);

export const userAccountEvents = pgTable(
  'user_account_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'cascade' }),
    action: varchar('action', { length: 40 }).notNull(),
    detail: text('detail').notNull().default(''),
    byUser: integer('by_user').references(() => users.id, { onDelete: 'set null' }),
    ip: varchar('ip', { length: 64 }).notNull().default(''),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('user_account_events_user_idx').on(t.userId, t.at), index('user_account_events_action_idx').on(t.action, t.at)],
);

// ---- Email Account Manager ----------------------------------------------------------------------------------------
// The app's own mailboxes (system mail: invitations, resets, alerts, customer emails). Secrets are AES-256-GCM
// encrypted (key: EMAIL_ENCRYPTION_KEY or derived from SESSION_SECRET) and never sent to the browser.
// The .env mailbox (MS_* / SMTP_*) stays as the fallback and shows as a read-only account.

export const EMAIL_PROVIDERS = ['Microsoft 365', 'Outlook', 'Gmail', 'Google Workspace', 'Custom SMTP / IMAP'] as const;
export const EMAIL_PURPOSES = ['General Company Email', 'Customer Support', 'Sales', 'Accounts', 'Purchase', 'Notifications', 'HR', 'Employee Communication', 'Management', 'Other'] as const;
export const EMAIL_AUTH_METHODS = ['OAuth (Microsoft 365 app)', 'Password / App Password', 'No authentication'] as const;

export const emailAccounts = pgTable(
  'email_accounts',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 140 }).notNull(),
    email: varchar('email', { length: 200 }).notNull(),
    company: varchar('company', { length: 140 }).notNull().default(''),
    provider: varchar('provider', { length: 30 }).notNull(),
    purpose: varchar('purpose', { length: 40 }).notNull().default('Notifications'),
    description: text('description').notNull().default(''),
    displayName: varchar('display_name', { length: 140 }).notNull().default(''),
    replyTo: varchar('reply_to', { length: 200 }).notNull().default(''),
    enabled: boolean('enabled').notNull().default(true),
    isDefaultOutgoing: boolean('is_default_outgoing').notNull().default(false),
    isDefaultIncoming: boolean('is_default_incoming').notNull().default(false),
    // Authentication
    authMethod: varchar('auth_method', { length: 40 }).notNull(),
    tenantId: varchar('tenant_id', { length: 100 }).notNull().default(''),
    clientId: varchar('client_id', { length: 100 }).notNull().default(''),
    clientSecretEnc: text('client_secret_enc'),
    username: varchar('username', { length: 200 }).notNull().default(''),
    passwordEnc: text('password_enc'),
    // Outgoing (SMTP or Microsoft Graph)
    outgoingEnabled: boolean('outgoing_enabled').notNull().default(true),
    smtpHost: varchar('smtp_host', { length: 200 }).notNull().default(''),
    smtpPort: integer('smtp_port').notNull().default(587),
    smtpSecurity: varchar('smtp_security', { length: 10 }).notNull().default('STARTTLS'), // SSL | STARTTLS | None
    smtpAuthRequired: boolean('smtp_auth_required').notNull().default(true),
    alwaysBcc: varchar('always_bcc', { length: 200 }).notNull().default(''),
    // Incoming (IMAP or Microsoft Graph) — tests and preview only for now
    incomingEnabled: boolean('incoming_enabled').notNull().default(false),
    imapHost: varchar('imap_host', { length: 200 }).notNull().default(''),
    imapPort: integer('imap_port').notNull().default(993),
    imapSecurity: varchar('imap_security', { length: 10 }).notNull().default('SSL'),
    imapFolder: varchar('imap_folder', { length: 200 }).notNull().default('INBOX'),
    validateCert: boolean('validate_cert').notNull().default(true),
    // Signature / footer appended to mail sent from this account
    signatureEnabled: boolean('signature_enabled').notNull().default(false),
    signatureHtml: text('signature_html').notNull().default(''),
    footerEnabled: boolean('footer_enabled').notNull().default(false),
    footerHtml: text('footer_html').notNull().default(''),
    // Advanced
    timeoutSeconds: integer('timeout_seconds').notNull().default(20),
    maxAttachmentMb: integer('max_attachment_mb').notNull().default(20),
    healthMonitoring: boolean('health_monitoring').notNull().default(true),
    errorRecipient: varchar('error_recipient', { length: 200 }).notNull().default(''),
    // Status (written by tests, sending and health checks)
    connectionStatus: varchar('connection_status', { length: 20 }).notNull().default('Not tested'), // Connected | Failed | Warning | Not tested
    healthStatus: varchar('health_status', { length: 30 }).notNull().default('Not checked'),
    healthCheckedAt: timestamp('health_checked_at', { withTimezone: true }),
    lastTestAt: timestamp('last_test_at', { withTimezone: true }),
    lastSentAt: timestamp('last_sent_at', { withTimezone: true }),
    lastIncomingCheckAt: timestamp('last_incoming_check_at', { withTimezone: true }),
    lastError: text('last_error').notNull().default(''),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
    tokenExpiresAt: timestamp('token_expires_at', { withTimezone: true }),
    grantedScopes: varchar('granted_scopes', { length: 500 }).notNull().default(''),
    lastAuthAt: timestamp('last_auth_at', { withTimezone: true }),
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedBy: integer('updated_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('email_accounts_name_uq').on(sql`lower(${t.name})`),
    uniqueIndex('email_accounts_default_out_uq').on(t.isDefaultOutgoing).where(sql`${t.isDefaultOutgoing}`),
    uniqueIndex('email_accounts_default_in_uq').on(t.isDefaultIncoming).where(sql`${t.isDefaultIncoming}`),
  ],
);

/** Every email the app sends (the app's email queue). Bodies are kept only for safe, retryable mail. */
export const emailLog = pgTable(
  'email_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    accountId: integer('account_id').references(() => emailAccounts.id, { onDelete: 'set null' }), // null = .env mailbox
    accountLabel: varchar('account_label', { length: 200 }).notNull().default(''),
    sender: varchar('sender', { length: 300 }).notNull().default(''),
    recipients: text('recipients').notNull().default(''),
    subject: varchar('subject', { length: 500 }).notNull().default(''),
    source: varchar('source', { length: 60 }).notNull().default('System'), // module that sent it
    status: varchar('status', { length: 15 }).notNull().default('Queued'), // Queued | Sending | Sent | Failed | Cancelled
    delivery: varchar('delivery', { length: 60 }).notNull().default(''), // e.g. "Accepted by Microsoft 365"
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error').notNull().default(''),
    messageId: varchar('message_id', { length: 300 }).notNull().default(''),
    retryable: boolean('retryable').notNull().default(false),
    body: jsonb('body'), // { html, text, cc, bcc, replyTo } only when retryable
    errorCode: varchar('error_code', { length: 20 }).notNull().default(''), // linked Error Log code
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
  },
  (t) => [index('email_log_created_idx').on(t.createdAt), index('email_log_status_idx').on(t.status, t.createdAt), index('email_log_account_idx').on(t.accountId, t.createdAt)],
);

/** Connection test results (one row per test; a diagnostics run shares runId). */
export const emailTestRuns = pgTable(
  'email_test_runs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    runId: varchar('run_id', { length: 40 }).notNull(),
    accountId: integer('account_id').references(() => emailAccounts.id, { onDelete: 'cascade' }), // null = .env mailbox
    test: varchar('test', { length: 60 }).notNull(),
    result: varchar('result', { length: 20 }).notNull(), // Successful | Failed | Warning | Not Applicable | Not Configured
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true }).notNull(),
    ms: integer('ms').notNull().default(0),
    code: varchar('code', { length: 60 }).notNull().default(''),
    message: text('message').notNull().default(''),
    solution: text('solution').notNull().default(''),
    field: varchar('field', { length: 60 }).notNull().default(''),
    runBy: integer('run_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [index('email_test_runs_acc_idx').on(t.accountId, t.startedAt)],
);

/** Configuration audit (credentials: only "changed", never the value). */
export const emailAccountAudit = pgTable(
  'email_account_audit',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    accountId: integer('account_id').references(() => emailAccounts.id, { onDelete: 'cascade' }),
    action: varchar('action', { length: 40 }).notNull(),
    field: varchar('field', { length: 60 }).notNull().default(''),
    previous: text('previous').notNull().default(''),
    next: text('next').notNull().default(''),
    byUser: integer('by_user').references(() => users.id, { onDelete: 'set null' }),
    ip: varchar('ip', { length: 64 }).notNull().default(''),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('email_account_audit_acc_idx').on(t.accountId, t.at)],
);


// ---- Live Engineer Tracking (background GPS from Traccar Client) -------------------------------------------------
// Phones run the free Traccar Client app, which posts positions straight to HelpDesk Pro (/api/gps/traccar).
// The device identifier works like a password: only its SHA-256 is stored; it is shown once at registration.

export const GPS_DEVICE_STATUSES = ['Pending', 'Active', 'Disabled', 'Replaced'] as const;
export const gpsDevices = pgTable(
  'gps_devices',
  {
    id: serial('id').primaryKey(),
    engineerId: bigint('engineer_id', { mode: 'number' }).notNull().references(() => engineers.id, { onDelete: 'cascade' }),
    deviceName: varchar('device_name', { length: 140 }).notNull().default(''),
    identifierHash: varchar('identifier_hash', { length: 64 }).notNull(),
    identifierHint: varchar('identifier_hint', { length: 12 }).notNull().default(''), // last 4 characters
    platform: varchar('platform', { length: 20 }).notNull().default('Android'), // Android | iOS
    model: varchar('model', { length: 140 }).notNull().default(''),
    mobile: varchar('mobile', { length: 20 }).notNull().default(''),
    status: varchar('status', { length: 12 }).notNull().default('Pending'),
    remarks: text('remarks').notNull().default(''),
    registeredAt: timestamp('registered_at', { withTimezone: true }).notNull().defaultNow(),
    registeredBy: integer('registered_by').references(() => users.id, { onDelete: 'set null' }),
    verifiedAt: timestamp('verified_at', { withTimezone: true }), // first valid message received
    lastOnlineAt: timestamp('last_online_at', { withTimezone: true }), // last message of any kind
    lastPositionAt: timestamp('last_position_at', { withTimezone: true }), // last fix time (stored or not)
    lastAccuracyM: integer('last_accuracy_m'),
    lastBatteryPct: integer('last_battery_pct'),
    lastCharging: boolean('last_charging'),
    messagesToday: integer('messages_today').notNull().default(0),
    replacedById: integer('replaced_by_id'),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('gps_devices_identifier_uq').on(t.identifierHash),
    // one working device per engineer
    uniqueIndex('gps_devices_one_live_uq').on(t.engineerId).where(sql`${t.status} in ('Pending', 'Active')`),
    index('gps_devices_engineer_idx').on(t.engineerId),
    check('gps_devices_status_check', inList(t.status, GPS_DEVICE_STATUSES)),
  ],
);

export const gpsDeviceEvents = pgTable(
  'gps_device_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    deviceId: integer('device_id').notNull().references(() => gpsDevices.id, { onDelete: 'cascade' }),
    action: varchar('action', { length: 40 }).notNull(),
    detail: text('detail').notNull().default(''),
    byUser: integer('by_user').references(() => users.id, { onDelete: 'set null' }),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('gps_device_events_device_idx').on(t.deviceId, t.at)],
);

export const TRACKING_SESSION_STATUSES = ['Active', 'Completed', 'Cancelled', 'Abandoned'] as const;
/** One engineer's trip to one call's site: Start Visit → Reached (or cancelled / abandoned). */
export const trackingSessions = pgTable(
  'tracking_sessions',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    ref: varchar('ref', { length: 20 }).notNull(),
    callId: bigint('call_id', { mode: 'number' }).notNull().references(() => serviceCalls.id, { onDelete: 'cascade' }),
    engineerId: bigint('engineer_id', { mode: 'number' }).notNull().references(() => engineers.id, { onDelete: 'cascade' }),
    deviceId: integer('device_id').references(() => gpsDevices.id, { onDelete: 'set null' }),
    status: varchar('status', { length: 12 }).notNull().default('Active'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    arrivalDetectedAt: timestamp('arrival_detected_at', { withTimezone: true }), // GPS inside the site geo-fence
    reachedAt: timestamp('reached_at', { withTimezone: true }), // engineer confirmed
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endReason: varchar('end_reason', { length: 200 }).notNull().default(''),
    startLat: numeric('start_lat', { precision: 9, scale: 6, mode: 'number' }),
    startLng: numeric('start_lng', { precision: 9, scale: 6, mode: 'number' }),
    destLat: numeric('dest_lat', { precision: 9, scale: 6, mode: 'number' }),
    destLng: numeric('dest_lng', { precision: 9, scale: 6, mode: 'number' }),
    lastLat: numeric('last_lat', { precision: 9, scale: 6, mode: 'number' }),
    lastLng: numeric('last_lng', { precision: 9, scale: 6, mode: 'number' }),
    lastAt: timestamp('last_at', { withTimezone: true }),
    lastAccuracyM: integer('last_accuracy_m'),
    gpsKm: numeric('gps_km', { precision: 8, scale: 2, mode: 'number' }).notNull().default(0), // measured: validated points
    roadKm: numeric('road_km', { precision: 8, scale: 2, mode: 'number' }), // estimated: road route start → site
    roadMethod: varchar('road_method', { length: 12 }), // road | estimated
    validPoints: integer('valid_points').notNull().default(0),
    rejectedPoints: integer('rejected_points').notNull().default(0),
    startedBy: integer('started_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [
    uniqueIndex('tracking_sessions_ref_uq').on(t.ref),
    uniqueIndex('tracking_sessions_one_active_uq').on(t.callId, t.engineerId).where(sql`${t.status} = 'Active'`),
    index('tracking_sessions_engineer_idx').on(t.engineerId, t.startedAt),
    index('tracking_sessions_call_idx').on(t.callId),
    index('tracking_sessions_active_idx').on(t.status).where(sql`${t.status} = 'Active'`),
    check('tracking_sessions_status_check', inList(t.status, TRACKING_SESSION_STATUSES)),
  ],
);

/**
 * Customer tracking links (/t/{token}). The token is looked up by its SHA-256; an AES-GCM copy lets the office
 * copy the same link again. One active link per call; revoked links stay for the record.
 */
export const trackingLinks = pgTable(
  'tracking_links',
  {
    id: serial('id').primaryKey(),
    callId: bigint('call_id', { mode: 'number' }).notNull().references(() => serviceCalls.id, { onDelete: 'cascade' }),
    sessionId: bigint('session_id', { mode: 'number' }), // latest tracking session of the visit
    customerId: bigint('customer_id', { mode: 'number' }),
    engineerId: bigint('engineer_id', { mode: 'number' }), // lead engineer when the link was made / trip started
    tokenHash: varchar('token_hash', { length: 64 }).notNull(),
    tokenEnc: text('token_enc'),
    status: varchar('status', { length: 10 }).notNull().default('Active'), // Active | Revoked (expiry is computed)
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: integer('revoked_by').references(() => users.id, { onDelete: 'set null' }),
    revokeReason: varchar('revoke_reason', { length: 200 }).notNull().default(''),
    // WhatsApp (manual click-to-chat): prepared → shared (we never claim "sent" or "delivered")
    shareStatus: varchar('share_status', { length: 20 }).notNull().default('Not prepared'), // Not prepared | Prepared | Shared | Cancelled
    preparedAt: timestamp('prepared_at', { withTimezone: true }),
    sharedAt: timestamp('shared_at', { withTimezone: true }), // "Mark as shared" / WhatsApp / copy pressed
    sharedVia: varchar('shared_via', { length: 20 }).notNull().default(''),
    sharedBy: integer('shared_by').references(() => users.id, { onDelete: 'set null' }),
    shareMobile: varchar('share_mobile', { length: 20 }).notNull().default(''),
    accessCount: integer('access_count').notNull().default(0),
    lastAccessAt: timestamp('last_access_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('tracking_links_hash_uq').on(t.tokenHash),
    uniqueIndex('tracking_links_one_active_uq').on(t.callId).where(sql`${t.status} = 'Active'`),
    index('tracking_links_call_idx').on(t.callId),
  ],
);

/** Customer page views (one row per link per visitor per 10 minutes; IP stored only as a hash). */
export const trackingLinkAccess = pgTable(
  'tracking_link_access',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    linkId: integer('link_id').references(() => trackingLinks.id, { onDelete: 'cascade' }), // null = unknown token
    callId: bigint('call_id', { mode: 'number' }),
    customerId: bigint('customer_id', { mode: 'number' }),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    visitor: varchar('visitor', { length: 16 }).notNull().default(''), // keyed hash of the IP, never the IP
    result: varchar('result', { length: 14 }).notNull(), // Shown | Expired | Revoked | Invalid | Rate limited
    failureReason: varchar('failure_reason', { length: 200 }).notNull().default(''),
    source: varchar('source', { length: 20 }).notNull().default('Customer page'),
    device: varchar('device', { length: 40 }).notNull().default(''),
    userAgent: varchar('user_agent', { length: 200 }).notNull().default(''),
  },
  (t) => [index('tracking_link_access_link_idx').on(t.linkId, t.at)],
);

/**
 * Tracking teams: which engineers a Service Manager may see. Membership is dated, so history stays correct:
 * a manager sees a past trip only if the engineer was in their team when it started.
 */
export const trackingTeams = pgTable(
  'tracking_teams',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 100 }).notNull(),
    managerUserId: integer('manager_user_id').references(() => users.id, { onDelete: 'set null' }),
    active: boolean('active').notNull().default(true),
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('tracking_teams_name_uq').on(sql`lower(${t.name})`), index('tracking_teams_manager_idx').on(t.managerUserId)],
);
export const trackingTeamMembers = pgTable(
  'tracking_team_members',
  {
    id: serial('id').primaryKey(),
    teamId: integer('team_id').notNull().references(() => trackingTeams.id, { onDelete: 'cascade' }),
    engineerId: bigint('engineer_id', { mode: 'number' }).notNull().references(() => engineers.id, { onDelete: 'cascade' }),
    startAt: timestamp('start_at', { withTimezone: true }).notNull().defaultNow(),
    endAt: timestamp('end_at', { withTimezone: true }),
    addedBy: integer('added_by').references(() => users.id, { onDelete: 'set null' }),
    endedBy: integer('ended_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [
    uniqueIndex('tracking_team_members_one_current_uq').on(t.engineerId).where(sql`${t.endAt} is null`),
    index('tracking_team_members_team_idx').on(t.teamId),
  ],
);
