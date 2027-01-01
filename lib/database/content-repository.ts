import { Collection, ObjectId, type AnyBulkWriteOperation, type Filter } from 'mongodb';

import { config } from '../config';
import { constants } from '../constants';
import { createError } from '../helpers';
import { createLogger } from '../log';
import { notificationService } from '../notify/service';
import {
    createEmptyStorageCounters,
    createEmptyStorageStatsSnapshot,
    type StorageSystemStats,
    type StorageStatsSnapshot
} from '../storage/stats';
import { ContainerCache } from './container-cache';
import type { ContentDocument, ContainerPath, ObjectIdentifier, ObjectVerificationStateUpdate } from './types';

const log = createLogger('content-repository');

// Mongo hands md5 back as a Binary (or, depending on the driver path, a Buffer). Either way it is BYTES,
// and the only safe way to put bytes in a text record is to encode them.
const toHex = (value: unknown): string | null => {
    if (!value) return null;

    // BUFFER FIRST, and the order matters more than it looks. A Node Buffer HAS a `.buffer` property -- the
    // ArrayBuffer underneath it -- so reaching for `.buffer` before asking whether this IS a Buffer hands you
    // an ArrayBuffer, fails the isBuffer check on that, and falls through to String(). Which decodes the
    // bytes as text, which is the exact bug that split an md5 across two lines in the first place.
    if (Buffer.isBuffer(value)) return value.toString('hex');

    // Mongo's Binary wrapper, whose `.buffer` genuinely is a Buffer.
    const inner = (value as { buffer?: unknown }).buffer;
    if (Buffer.isBuffer(inner)) return inner.toString('hex');

    // Anything else: only a plain string is acceptable. Never String()-coerce an unknown -- that is how
    // bytes get in.
    if (typeof value === 'string') return value;
    throw new Error(`md5 is neither a Buffer, a Mongo Binary, nor a string (got ${typeof value}): refusing to `
        + `guess at how to encode it into a snapshot`);
};

type NormalizeFn = <T extends ContentDocument>(object: T) => T & { id: string; containerId?: string | null };
type MongoIdFn = (id: ObjectIdentifier) => ObjectId | null;

// Journal a newly-created container BEFORE its Mongo insert. Injected rather than imported so the
// database layer doesn't reach into the io layer (and so tests can observe the ordering).
export type JournalContainerFn = (record: { id: string; cid: string | null; name: string }) => Promise<void>;
// Compensating record for a container whose journal entry is durable but whose Mongo insert then failed.
export type JournalRemoveFn = (id: string) => Promise<void>;

export class ContentRepository {
    constructor(
        private readonly collection: Collection<ContentDocument>,
        private readonly cache: ContainerCache,
        private readonly normalize: NormalizeFn,
        private readonly toMongoId: MongoIdFn,
        private readonly journalContainer: JournalContainerFn = async () => undefined,
        private readonly journalRemove: JournalRemoveFn = async () => undefined
    ) {}

    async createObjectRecord(object: ContentDocument & { id: string; containerId?: ObjectIdentifier }): Promise<void> {
        const { id, ...rest } = object;
        const containerMongoId = this.toMongoId(object.containerId);
        const bucketMongoId = object.bucketId ? this.toMongoId(object.bucketId) : null;
        // An object inside a container MUST carry its bucket. If it didn't, we'd write bucketId:null and
        // the additive backfill ({ bucketId: { $exists: false } }) would then skip it forever, silently
        // excluding it from stats and authorisation. Fail loudly instead. bucketId:null is valid ONLY for
        // a genuine root object (containerId null) -- production has none, and Phase 3 rejects them.
        if (containerMongoId && !bucketMongoId)
            throw createError('EINVAL', 'object in a container must have a bucketId');
        const insertDoc: ContentDocument = {
            ...rest,
            _id: new ObjectId(id),
            containerId: containerMongoId,
            bucketId: bucketMongoId
        };
        await this.collection.insertOne(insertDoc);
    }

    async getObjectById(id: ObjectIdentifier): Promise<ContentDocument> {
        const object = await this.collection.findOne<ContentDocument>({
            _id: this.toMongoId(id) as ObjectId
        });
        if (!object)
            throw createError('ENOENT', 'object not found');
        return this.normalize(object);
    }

    async getObjectByPath(path: string): Promise<ContentDocument> {
        const components = path.split('/');
        const objectName = components.pop();

        if (!objectName)
            throw createError('ENOENT', 'object not found');

        const containerId = components.length
            ? await this.resolveContainer(components)
            : null;

        const object = await this.collection.findOne<ContentDocument>({
            containerId: this.toMongoId(containerId),
            name: objectName
        });

        if (!object)
            throw createError('ENOENT', 'object not found');

        const normalized = this.normalize(object);
        if (normalized.isContainer)
            this.cache.remember(normalized.id, normalized.name, normalized.containerId ?? null);

        return normalized;
    }

    async getObjectsInContainerPath(path: string): Promise<ContentDocument[]> {
        const containerId = path.length ? await this.resolveContainer(path) : null;
        return this.getObjectsInContainer(containerId);
    }

    async getObjectsInContainer(containerId: ObjectIdentifier): Promise<ContentDocument[]> {
        const cursor = this.collection.find<ContentDocument>({
            containerId: this.toMongoId(containerId)
        }, {
            projection: { _id: 1, name: 1, isFile: 1, isContainer: 1, size: 1 }
        });
        const objects = await cursor.toArray();
        return objects.map(object => this.normalize(object));
    }

    async deleteObjectById(id: ObjectIdentifier): Promise<void> {
        await this.collection.deleteOne({
            _id: this.toMongoId(id) as ObjectId
        });
    }

    async backfillSliceSizes(): Promise<number> {
        const result = await this.collection.updateMany(
            {
                isFile: true,
                $or: [
                    { sliceSize: { $exists: false } },
                    { sliceSize: null }
                ]
            },
            [
                {
                    $set: {
                        sliceSize: this.sliceSizeExpression()
                    }
                }
            ]
        );
        return result.modifiedCount ?? 0;
    }

