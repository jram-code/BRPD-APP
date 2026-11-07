export type CheckStatus = 'outstanding' | 'pass' | 'fail' | 'na';

export type RegimeId = 'building-regs' | 'cdm';

export interface TemplateItem {
  ref: string;
  text: string;
  section: string;
}

export interface TemplateSection {
  title: string;
  key: string;
  items: TemplateItem[];
}

/** Non-secret Virtual PD link details, kept on the project so the app knows offline that it is linked. */
export interface VpdLinkInfo {
  linkId: string;
  baseUrl: string;
  linkedAt: string;
}

export interface ProjectConfig {
  metadata: ProjectMetadata;
  regime?: RegimeId;
  vpd?: VpdLinkInfo;
  sections: TemplateSection[];
  commissioningItems: TemplateItem[];
  statutoryDeclarations: TemplateItem[];
  generalObservations: TemplateItem[];
}

export interface ProjectMetadata {
  name: string;
  address: string;
  reference: string;
  description: string;
  bcBody: string;
  bcContact: string;
  company: string;
  inspector: string;
}

export interface Project {
  id: string;
  config: ProjectConfig;
  createdAt: string;
  updatedAt: string;
  synced: boolean;
}

export interface Inspection {
  id: string;
  projectId: string;
  visitNumber: number;
  date: string;
  inspectorName: string;
  siteContact: string;
  weather: string;
  notes: string;
  title?: string;
  nextVisitDate: string;
  /** Set when the inspector signs the visit off; triggers the push to Virtual PD. */
  signedOffAt?: string;
  signedOffBy?: string;
  createdAt: string;
  updatedAt: string;
  synced: boolean;
}

/** Close-out state of an action in Virtual PD (contract brpd-vpd/1). */
export type VpdQueryStatus = 'open' | 'evidence_submitted' | 'needs_rework' | 'closed' | 'wont_close' | 'withdrawn';

export interface EvidenceFile {
  name: string;
  url: string;
  uploadedAt: string;
}

export interface CheckItem {
  id: string;
  inspectionId: string;
  ref: string;
  section: string;
  /** Observed on this visit. Closing an action in Virtual PD never changes it. */
  text: string;
  status: CheckStatus;
  notes: string;
  priority: boolean;
  updatedAt: string;
  synced: boolean;

  // ---- Action schedule (inspector-owned, set at sign-off) ----
  /**
   * Stable id of the action across visits: the external_id sent to Virtual PD.
   * Defaults to this item's id; a carried-forward item keeps its predecessor's
   * while that action is still open, so a repeat finding is one query, not two.
   */
  actionId?: string;
  dueDate?: string;
  requiredVerification?: string;
  /** Last revision sent to Virtual PD for this action. */
  bridgeRevision?: number;

  // ---- Close-out state from Virtual PD (server-owned; never pushed by sync) ----
  externalQueryId?: string;
  vpdRevision?: number;
  vpdStatus?: VpdQueryStatus;
  vpdPermalink?: string;
  evidenceUrls?: string[];
  evidenceFiles?: EvidenceFile[];
  closeOutNote?: string;
  closeOutBy?: string;
  decisionNote?: string;
  closedAt?: string;
  closedBy?: string;
  /** 'vpd' = PD accepted evidence in Virtual PD; 'inspector' = verified on site in this app. */
  closureSource?: 'vpd' | 'inspector';
}

/** Outbound message waiting to reach Virtual PD (offline-first). */
export interface OutboxItem {
  id?: number;
  kind: 'push' | 'patch';
  eventId: string;
  projectId: string;
  inspectionId: string;
  /** Check item ids this message covers, keyed by action id (external_id). */
  itemIds: Record<string, string[]>;
  message: Record<string, unknown>;
  status: 'pending' | 'dead';
  attempts: number;
  nextAttemptAt: string;
  lastError?: string;
  createdAt: string;
}

export interface Photo {
  id: string;
  checkItemId: string;
  inspectionId: string;
  itemRef: string;
  blob: Blob;
  thumbnailBlob: Blob;
  storagePath: string;
  timestamp: string;
  synced: boolean;
}

export interface SyncQueueItem {
  id?: number;
  table: string;
  recordId: string;
  action: 'upsert' | 'delete';
  data: Record<string, unknown>;
  createdAt: string;
}

export type FilterMode = 'all' | 'outstanding' | 'non-compliant' | 'has-photos' | 'flagged';
