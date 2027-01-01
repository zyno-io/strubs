import { createLogger } from '../log';
import { database, type FaultDocument, type FaultUpsert } from '../database';
import type { Severity } from '../notify/notifier';
import { notificationService, NotificationService } from '../notify/service';
import {
    faultKey,
    type RepairBlockedReason,
    type RepairBlockDetails,
    type SliceFault,
    type SliceFaultInput
} from './fault';

// Minimal durable store contract; the database singleton satisfies it.
export interface FaultStore {
    upsertFault(fault: FaultUpsert): Promise<void>;
    listFaults(): Promise<FaultDocument[]>;
    deleteFault(key: string): Promise<void>;
}

type RemediationServiceDeps = {
    notificationService: NotificationService;
    faultStore: FaultStore;
    createLogger: typeof createLogger;
    now: () => number;
};

export type SliceFaultListener = (fault: SliceFault) => void;

const defaultDeps: RemediationServiceDeps = {
    notificationService,
    faultStore: database,
    createLogger,
    now: () => Date.now()
};

// Ingest slice faults from any detector, coalesce repeats, persist them,
// notify operators, and wake any remediation subscribers. The ingest surface
// (reportSliceFault) is intentionally fire-and-forget so detectors on the hot
// read path never block or throw.
export class RemediationService {
    private readonly deps: RemediationServiceDeps;
    private readonly log: ReturnType<typeof createLogger>;
    private readonly faults = new Map<string, SliceFault>();
    private readonly faultListeners = new Set<SliceFaultListener>();
    // Per-key promise chain so persistence writes for a given fault are ordered
    // (an out-of-order upsert can't overwrite a newer count, and a clear can't
    // be overtaken by a still-pending upsert that resurrects the row).
    private readonly persistChains = new Map<string, Promise<void>>();

    constructor(deps?: Partial<RemediationServiceDeps>) {
        this.deps = { ...defaultDeps, ...deps };
        this.log = this.deps.createLogger('remediation');
    }

    reportSliceFault(input: SliceFaultInput): void {
        try {
            const fault = this.record(input);
            this.persist(fault);
            this.emitFault(fault);
            void this.announce(fault).catch(err => {
                this.log.error('failed to announce fault %s: %s', fault.key, err instanceof Error ? err.message : String(err));
            });
        }
        catch (err) {
            // Never let fault reporting break the caller (read path / verify job).
            this.log.error('failed to record slice fault: %s', err instanceof Error ? err.message : String(err));
        }
    }

    onSliceFault(listener: SliceFaultListener): () => void {
        this.faultListeners.add(listener);
        return () => {
            this.faultListeners.delete(listener);
        };
    }

    // Load previously-persisted faults into memory at startup so counts and
    // dedupe state survive a restart. The store is read before the in-memory map
    // is replaced, so a read failure leaves the existing map intact.
    async hydrate(): Promise<void> {
        try {
            const stored = await this.deps.faultStore.listFaults();
            this.faults.clear();
            for (const doc of stored) {
                const fault: SliceFault = {
                    key: doc._id,
                    objectId: doc.objectId,
                    sliceIndex: doc.sliceIndex,
                    volumeId: doc.volumeId,
                    source: doc.source as SliceFault['source'],
                    code: doc.code,
                    message: doc.message,
                    isChecksum: doc.isChecksum,
                    firstSeen: doc.firstSeen.getTime(),
                    lastSeen: doc.lastSeen.getTime(),
                    count: doc.count,
                    repairStatus: doc.repairStatus ?? 'pending',
                    repairBlockedReason: doc.repairBlockedReason,
                    repairBlockedAt: doc.repairBlockedAt?.getTime(),
                    lastRepairAttemptAt: doc.lastRepairAttemptAt?.getTime(),
                    lastRepairError: doc.lastRepairError,
                    repairDetails: doc.repairDetails
                };
                this.faults.set(fault.key, fault);
            }
            this.log('hydrated %d persisted fault(s)', this.faults.size);
        }
        catch (err) {
            this.log.error('failed to hydrate faults: %s', err instanceof Error ? err.message : String(err));
        }
    }

    listFaults(): SliceFault[] {
        return Array.from(this.faults.values());
    }

    async markRepairAttempted(key: string): Promise<boolean> {
        const fault = this.faults.get(key);
        if (!fault)
            return false;

        fault.repairStatus = 'pending';
        fault.lastRepairAttemptAt = this.deps.now();
        delete fault.repairBlockedReason;
        delete fault.repairBlockedAt;
        delete fault.lastRepairError;
        delete fault.repairDetails;

        await this.persist(fault);
        return true;
    }

    async markRepairFailed(key: string, message: string): Promise<boolean> {
        const fault = this.faults.get(key);
        if (!fault)
            return false;

        fault.repairStatus = 'pending';
        fault.lastRepairAttemptAt = this.deps.now();
        fault.lastRepairError = message;
        delete fault.repairBlockedReason;
        delete fault.repairBlockedAt;
        delete fault.repairDetails;

        await this.persist(fault);
        return true;
    }

    async markRepairBlocked(key: string, reason: RepairBlockedReason, details?: RepairBlockDetails): Promise<boolean> {
        const fault = this.faults.get(key);
        if (!fault)
            return false;

        const now = this.deps.now();
        fault.repairStatus = 'blocked';
        fault.repairBlockedReason = reason;
        fault.repairBlockedAt = now;
        fault.lastRepairAttemptAt = now;
        fault.lastRepairError = details?.message;
        fault.repairDetails = details;

        await this.persist(fault);
        return true;
    }