    async computeStorageStats(availableVolumeIds: number[], updatedAt = new Date()): Promise<StorageStatsSnapshot> {
        const snapshot = createEmptyStorageStatsSnapshot(updatedAt);
        const [system] = await this.collection.aggregate<{
            objectCount: number;
            logicalBytes: number;
            dataSliceCount: number;
            paritySliceCount: number;
            dataBytes: number;
            parityBytes: number;
        }>([
            { $match: { isFile: true } },
            {
                $project: {
                    size: { $ifNull: ['$size', 0] },
                    sliceSize: this.sliceSizeExpression(),
                    dataSliceCount: { $size: { $ifNull: ['$dataVolumes', []] } },
                    paritySliceCount: { $size: { $ifNull: ['$parityVolumes', []] } }
                }
            },
            {
                $group: {
                    _id: null,
                    objectCount: { $sum: 1 },
                    logicalBytes: { $sum: '$size' },
                    dataSliceCount: { $sum: '$dataSliceCount' },
                    paritySliceCount: { $sum: '$paritySliceCount' },
                    dataBytes: { $sum: { $multiply: ['$sliceSize', '$dataSliceCount'] } },
                    parityBytes: { $sum: { $multiply: ['$sliceSize', '$paritySliceCount'] } }
                }
            },
            { $project: { _id: 0 } }
        ]).toArray();

        if (system) {
            snapshot.system.objectCount = system.objectCount ?? 0;
            snapshot.system.logicalBytes = system.logicalBytes ?? 0;
            snapshot.system.dataSliceCount = system.dataSliceCount ?? 0;
            snapshot.system.paritySliceCount = system.paritySliceCount ?? 0;
            snapshot.system.dataBytes = system.dataBytes ?? 0;
            snapshot.system.parityBytes = system.parityBytes ?? 0;
            snapshot.system.physicalBytes = snapshot.system.dataBytes + snapshot.system.parityBytes;
        }

        await this.populateVolumeStorageStats(snapshot, 'dataVolumes', 'data');
        await this.populateVolumeStorageStats(snapshot, 'parityVolumes', 'parity');
        await this.populateVolumeObjectStats(snapshot);
        const unavailable = await this.computeUnavailableStorageStats(
            Object.keys(snapshot.volumes).map(Number),
            availableVolumeIds
        );
        snapshot.system.unavailableObjectCount = unavailable.unavailableObjectCount;
        snapshot.system.unavailableLogicalBytes = unavailable.unavailableLogicalBytes;
        snapshot.readableVolumeIds = this.normalizeVolumeIds(availableVolumeIds);
        snapshot.unavailableUpdatedAt = updatedAt;
        return snapshot;
    }

    async computeUnavailableStorageStats(knownVolumeIds: number[], readableVolumeIds: number[]): Promise<Pick<StorageSystemStats, 'unavailableObjectCount' | 'unavailableLogicalBytes'>> {
        const readable = new Set(this.normalizeVolumeIds(readableVolumeIds));
        const unreadable = this.normalizeVolumeIds(knownVolumeIds).filter(volumeId => !readable.has(volumeId));
        if (!unreadable.length) {
            return {
                unavailableObjectCount: 0,
                unavailableLogicalBytes: 0
            };
        }

        const [unavailable] = await this.collection.aggregate<{
            objectCount: number;
            logicalBytes: number;
        }>([
            {
                $match: {
                    isFile: true,
                    $or: [
                        { dataVolumes: { $in: unreadable } },
                        { parityVolumes: { $in: unreadable } }
                    ]
                }
            },
            {
                $project: {
                    size: { $ifNull: ['$size', 0] },
                    paritySliceCount: { $size: { $ifNull: ['$parityVolumes', []] } },
                    unavailableSlices: {
                        $add: [
                            { $size: { $setIntersection: [{ $ifNull: ['$dataVolumes', []] }, unreadable] } },
                            { $size: { $setIntersection: [{ $ifNull: ['$parityVolumes', []] }, unreadable] } }
                        ]
                    }
                }
            },
            { $match: { $expr: { $gt: ['$unavailableSlices', '$paritySliceCount'] } } },
            {
                $group: {
                    _id: null,
                    objectCount: { $sum: 1 },
                    logicalBytes: { $sum: '$size' }
                }
            },
            { $project: { _id: 0 } }
        ]).toArray();

        return {
            unavailableObjectCount: unavailable?.objectCount ?? 0,
            unavailableLogicalBytes: unavailable?.logicalBytes ?? 0
        };
    }

    async findObjectsNeedingVerification(startedAt: Date, limit: number, volumeIds?: number[], afterId?: ObjectIdentifier): Promise<ContentDocument[]> {
        const staleSliceConditions = Array.isArray(volumeIds) && volumeIds.length
            ? this.buildStaleSliceConditions(startedAt, volumeIds)
            : [];
        const conditions: Filter<ContentDocument>[] = staleSliceConditions.length
            ? [{ $or: staleSliceConditions }]
            : [this.timestampIsStale('lastVerifiedAt', startedAt)];
        const afterFilter = this.idAfterFilter(afterId);
        const query: Filter<ContentDocument> = {
            isFile: true,
            ...(afterFilter ?? {}),
            $and: conditions
        };
        const cursor = this.collection.find<ContentDocument>(query, {
            sort: { _id: 1 },
            limit
        });
        const objects = await cursor.toArray();
        return objects.map(object => this.normalize(object));
    }

    // Targeted verification uses per-slice timestamps for correctness and an
    // optional _id cursor to avoid rescanning already passed objects during a run.
    async findObjectsOnVolumesNeedingVerification(startedAt: Date, limit: number, volumeIds: number[], afterId?: ObjectIdentifier): Promise<ContentDocument[]> {
        const staleSliceConditions = this.buildStaleSliceConditions(startedAt, volumeIds);
        if (!staleSliceConditions.length)
            return [];
        const afterFilter = this.idAfterFilter(afterId);
        const query: Filter<ContentDocument> = {
            isFile: true,
            ...(afterFilter ?? {}),
            $or: staleSliceConditions
        };
        const cursor = this.collection.find<ContentDocument>(query, {
            sort: { _id: 1 },
            limit
        });
        const objects = await cursor.toArray();
        return objects.map(object => this.normalize(object));
    }

    async countObjectsVerifiedSince(startedAt: Date, volumeIds?: number[]): Promise<number> {
        if (Array.isArray(volumeIds) && volumeIds.length) {
            const staleSliceConditions = this.buildStaleSliceConditions(startedAt, volumeIds);
            const conditions: Filter<ContentDocument>[] = [{
                $or: [
                    { dataVolumes: { $in: volumeIds } },
                    { parityVolumes: { $in: volumeIds } }
                ]
            }];
            if (staleSliceConditions.length)
                conditions.push({ $nor: staleSliceConditions });
            return this.collection.countDocuments({
                isFile: true,
                $and: conditions
            });
        }
        const query: Filter<ContentDocument> = {
            isFile: true,
            lastVerifiedAt: { $gte: startedAt }
        };
        return this.collection.countDocuments(query);
    }

