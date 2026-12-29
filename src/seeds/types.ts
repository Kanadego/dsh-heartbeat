// Material pool ("素材池") types. Charter (axiom 3): this pool is a CACHE,
// not memory - volatile, evictable, burnable; long-term memory only absorbs
// conversation-validated content. Everything here may be destroyed.

export type SeedTag = 'news' | 'fandom' | 'scene' | 'promise';
// 'bilibili' (2026-11-09): the watch-history ingest carries its own source
// value — it must not share the wander 'browse' lane, or the source cap would
// let news push bilibili material out of the shared quota.
export type SeedSource = 'chat' | 'screen' | 'browse' | 'bilibili' | 'hand' | 'profile';
export type SeedCategory = 'topic' | 'chat';
export type SeedRetireReason = 'consumed' | 'expired' | 'cold_bench' | 'pool_cap' | 'source_cap' | 'completed';

export interface Seed {
  id: string;
  /** Short brief shown to the reflection prompt. */
  text: string;
  /** Merge key (§4.3): same-topic actives collapse into one. */
  topic: string;
  tag: SeedTag;
  source: SeedSource;
  /** Loop role, decoupled from source (2026-09-18 spec ⑤): 'topic' = wander/
   *  hand/profile stock (random pick), 'chat' = conversation-grown, consumed
   *  once. Absent on pre-v1.5 rows; loadPool defaults them to 'topic'. */
  category?: SeedCategory;
  /** 0..1 trust level; handwriting and high-confidence profile sources gain eviction protection. */
  confidence: number;
  /** Eviction protection (§4.2 pool-cap rule): handwritten / high-confidence profile sources. */
  protected: boolean;
  /** Times this seed surfaced in an actual expression. */
  used: number;
  bornAt: string;
  /** bornAt + ttlDays[tag] (or ttlDaysOverride when set); archived when passed (rule 2). */
  expiresAt: string;
  /** Optional per-seed TTL override in days (e.g. bilibili browse material
   *  hard-expires in 2 days regardless of the scene tag). Absent = the tag's
   *  policy TTL, which is the behaviour every pre-v2.2 row keeps. */
  ttlDaysOverride?: number;
  /** When the underlying event actually happened (2026-12-13, bilibili
   *  feedback): only sources that KNOW the moment set it — bilibili watch
   *  history fills it from the API's view_at. Absent = unknown, and a prompt
   *  that wants to say 「刚/今天」 must then say nothing about time at all.
   *  The caption itself never carries a time word; the live note is composed
   *  at package time from this field (material.ts freshnessNote). */
  observedAt?: string;
  /** Bilibili video BV id (issue #17): kept outside `text` so long titles
   *  cannot truncate it away, and appended when rendering candidates/packages
   *  so the voice session can look up or discuss the exact video. */
  bvid?: string;
  lastUsedAt: string | null;
  /** Fresh-evidence watermark: rule 1 spares seeds with evidence newer than last use. */
  lastEvidenceAt: string;
  status: 'active' | 'archived';
  retireReason?: SeedRetireReason;
  retiredAt?: string;
}

export interface SeedDb {
  seq: number;
  seeds: Seed[];
}

export function emptySeedDb(): SeedDb {
  return { seq: 0, seeds: [] };
}

export const SEED_SOURCE_DEFAULT_CONFIDENCE: Record<SeedSource, number> = {
  hand: 1.0,
  profile: 0.7,
  chat: 0.6,
  screen: 0.4,
  browse: 0.4,
  bilibili: 0.4,
};