    async clearFault(key: string): Promise<boolean> {
        const removed = this.faults.delete(key);
        // Chain the delete after any pending upserts for this key so it can't be
        // resurrected by an in-flight write.
        await this.enqueuePersist(key, async () => {
            try {
                await this.deps.faultStore.deleteFault(key);
            }
            catch (err) {
                this.log.error('failed to delete persisted fault %s: %s', key, err instanceof Error ? err.message : String(err));
            }
        });
        return removed;
    }

    // Every chunk of this slice was just read and checksummed without error, so an old fault on it is stale.
    // Without this, a drive that verified clean kept its fault count, and the health monitor degraded it again.
    // Left alone: what a slice read cannot judge (wrong parity, a rebuild that did not match the object),
    // anything reported after the read began, and a repair in progress, which still has a result to record.
    async clearVerifiedFault(slice: Pick<SliceFaultInput, 'objectId' | 'sliceIndex' | 'volumeId'>, readStartedAt: number): Promise<boolean> {
        const key = faultKey(slice);
        const fault = this.faults.get(key);
        if (!fault || fault.code === 'EPARITY' || fault.lastSeen >= readStartedAt)
            return false;
        if (fault.repairBlockedReason === 'reconstruction-mismatch' || fault.repairBlockedReason === 'unrecoverable')
            return false;
        if (fault.repairStatus === 'pending' && fault.lastRepairAttemptAt !== undefined && fault.lastRepairError === undefined)
            return false;
        this.log('clearing slice fault %s: the slice verified clean', key);
        return this.clearFault(key);
    }

    private persist(fault: SliceFault): Promise<void> {
        // Snapshot the mutable in-memory fault so the queued write reflects the
        // values at this occurrence, not whatever they become later.
        const payload: FaultUpsert = {
            key: fault.key,
            objectId: fault.objectId,
            sliceIndex: fault.sliceIndex,
            volumeId: fault.volumeId,
            source: fault.source,
            code: fault.code,
            message: fault.message,
            isChecksum: fault.isChecksum,
            firstSeen: new Date(fault.firstSeen),
            lastSeen: new Date(fault.lastSeen),
            count: fault.count,
            repairStatus: fault.repairStatus,
            repairBlockedReason: fault.repairBlockedReason,
            repairBlockedAt: fault.repairBlockedAt !== undefined ? new Date(fault.repairBlockedAt) : undefined,
            lastRepairAttemptAt: fault.lastRepairAttemptAt !== undefined ? new Date(fault.lastRepairAttemptAt) : undefined,
            lastRepairError: fault.lastRepairError,
            repairDetails: fault.repairDetails
        };
        return this.enqueuePersist(fault.key, async () => {
            try {
                await this.deps.faultStore.upsertFault(payload);
            }
            catch (err) {
                this.log.error('failed to persist fault %s: %s', payload.key, err instanceof Error ? err.message : String(err));
            }
        });
    }

    // Serialize persistence operations per fault key.
    private enqueuePersist(key: string, op: () => Promise<void>): Promise<void> {
        const prev = this.persistChains.get(key) ?? Promise.resolve();
        const next = prev.then(op, op);
        this.persistChains.set(key, next);
        void next.finally(() => {
            if (this.persistChains.get(key) === next)
                this.persistChains.delete(key);
        });
        return next;
    }

    private record(input: SliceFaultInput): SliceFault {
        const key = faultKey(input);
        const now = this.deps.now();
        const existing = this.faults.get(key);
        if (existing) {
            existing.lastSeen = now;
            existing.count += 1;
            // Wrong parity reads back clean, so a later read error must not relabel it: a clean read would then
            // clear the only record of it. The repair worker clears it, because its check includes parity.
            if (existing.code !== 'EPARITY') {
                existing.code = input.code ?? existing.code;
                existing.message = input.message ?? existing.message;
            }
            existing.repairStatus ??= 'pending';
            return existing;
        }
        const fault: SliceFault = { ...input, key, firstSeen: now, lastSeen: now, count: 1, repairStatus: 'pending' };
        this.faults.set(key, fault);
        this.log('new slice fault %s source=%s code=%s', key, fault.source, fault.code ?? 'n/a');
        return fault;
    }

    private emitFault(fault: SliceFault): void {
        const snapshot = { ...fault };
        for (const listener of this.faultListeners) {
            try {
                listener(snapshot);
            }
            catch (err) {
                this.log.error('fault listener failed for %s: %s', fault.key, err instanceof Error ? err.message : String(err));
            }
        }
    }

    private async announce(fault: SliceFault): Promise<void> {
        const severity = this.classify(fault);
        const detail = fault.code ?? (fault.isChecksum ? 'ECHECKSUM' : 'error');
        const suffix = fault.message ? ` — ${fault.message}` : '';
        await this.deps.notificationService.notify({
            severity,
            title: `Slice fault on volume ${fault.volumeId ?? 'unknown'}`,
            body: `object ${fault.objectId} slice ${fault.sliceIndex} (${fault.source}) failed: ${detail}${suffix}`,
            dedupeKey: `fault:${fault.key}`,
            context: {
                volumeId: fault.volumeId,
                objectId: fault.objectId,
                sliceIndex: fault.sliceIndex,
                source: fault.source,
                code: fault.code,
                occurrences: fault.count
            }
        });
    }

    private classify(_fault: SliceFault): Severity {
        // Phase 1: a single slice fault is recoverable from parity, so it is a
        // warning, not critical. Volume-level escalation (many faults on one
        // device, SMART pre-fail) arrives with the Tier 2 work.
        return 'warning';
    }
}

export const remediationService = new RemediationService();