    // How many files a verify of these volumes covers, or of the whole fleet when none are given.
    async countObjectsToVerify(volumeIds?: number[]): Promise<number> {
        if (!volumeIds)
            return this.collection.countDocuments({ isFile: true });
        return this.collection.countDocuments({
            isFile: true,
            $or: [{ dataVolumes: { $in: volumeIds } }, { parityVolumes: { $in: volumeIds } }]
        });
    }

    async updateObjectVerificationState(
        id: ObjectIdentifier,
        updates: ObjectVerificationStateUpdate
    ): Promise<void> {
        const set: Record<string, unknown> = {};
        const unset: Record<string, unknown> = {};

        if (updates.lastVerifiedAt !== undefined)
            set.lastVerifiedAt = updates.lastVerifiedAt;
        if (updates.sliceErrors !== undefined) {
            if (updates.sliceErrors === null)
                unset.sliceErrors = '';
            else
                set.sliceErrors = updates.sliceErrors;
        }
        if (updates.sliceVerificationTimes !== undefined) {
            if (updates.sliceVerificationTimes === null)
                unset.sliceVerificationTimes = '';
            else
                set.sliceVerificationTimes = updates.sliceVerificationTimes;
        }

        const updateDoc: Record<string, Record<string, unknown>> = {};
        if (Object.keys(set).length)
            updateDoc.$set = set;
        if (Object.keys(unset).length)
            updateDoc.$unset = unset;

        if (!Object.keys(updateDoc).length)
            return;

        await this.collection.updateOne(
            { _id: this.toMongoId(id) as ObjectId },
            updateDoc
        );
    }

    // --- drain/drain support ---

    // Objects with a slice on any of the given volumes, _id-ordered for cursor resume.
    // minSize restricts the scan to objects at or above a size (bytes). The rebalance uses it to shed
    // the big objects first; it's a plain filter on top of the existing _id-ordered scan, so there is
    // no blocking sort to fall over on a multi-million-document volume.
    async findObjectsOnVolume(
        volumeIds: number[],
        limit: number,
        afterId?: ObjectIdentifier,
        opts?: { minSize?: number }
    ): Promise<ContentDocument[]> {
        if (!volumeIds.length)
            return [];
        const afterFilter = this.idAfterFilter(afterId);
        const query: Filter<ContentDocument> = {
            isFile: true,
            ...(afterFilter ?? {}),
            $or: [{ dataVolumes: { $in: volumeIds } }, { parityVolumes: { $in: volumeIds } }]
        };
        if (opts?.minSize)
            (query as Record<string, unknown>).size = { $gte: opts.minSize };
        const objects = await this.collection.find<ContentDocument>(query, { sort: { _id: 1 }, limit }).toArray();
        return objects.map(object => this.normalize(object));
    }

    // Count objects with a slice on the volume. excludeDead omits recoveryComment'd objects
    // (documented-unrecoverable / accepted-loss), so a fully-drained volume whose only remaining
    // refs are dead objects reports 0 -> removable.
    // See database.classifySlicesOnVolume() for why counting slice files on a drained platter is not enough.
    async classifySlicesOnVolume(volumeId: number, objectIds: string[]): Promise<{
        stale: number;
        stillReferenced: string[];
        orphans: string[];
    }> {
        const stillReferenced: string[] = [];
        const seen = new Set<string>();

        // Batched: a drained 4TB disk can hold tens of thousands of slice files, and $in has limits.
        const BATCH = 500;

        for (let i = 0; i < objectIds.length; i += BATCH) {
            const batch = objectIds.slice(i, i + BATCH);
            const oids = batch.map(id => new ObjectId(id));

            const docs = await this.collection.find(
                { _id: { $in: oids } },
                { projection: { dataVolumes: 1, parityVolumes: 1 } }
            ).toArray();

            for (const doc of docs) {
                const id = doc._id.toHexString();
                seen.add(id);

                const volumes = [...(doc.dataVolumes ?? []), ...(doc.parityVolumes ?? [])];
                if (volumes.includes(volumeId))
                    stillReferenced.push(id);
            }
        }

        // An id with no record ANYWHERE is an orphan: a slice with no name. Orphans are RECOVERABLE (DR-E
        // rebuilds records from them), so they are data, and destroying them is data loss.
        const orphans = objectIds.filter(id => !seen.has(id));

        return {
            stale: objectIds.length - stillReferenced.length - orphans.length,
            stillReferenced,
            orphans
        };
    }

    async countObjectsOnVolume(volumeId: number, opts?: { excludeDead?: boolean }): Promise<number> {
        const query: Filter<ContentDocument> = {
            isFile: true,
            $or: [{ dataVolumes: volumeId }, { parityVolumes: volumeId }]
        };
        // This predicate MUST mean exactly what isDocumentedDead() means, or a volume can be reported
        // fully drained while it still holds a live slice -- and then removed. Dead == recoveryComment
        // is a NON-EMPTY STRING; everything else (missing, null, empty, or any non-string) is live.
        //
        // It has to be $expr. Ordinary field queries apply ARRAY-ELEMENT semantics -- `{$gt: ''}` matches
        // a document whose recoveryComment is `['x']`, because an *element* is > '' -- so it would call
        // that dead while isDocumentedDead() (a plain `typeof`) calls it live. Aggregation `$type` has no
        // such semantics: it reports the type of the whole value ('array'), mirroring `typeof` exactly.
        // ($exists:false would call an empty comment dead; $in:[null,''] would call a non-string one
        // dead. Every one of these is the same data-loss shape, approached from a different direction.)
        if (opts?.excludeDead) {
            (query as Record<string, unknown>).$expr = {
                $not: [{
                    $and: [
                        { $eq: [{ $type: '$recoveryComment' }, 'string'] },
                        { $ne: ['$recoveryComment', ''] }
                    ]
                }]
            };
        }
        return this.collection.countDocuments(query);
    }

    // Atomic ref-flip after a slice is relocated + verified. POSITIONAL update (arrayFilters): rewrites
    // only the array element(s) equal to fromVolumeId -> toVolumeId, leaving every OTHER slice position
    // untouched, so a concurrent relocation of a DIFFERENT slice of the same object can't be clobbered
    // by a stale whole-array write. Conditional: applies only if the object still references the source
    // AND does not already reference the target (distinct-volume at commit). move-then-flip.
    async replaceObjectVolumeRef(id: ObjectIdentifier, fromVolumeId: number, toVolumeId: number): Promise<boolean> {
        const result = await this.collection.updateOne(
            {
                _id: this.toMongoId(id) as ObjectId,
                dataVolumes: { $ne: toVolumeId },
                parityVolumes: { $ne: toVolumeId },
                $or: [{ dataVolumes: fromVolumeId }, { parityVolumes: fromVolumeId }]
            },
            { $set: { 'dataVolumes.$[e]': toVolumeId, 'parityVolumes.$[e]': toVolumeId } },
            { arrayFilters: [{ e: fromVolumeId }] }
        );
        return result.modifiedCount === 1;
    }

    private async populateVolumeStorageStats(snapshot: StorageStatsSnapshot, field: 'dataVolumes' | 'parityVolumes', type: 'data' | 'parity'): Promise<void> {
        const rows = await this.collection.aggregate<{
            volumeId: number;
            sliceCount: number;
            bytes: number;
        }>([
            { $match: { isFile: true } },
            {
                $project: {
                    volumeId: `$${field}`,
                    sliceSize: this.sliceSizeExpression()
                }
            },
            { $unwind: '$volumeId' },
            {
                $group: {
                    _id: '$volumeId',
                    sliceCount: { $sum: 1 },
                    bytes: { $sum: '$sliceSize' }
                }
            },
            {
                $project: {
                    _id: 0,
                    volumeId: '$_id',
                    sliceCount: 1,
                    bytes: 1
                }
            }
        ]).toArray();

        for (const row of rows) {
            const stats = this.getOrCreateVolumeStats(snapshot, row.volumeId);
            if (type === 'data') {
                stats.dataSliceCount += row.sliceCount ?? 0;
                stats.dataBytes += row.bytes ?? 0;
            }
            else {
                stats.paritySliceCount += row.sliceCount ?? 0;
                stats.parityBytes += row.bytes ?? 0;
            }
            stats.physicalBytes = stats.dataBytes + stats.parityBytes;
        }
    }

    private async populateVolumeObjectStats(snapshot: StorageStatsSnapshot): Promise<void> {
        const rows = await this.collection.aggregate<{
            volumeId: number;
            objectCount: number;
            logicalBytes: number;
        }>([
            { $match: { isFile: true } },
            {
                $project: {
                    size: { $ifNull: ['$size', 0] },
                    volumeId: {
                        $setUnion: [
                            { $ifNull: ['$dataVolumes', []] },
                            { $ifNull: ['$parityVolumes', []] }
                        ]
                    }
                }
            },
            { $unwind: '$volumeId' },
            {
                $group: {
                    _id: '$volumeId',
                    objectCount: { $sum: 1 },
                    logicalBytes: { $sum: '$size' }
                }
            },
            {
                $project: {
                    _id: 0,
                    volumeId: '$_id',
                    objectCount: 1,
                    logicalBytes: 1
                }
            }
        ]).toArray();

        for (const row of rows) {
            const stats = this.getOrCreateVolumeStats(snapshot, row.volumeId);
            stats.objectCount += row.objectCount ?? 0;
            stats.logicalBytes += row.logicalBytes ?? 0;
        }
    }

    private getOrCreateVolumeStats(snapshot: StorageStatsSnapshot, volumeId: number) {
        const key = String(volumeId);
        snapshot.volumes[key] ??= createEmptyStorageCounters();
        return snapshot.volumes[key];
    }

    private normalizeVolumeIds(volumeIds: number[]): number[] {
        return Array.from(new Set(volumeIds.filter(id => Number.isFinite(id)))).sort((a, b) => a - b);
    }

    private sliceSizeExpression(): Record<string, unknown> {
        return {
            $ifNull: [
                '$sliceSize',
                {
                    $let: {
                        vars: {
                            chunkSize: { $ifNull: ['$chunkSize', config.chunkSize] },
                            size: { $ifNull: ['$size', 0] },
                            dataSliceCount: {
                                $max: [
                                    { $size: { $ifNull: ['$dataVolumes', []] } },
                                    1
                                ]
                            }
                        },
                        in: {
                            $let: {
                                vars: {
                                    sliceDataSize: { $ceil: { $divide: ['$$size', '$$dataSliceCount'] } },
                                    startChunkSize: { $subtract: ['$$chunkSize', constants.FILE_HEADER_SIZE] },
                                    chunkDataSize: { $subtract: ['$$chunkSize', constants.CHUNK_HEADER_SIZE] }
                                },
                                in: {
                                    $add: [
                                        constants.FILE_HEADER_SIZE,
                                        '$$sliceDataSize',
                                        {
                                            $multiply: [
                                                constants.CHUNK_HEADER_SIZE,
                                                {
                                                    $max: [
                                                        1,
                                                        {
                                                            $ceil: {
                                                                $add: [
                                                                    1,
                                                                    {
                                                                        $divide: [
                                                                            {
                                                                                $add: [
                                                                                    { $subtract: ['$$sliceDataSize', '$$startChunkSize'] },
                                                                                    constants.CHUNK_HEADER_SIZE
                                                                                ]
                                                                            },
                                                                            '$$chunkDataSize'
                                                                        ]
                                                                    }
                                                                ]
                                                            }
                                                        }
                                                    ]
                                                }
                                            ]
                                        }
                                    ]
                                }
                            }
                        }
                    }
                }
            ]
        };
    }

    private buildStaleSliceConditions(startedAt: Date, volumeIds: number[]): Filter<ContentDocument>[] {
        const uniqueVolumeIds = Array.from(new Set(volumeIds.filter(id => Number.isFinite(id))));
        if (!uniqueVolumeIds.length)
            return [];

        const conditions: Filter<ContentDocument>[] = [];
        for (let index = 0; index < config.dataSliceCount; index++) {
            conditions.push({
                [`dataVolumes.${index}`]: { $in: uniqueVolumeIds },
                $and: [
                    this.timestampIsStale(`sliceVerificationTimes.data.${index}`, startedAt),
                    this.timestampIsStale('lastVerifiedAt', startedAt)
                ]
            } as Filter<ContentDocument>);
        }
        for (let index = 0; index < config.paritySliceCount; index++) {
            conditions.push({
                [`parityVolumes.${index}`]: { $in: uniqueVolumeIds },
                $and: [
                    this.timestampIsStale(`sliceVerificationTimes.parity.${index}`, startedAt),
                    this.timestampIsStale('lastVerifiedAt', startedAt)
                ]
            } as Filter<ContentDocument>);
        }
        return conditions;
    }

    private timestampIsStale(path: string, startedAt: Date): Filter<ContentDocument> {
        return {
            $or: [
                { [path]: { $lt: startedAt } },
                { [path]: { $exists: false } },
                { [path]: null }
            ]
        } as Filter<ContentDocument>;
    }

    private idAfterFilter(afterId?: ObjectIdentifier): Filter<ContentDocument> | null {
        if (!afterId)
            return null;
        try {
            const mongoId = this.toMongoId(afterId);
            if (!mongoId)
                return null;
            return { _id: { $gt: mongoId } } as Filter<ContentDocument>;
        }
        catch {
            return null;
        }
    }

    async getOrCreateContainer(path: ContainerPath): Promise<string | null> {
        return this.resolveContainer(path, true);
    }

    async resolveContainer(path: ContainerPath, shouldCreateIfNotExists = false): Promise<string | null> {
        return (await this.resolveContainerWithBucket(path, shouldCreateIfNotExists)).containerId;
    }

    // Resolve a container path, returning BOTH the leaf container id and the bucket (top-level) id. The
    // bucket is simply the id of the first path component's container, captured on the first iteration.
    // Any container created along the way is stamped with its bucketId at insert time, so new writes are
    // covered without a backfill; existing containers get their bucketId from backfillBucketIds().
    async resolveContainerWithBucket(
        path: ContainerPath,
        shouldCreateIfNotExists = false
    ): Promise<{ containerId: string | null; bucketId: string | null }> {
        const components = typeof path === 'string'
            ? path.split('/').filter(component => component.length > 0)
            : [ ...path ];

        let containerId: string | null = null;
        let bucketId: string | null = null;
        let shouldSkipLookup = false;

        while (components.length) {
            const name = components.shift();
            if (!name) continue;

            const cachedId = this.cache.get(name, containerId);
            if (cachedId) {
                containerId = cachedId;
                bucketId ??= containerId;
                continue;
            }

            let object: ContentDocument | null = null;

            if (!shouldSkipLookup) {
                object = await this.collection.findOne({
                    containerId: this.toMongoId(containerId),
                    name
                });
            }

            if (!object) {
                if (!shouldCreateIfNotExists)
                    throw createError('ENOENT', 'object not found');

                shouldSkipLookup = true;

                // Preallocate the _id so the bucketId can be stamped in the SAME insert -- atomic, with
                // no window where a crash could leave a new top-level container unstamped. A nested
                // container inherits the already-known bucket; a brand-new top-level container IS its own
                // bucket, so it is stamped with its own preallocated id.
                const newId = new ObjectId();
                const bucketMongoId = bucketId ? this.toMongoId(bucketId) : newId;
                const insertDoc: ContentDocument = {
                    _id: newId,
                    containerId: this.toMongoId(containerId),
                    name,
                    isContainer: true,
                    bucketId: bucketMongoId
                };

                // Journal the container BEFORE its Mongo insert, exactly as for objects. A container's
                // name exists NOWHERE on disk -- the slice headers know nothing about it -- so an
                // unjournaled container turns every object beneath it into an orphan. One lost row can
                // cost a whole subtree of the namespace.
                //
                // Parent-first ordering is not an extra step: we are walking the path top-down, so a
                // child's journal record is only ever written after its parent's is already durable. That
                // is what stops a replay from finding an object whose `cid` names a container it has
                // never seen.
                await this.journalContainer({
                    id: newId.toHexString(),
                    cid: containerId,
                    name
                });

                try {
                    await this.collection.insertOne(insertDoc);
                }
                catch (err) {
                    // The container record is DURABLE in the journal but never reached Mongo. Left alone,
                    // a replay would faithfully restore a container that does not exist -- the same
                    // post-journal/pre-Mongo hole that a half-failed object PUT has. Compensate with a
                    // `del` for its id (the op is generic over ids, so it needs no new vocabulary), then
                    // let the original failure propagate.
                    try {
                        await this.journalRemove(newId.toHexString());
                    }
                    catch (compensationErr) {
                        // The compensation ITSELF failed, so the journal now carries a container that will
                        // never exist. A container is the one thing the disks CANNOT disprove: an object's
                        // `put` is checked against its slices at replay, and one with no slices is dropped --
                        // but a container has no slices, so nothing contradicts it. A replay will faithfully
                        // restore an empty folder that was never really there.
                        //
                        // The damage is bounded: an EMPTY folder, not lost data, and no object can hide
                        // behind it (the objects that would have lived there were never created either).
                        // That is why this is reported rather than made impossible -- two-phase commit
                        // between Mongo and a file, to prevent a stray directory, is not a trade worth
                        // making. But it does not get to pass in silence.
                        log.error(
                            'JOURNAL INCONSISTENT: container %s is journaled but its Mongo insert failed AND the '
                            + 'compensating delete could not be written (%s). A replay will restore an empty container '
                            + 'that never existed.',
                            newId.toHexString(),
                            compensationErr
                        );
                        void notificationService.notify({
                            severity: 'warning',
                            title: 'STRUBS namespace journal is inconsistent',
                            body: `Container ${newId.toHexString()} ("${name}") was written to the namespace journal, its `
                                + `Mongo insert then failed, and the compensating delete could not be written either. If the `
                                + `journal is ever replayed it will recreate this container as an empty folder that never `
                                + `really existed. No data is at risk; the folder can simply be deleted.`,
                            dedupeKey: `journal:container:inconsistent:${newId.toHexString()}`
                        }).catch(() => undefined);
                    }
                    throw err;
                }

                object = insertDoc;
                object.containerId = containerId;
            }
            else if (!object.isContainer) {
                throw createError('ENOTDIR', 'object is not a container');
            }
            else {
                object.containerId = containerId;
            }

            const ensuredObject = object as ContentDocument;
            const normalized = this.normalize(ensuredObject);
            this.cache.remember(normalized.id, normalized.name, normalized.containerId ?? null);

            containerId = normalized.id;
            bucketId ??= containerId;
        }

        return { containerId, bucketId };
    }

    // One-off backfill of bucketId onto every pre-existing document. Purely additive: it only ever
    // $sets bucketId on documents that lack it ({ bucketId: { $exists: false } }), so it never rewrites
    // an existing value and is safe to re-run and to run alongside live writes (which already carry it).
    //
    // Strategy: the container tree is small (~55k nodes), so load it into memory, resolve each node's
    // root ancestor once (memoised, cycle/orphan guarded), stamp the containers, then stamp their
    // children (files + any still-unstamped sub-containers) with a handful of grouped updateMany calls
    // -- one bounded batch per bucket -- rather than a per-object walk over millions of documents.
    async backfillBucketIds(
        opts: { apply?: boolean; batchSize?: number } = {}
    ): Promise<{ containersStamped: number; objectsStamped: number; skippedContainers: number }> {
        const apply = opts.apply !== false;
        const batchSize = opts.batchSize ?? 1000;

        const containers = await this.collection
            .find({ isContainer: true }, { projection: { _id: 1, containerId: 1, bucketId: 1 } })
            .toArray();

        const parentOf = new Map<string, string | null>();
        for (const c of containers) {
            const cid = (c._id as ObjectId).toHexString();
            const parent = c.containerId ? (c.containerId as ObjectId).toHexString() : null;
            parentOf.set(cid, parent);
        }

        // Resolve the root ancestor (the bucket) for a container id. Returns null if the chain hits a
        // missing parent (orphan) or a cycle -- such nodes are left unstamped rather than mis-bucketed.
        const bucketCache = new Map<string, string | null>();
        const resolveBucket = (start: string): string | null => {
            const chain: string[] = [];
            let current: string | null = start;
            while (current !== null) {
                const cached = bucketCache.get(current);
                if (cached !== undefined) {
                    for (const node of chain) bucketCache.set(node, cached);
                    return cached;
                }
                if (chain.includes(current)) {                     // cycle
                    for (const node of chain) bucketCache.set(node, null);
                    return null;
                }
                chain.push(current);
                if (!parentOf.has(current)) {                      // orphan: parent doc missing
                    for (const node of chain) bucketCache.set(node, null);
                    return null;
                }
                const parent: string | null = parentOf.get(current) ?? null;
                if (parent === null) {                             // reached a root -> current IS the bucket
                    for (const node of chain) bucketCache.set(node, current);
                    return current;
                }
                current = parent;
            }
            return null;
        };

        // Group container ids by their resolved bucket, so children can be stamped per-bucket in bulk.
        // byBucket holds EVERY resolvable container (even already-stamped ones) so that children left
        // unstamped by an earlier partial run still get covered. containerBulk holds only containers that
        // are themselves still missing bucketId, so the dry-run count matches apply's modifiedCount.
        const byBucket = new Map<string, ObjectId[]>();
        const containerBulk: AnyBulkWriteOperation<ContentDocument>[] = [];
        let skippedContainers = 0;
        for (const c of containers) {
            const cid = (c._id as ObjectId).toHexString();
            const bucket = resolveBucket(cid);
            if (!bucket) { skippedContainers++; continue; }
            const bucketOid = new ObjectId(bucket);
            if (c.bucketId === undefined) {
                containerBulk.push({
                    updateOne: {
                        filter: { _id: c._id as ObjectId, bucketId: { $exists: false } },
                        update: { $set: { bucketId: bucketOid } }
                    }
                });
            }
            let ids = byBucket.get(bucket);
            if (!ids) { ids = []; byBucket.set(bucket, ids); }
            ids.push(c._id as ObjectId);
        }

        let containersStamped = 0;
        let objectsStamped = 0;
        if (!apply) {
            // Dry run: report what WOULD be stamped without writing. Exclude sub-containers from the
            // object count -- in apply mode the container pass stamps them first, so the child updateMany
            // only ever touches files; mirror that here so the dry-run numbers match the real run.
            containersStamped = containerBulk.length;
            for (const [bucket, ids] of byBucket) {
                objectsStamped += await this.collection.countDocuments({
                    containerId: { $in: ids },
                    isContainer: { $ne: true },
                    bucketId: { $exists: false }
                });
                void bucket;
            }
            return { containersStamped, objectsStamped, skippedContainers };
        }

        for (let i = 0; i < containerBulk.length; i += batchSize) {
            const res = await this.collection.bulkWrite(containerBulk.slice(i, i + batchSize), { ordered: false });
            containersStamped += res.modifiedCount ?? 0;
        }

        for (const [bucket, ids] of byBucket) {
            const bucketOid = new ObjectId(bucket);
            for (let i = 0; i < ids.length; i += batchSize) {
                const res = await this.collection.updateMany(
                    { containerId: { $in: ids.slice(i, i + batchSize) }, bucketId: { $exists: false } },
                    { $set: { bucketId: bucketOid } }
                );
                objectsStamped += res.modifiedCount ?? 0;
            }
        }

        return { containersStamped, objectsStamped, skippedContainers };
    }

    // --- browsing (the admin UI's file explorer) ---

    // List one container's immediate children, name-ordered and paginated. Sorted and paged by `name` so
    // it rides the existing { containerId, name } unique index -- a skip/offset scan would fall over on a
    // container holding a large slice of 3.5M objects. `after` is the last name of the previous page.
    async listContainerEntries(
        containerId: ObjectIdentifier,
        opts: { limit?: number; after?: string } = {}
    ): Promise<{ entries: ContentDocument[]; hasMore: boolean }> {
        const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
        const query: Filter<ContentDocument> = { containerId: this.toMongoId(containerId) };
        if (opts.after)
            (query as Record<string, unknown>).name = { $gt: opts.after };

        // Fetch one extra to know whether another page exists, without a second count query.
        const docs = await this.collection.find<ContentDocument>(query, {
            projection: { _id: 1, name: 1, isFile: 1, isContainer: 1, size: 1, mime: 1, bucketId: 1 },
            sort: { name: 1 },
            limit: limit + 1
        }).toArray();

        const hasMore = docs.length > limit;
        return {
            entries: docs.slice(0, limit).map(doc => this.normalize(doc)),
            hasMore
        };
    }

    // Resolve a container path STRICTLY: every component is re-read from the database, and a missing or
    // non-container component yields `undefined` (distinct from `null`, which means "the root").
    //
    // It deliberately does NOT use the container cache. The ordinary resolver trusts a cache hit and walks
    // on without asking Mongo, which is right for the write path but wrong here: the UI deep-links a path
    // in its URL, and the whole point of re-traversing is to establish that the path STILL EXISTS. A
    // cached entry for a folder deleted a minute ago would answer "yes" and the browser would then show
    // the contents of a container that is gone -- exactly the stale-link failure this is meant to prevent.
    async resolveContainerStrict(path: ContainerPath): Promise<string | null | undefined> {
        const components = typeof path === 'string'
            ? path.split('/').filter(component => component.length > 0)
            : [...path].filter(component => component.length > 0);

        let containerId: ObjectId | null = null;
        for (const name of components) {
            const doc = await this.collection.findOne(
                { containerId, name },
                { projection: { _id: 1, isContainer: 1 } }
            );
            if (!doc || doc.isContainer !== true)
                return undefined;                    // missing, or a file where a folder should be
            containerId = doc._id as ObjectId;
        }
        return containerId ? containerId.toHexString() : null;
    }

    // --- buckets (a bucket IS a top-level container: containerId null, isContainer true) ---

    async getBucketByName(name: string): Promise<ContentDocument | null> {
        const doc = await this.collection.findOne({ containerId: null, isContainer: true, name });
        return doc ? this.normalize(doc) : null;
    }

    async getBucketById(id: ObjectIdentifier): Promise<ContentDocument | null> {
        const mongoId = this.toMongoId(id);
        if (!mongoId) return null;
        const doc = await this.collection.findOne({ _id: mongoId, containerId: null, isContainer: true });
        return doc ? this.normalize(doc) : null;
    }

    // EVERY container, for the namespace snapshot. Tens of thousands, not millions -- they have to be
    // sorted parent-first before they can be written, and you cannot sort a stream you have not seen the
    // end of. The objects, which ARE millions, are streamed instead (below).
    // UPSERTS, because a restore must be safe to run twice.
    //
    // A recovery gets interrupted. The operator runs it again. If these were inserts, the second run would
    // collide on every id it had already written and the restore would fail in the middle -- which is a
    // terrible property for the one tool whose entire job is to work when everything else has failed. Keyed
    // by _id, so re-running lands in exactly the same place.
    // ANYTHING THE REBUILT NAMESPACE DOES NOT CONTAIN, THE DATABASE MUST NOT CONTAIN EITHER.
    //
    // The restore writes with upserts, which is right -- it has to be idempotent so an interrupted run can be
    // resumed. But upserts only ADD. Run a restore over a database that already holds rows (a forced overwrite,
    // or the wreckage of an earlier attempt), and every row the new namespace does NOT have simply stays.
    //
    // The rows that survive that way are the worst possible ones. An object DELETED before the snapshot is not
    // in the snapshot -- that is what deleted means -- so nothing overwrites it, and it walks back into the
    // namespace with its name, in its bucket, readable by whoever can read that bucket. Somebody asked for that
    // data to be gone. The restore would hand it back to them and report success.
    //
    // So the namespace is made to MATCH: whatever is not in the rebuilt set is removed. This only ever runs on
    // an `apply`, and the restore refuses to apply to a live array unless it is forced or resuming its own
    // wreckage -- so the only databases this touches are empty ones (no-op), ones we were told to overwrite,
    // and our own half-finished work.
    async pruneOutsideNamespace(keep: Set<string>): Promise<number> {
        const doomed: ObjectId[] = [];
        let removed = 0;

        const flush = async () => {
            if (!doomed.length) return;
            const r = await this.collection.deleteMany({ _id: { $in: doomed.splice(0, doomed.length) } });
            removed += r.deletedCount ?? 0;
        };

        const cursor = this.collection.find({}, { projection: { _id: 1 }, batchSize: 5000 });
        for await (const doc of cursor) {
            if (keep.has(String(doc._id))) continue;
            doomed.push(doc._id as ObjectId);
            if (doomed.length >= 1000) await flush();
        }
        await flush();

        return removed;
    }

    async restoreContainer(r: { id: string; cid: string | null; name: string; bucketId: string | null; pr?: boolean; pw?: boolean; dp?: boolean }): Promise<void> {
        const id = new ObjectId(r.id);
        const containerId = r.cid ? new ObjectId(r.cid) : null;

        const set: Record<string, unknown> = {
            name: r.name,
            containerId,
            isContainer: true,
            // A top-level container IS its own bucket; everything else carries the root of its chain.
            bucketId: r.bucketId ? new ObjectId(r.bucketId) : id
        };

        // ABSENT MEANS ABSENT, WHICH MEANS PRIVATE -- AND IT HAS TO BE TAKEN AWAY, NOT MERELY NOT SET.
        //
        // Omitting the field from `$set` only fails to SET it. On a forced or resumed restore, over a row that
        // already exists, the OLD value simply survives -- so a bucket the rebuilt namespace says is PRIVATE
        // would stay PUBLIC, and the restore would report success. The restore's job is to make the database
        // MATCH the namespace, and for an access flag, matching has to include removing it.
        const unset: Record<string, ''> = {};

        if (r.pr === undefined) unset.publicRead = '';
        else set.publicRead = !!r.pr;

        if (r.pw === undefined) unset.publicWrite = '';
        else set.publicWrite = !!r.pw;

        if (r.dp === undefined) unset.deleteProtected = '';
        else set.deleteProtected = !!r.dp;

        // Mongo rejects an empty `$unset`, so it is only included when it has something to say.
        await this.collection.updateOne(
            { _id: id },
            Object.keys(unset).length ? { $set: set, $unset: unset } : { $set: set },
            { upsert: true }
        );
    }

    async restoreObject(r: Record<string, unknown>): Promise<void> {
        const id = new ObjectId(r.id as string);
        const containerId = r.containerId ? new ObjectId(r.containerId as string) : null;
        const { id: _drop, containerId: _drop2, bucketId, md5, ...rest } = r;
        await this.collection.updateOne(
            { _id: id },
            {
                $set: {
                    ...rest,
                    containerId,
                    // WITHOUT THIS the array comes back refusing to serve its own data: Phase 3 reads bucketId
                    // to authorise every object request, and treats its absence as an unknown bucket -- never
                    // as a wildcard. A restore that omitted it would rebuild 3.5 million names into objects
                    // nobody is allowed to read.
                    bucketId: bucketId ? new ObjectId(bucketId as string) : null,
                    // md5 goes back in as BYTES, the way the rest of the system stores it -- the snapshot
                    // carries it as hex because a text file cannot carry bytes, and this is where it comes
                    // home.
                    ...(typeof md5 === 'string' && md5 ? { md5: Buffer.from(md5, 'hex') } : {}),
                    isFile: true
                }
            },
            { upsert: true }
        );
    }

    // Just the ids. The drift scrub compares 3.5 million of them against the platters and needs nothing else
    // from the document -- projecting the rest would drag hundreds of megabytes through memory for nothing.
    // Is there anything in here at all? Asked by the restore before it writes a single record: a recovery
    // restores into an EMPTY database, and if this is not zero then whatever is running is not a recovery.
    async countObjects(): Promise<number> {
        // ANY document, not just files. A database holding buckets and folders but no objects yet is still a
        // database somebody is using, and restoring an old namespace over it is still an accident.
        return this.collection.countDocuments({}, { limit: 1 });
    }

    async *streamAllObjectIds(): AsyncGenerator<string> {
        const cursor = this.collection
            .find({ isFile: true }, { projection: { _id: 1 }, batchSize: 5000 })
            .sort({ _id: 1 });
        for await (const doc of cursor) yield String(doc._id);
    }

    async listAllContainers(): Promise<Array<{ id: string; cid: string | null; name: string; pr?: boolean; pw?: boolean; dp?: boolean }>> {
        // publicRead/publicWrite/deleteProtected come along because a bucket's ACCESS POLICY is part of the
        // namespace. Leave them behind and every restored bucket comes back private and unprotected -- the safe
        // direction for the public flags, but for deleteProtected that would DROP protection, so it must ride
        // along too or a snapshot silently un-protects a bucket.
        const docs = await this.collection
            .find({ isContainer: true },
                { projection: { _id: 1, containerId: 1, name: 1, publicRead: 1, publicWrite: 1, deleteProtected: 1 } })
            .toArray();
        return docs.map(doc => ({
            id: String(doc._id),
            cid: doc.containerId ? String(doc.containerId) : null,
            name: doc.name,
            // Only a top-level container is a bucket, and only a bucket has a policy. Recording `false` on the
            // other 55,000 folders would be 55,000 lines of noise asserting something that was never true.
            ...(doc.containerId ? {} : {
                ...(doc.publicRead === undefined ? {} : { pr: !!doc.publicRead }),
                ...(doc.publicWrite === undefined ? {} : { pw: !!doc.publicWrite }),
                ...(doc.deleteProtected === undefined ? {} : { dp: !!doc.deleteProtected })
            })
        }));
    }

    // EVERY object, streamed. There are 3.5 million of them: this is a cursor, and it must stay one. The
    // batch size is a compromise between round trips and how much of the namespace sits in memory at once.
    async *streamAllObjects(): AsyncGenerator<{ id: string; cid: string | null; name: string; mime?: string | null; md5?: string | null; size: number; cs: number }> {
        const cursor = this.collection
            .find({ isFile: true }, {
                projection: { _id: 1, containerId: 1, name: 1, mime: 1, md5: 1, size: 1, chunkSize: 1 },
                batchSize: 2000
            })
            .sort({ _id: 1 });

        for await (const doc of cursor) {
            // FAIL CLOSED on the geometry. `mime` defaulting to null costs a content type; `size` or
            // `chunkSize` defaulting to zero produces a record that LOOKS fine, counts fine and hashes fine,
            // and is simply unusable when someone finally tries to restore from it -- an object the snapshot
            // swears exists and cannot describe. Better to refuse to take the snapshot at all than to take
            // one that is quietly missing the only fields that make an object an object.
            // FINITE and SANE, not merely "a number". NaN and Infinity are numbers, and JSON.stringify turns
            // both of them into `null` -- so a record carrying them would sail through every count and every
            // checksum and arrive at the restore describing an object of no particular size. A chunkSize of
            // zero is worse: it is a perfectly plausible-looking integer that makes the geometry undivisible.
            const sizeOk = Number.isFinite(doc.size) && (doc.size as number) >= 0;
            const chunkOk = Number.isInteger(doc.chunkSize) && (doc.chunkSize as number) > 0;
            if (!sizeOk || !chunkOk)
                throw new Error(`object ${String(doc._id)} has no usable geometry (size=${doc.size}, `
                    + `chunkSize=${doc.chunkSize}): refusing to write it into a snapshot that could not restore it`);

            yield {
                id: String(doc._id),
                cid: doc.containerId ? String(doc.containerId) : null,
                name: doc.name,
                // `mime`, and it is worth saying why that is spelled out rather than guessed: projecting
                // the wrong field name here does not fail, it just quietly writes null for every object in
                // the array, and a snapshot that has silently dropped every content type still passes every
                // count and checksum it has. It is only wrong on the day you restore from it.
                mime: (doc as { mime?: string | null }).mime ?? null,
                // HEX, never String(). md5 is stored as BINARY, and coercing a Buffer to a string decodes
                // its bytes as text -- which is fine right up until one of them happens to be a line
                // separator, at which point a single object's checksum silently splits its own NDJSON record
                // in two and the whole snapshot loses its framing from there on. (Not hypothetical: an md5
                // beginning f3c1e9 e280a8 did exactly this. e2 80 a8 is U+2028.)
                md5: toHex(doc.md5),
                size: doc.size as number,
                cs: doc.chunkSize as number
            };
        }
    }

    async listBuckets(): Promise<ContentDocument[]> {
        const docs = await this.collection
            .find({ containerId: null, isContainer: true }, { projection: { _id: 1, name: 1, publicRead: 1, publicWrite: 1, deleteProtected: 1 } })
            .toArray();
        return docs.map(doc => this.normalize(doc));
    }

    // Set a bucket's access policy. This is the ONLY writer of publicRead/publicWrite and it fires only on
    // an explicit operator action (admin API/UI) -- never automatically -- so it does not mutate existing
    // data as a side effect of the rollout. Scoped to top-level containers so a nested path can't be
    // mistaken for a bucket.
    async setBucketPolicy(id: ObjectIdentifier, policy: { publicRead?: boolean; publicWrite?: boolean; deleteProtected?: boolean }): Promise<boolean> {
        const mongoId = this.toMongoId(id);
        if (!mongoId) return false;
        const set: Record<string, boolean> = {};
        if (policy.publicRead !== undefined) set.publicRead = policy.publicRead;
        if (policy.publicWrite !== undefined) set.publicWrite = policy.publicWrite;
        if (policy.deleteProtected !== undefined) set.deleteProtected = policy.deleteProtected;
        if (!Object.keys(set).length) return false;
        const res = await this.collection.updateOne(
            { _id: mongoId, containerId: null, isContainer: true },
            { $set: set }
        );
        return res.matchedCount === 1;
    }

    // Per-bucket object count and logical size in a single grouped aggregation over the denormalised
    // bucketId -- the number the UI needs, without a recursive walk of tens of thousands of containers.
    async computeBucketStats(): Promise<Array<{ bucketId: string; objectCount: number; logicalBytes: number }>> {
        const rows = await this.collection.aggregate<{ _id: ObjectId | null; objectCount: number; logicalBytes: number }>([
            { $match: { isFile: true, bucketId: { $ne: null } } },
            {
                $group: {
                    _id: '$bucketId',
                    objectCount: { $sum: 1 },
                    logicalBytes: { $sum: { $ifNull: ['$size', 0] } }
                }
            }
        ]).toArray();
        return rows
            .filter(row => row._id)
            .map(row => ({
                bucketId: (row._id as ObjectId).toHexString(),
                objectCount: row.objectCount ?? 0,
                logicalBytes: row.logicalBytes ?? 0
            }));
    }
}
