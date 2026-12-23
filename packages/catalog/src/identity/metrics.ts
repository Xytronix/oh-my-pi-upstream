/**
 * Catalog metric lookup (intelligence / speed scores) across provider id
 * dialects. The shared catalog scores a model once under its vendor id
 * (`claude-fable-5-1`); hosts re-spell it (`anthropic/claude-fable-5.1`,
 * `global.anthropic.claude-fable-5-1`, `claude-fable-5-1-high`, `k3`), so an
 * index keyed by exact id leaves most of the picker blank.
 *
 * Rows are indexed per classified identity: a provider-scoped override can
 * make one id name two models, and neither may score the other.
 *
 * Resolution order, first hit wins:
 * 1. exact lowercased id, under the row's own identity first, else one that
 *    does not contradict it; fields that hit lacks come from the taxonomy
 *    logical id when one is set;
 * 2. candidate ids derived from the wire id (namespace and dotted vendor/region
 *    prefixes, the host's own name badge (`cursor-grok-4.6`), declared SKU
 *    lanes and routes (`-fast`, `-wm`), bracket affixes, date/`vN:0` suffixes,
 *    declared markers, the taxonomy logical id) compared on a dot/colon-folded
 *    bare name, accepted only when the classified identities agree.
 * Fields still missing after that (`int`, `tps`) are filled from the dated
 * snapshot the id aliases: a bare `deepseek-v4.1-flash` inherits the score of
 * `deepseek-v4.1-flash-1017` when that is the only dated snapshot of the bare
 * name and the classified identities agree. Two snapshots of one bare name
 * leave it ambiguous, so neither feeds the bare id. A live score is never
 * filled from a frozen snapshot, nor the reverse.
 *
 * Identity alone (class/family/revision) is deliberately not a key: it
 * conflates `gpt-5.5` with `gpt-5.5-pro` and every Llama with the one that
 * happens to be scored.
 */
import { classifyModel, collapseVocabulary } from "../compat/taxonomy";
import type { ModelIdentity } from "../compat/types";
import type { Api, CatalogMetricSources, Model } from "../types";
import { bareModelId } from "./id";
import { getReferenceCandidateIds } from "./reference";
import type { CatalogMetricRow } from "../model-cache";

/** Catalog-delivered intelligence score and output speed for one model. */
export interface CatalogMetrics {
	int?: number;
	tps?: number;
	catalogMetricSources?: CatalogMetricSources;
}

/** A scored row plus the provenance that decides whether it overrides a model's own score. */
export interface ScoredEntry extends CatalogMetrics {
	identity: ModelIdentity;
	/** Recorded from the live catalog rather than a frozen bundle snapshot. */
	authoritative: boolean;
}

/** Trailing tokens Bedrock-style ids append without changing the model: `-v1:0`, `-v2`, `:0`, `-20251001`, `-2026-04-23`. */
const STRIPPABLE_SUFFIX_PATTERN = /(?:-v\d+(?::\d+)?|:\d+|-\d{2,})$/;
/**
 * `k3-256k`, `gpt-5.1-1m`: a context-window lane of one model. Like a SKU
 * lane it changes what the route allows, not which model answers, so the base
 * id owns the score. Parameter counts (`-120b`) are not lanes.
 */
const CONTEXT_LANE_SUFFIX_PATTERN = /-\d+[km]$/;
/** Dated snapshot suffixes on a bare model id: `-1017`, `-20250805`, `-2025-08-05`. */
export const SNAPSHOT_SUFFIX_PATTERN = /-(?:\d{4}|\d{8}|\d{4}-\d{2}-\d{2})$/;
/** Leading alphabetic dotted namespaces: `global.anthropic.`, `us-gov.`, `openai.`. */
const DOTTED_PREFIX_PATTERN = /^[a-z][a-z-]*\./;
/** Declared suffixes that name a parallel SKU lane or route of one model (`-fast`, `-wm`). */
const SAME_MODEL_LANE_RULES = (() => {
	const { lanes, routingVariants } = collapseVocabulary();
	return [...lanes, ...routingVariants];
})();

function canonicalKey(id: string): string {
	return bareModelId(id).toLowerCase().replace(/[.:]/g, "-");
}

/** `cursor-grok-4.6` on provider `cursor`: hosts badge a re-served vendor id with their own name. */
function hostBadgeStripped(provider: string, id: string): string | undefined {
	const badge = `${provider.toLowerCase()}-`;
	if (!id.toLowerCase().startsWith(badge) || id.length <= badge.length) return undefined;
	return id.slice(badge.length);
}

/** `gpt-5.6-sol-fast` on provider `cursor`: a lane changes the route, not the model, so the base id owns the score. */
function laneStripped(provider: string, id: string): string | undefined {
	const host = provider.toLowerCase();
	const lower = id.toLowerCase();
	for (const rule of SAME_MODEL_LANE_RULES) {
		if (!rule.providers.some(candidate => candidate.toLowerCase() === host)) continue;
		if (lower.endsWith(rule.suffix) && id.length > rule.suffix.length) return id.slice(0, -rule.suffix.length);
	}
	return undefined;
}

/**
 * `claude-4.6-opus` -> `claude-opus-4-6`: Cursor spells the revision before the
 * family, the catalog scores it after. Only a `<vendor>-<revision>-<family>`
 * head is reordered, and the classified identities still have to agree, so a
 * reorder can never introduce a match across product lines.
 */
const VENDOR_REVISION_FAMILY_PATTERN = /^([a-z]+)-(\d+(?:[.-]\d+)?)-([a-z]+)(-.*)?$/;

function familyRevisionReordered(id: string): string | undefined {
	const match = VENDOR_REVISION_FAMILY_PATTERN.exec(id.toLowerCase());
	if (!match) return undefined;
	const [, vendor, revision, family, rest] = match;
	return `${vendor}-${family}-${revision.replace(/\./g, "-")}${rest ?? ""}`;
}

/** Whether two classified identities may describe the same scored model. Unset ranks on either side are not evidence. */
function identitiesAgree(left: ModelIdentity, right: ModelIdentity): boolean {
	if (left.class !== right.class || left.class === "unknown") return false;
	if (left.family !== undefined && right.family !== undefined && left.family !== right.family) return false;
	if (left.revision !== undefined && right.revision !== undefined && left.revision !== right.revision) return false;
	if (left.effort !== undefined && right.effort !== undefined && left.effort !== right.effort) return false;
	return (left.thinkingVariant ?? false) === (right.thinkingVariant ?? false);
}

/** Whether two rows sharing an id were classified alike; a provider-scoped override can make one id name two models. */
function sameIdentity(left: ModelIdentity, right: ModelIdentity): boolean {
	return (
		left.class === right.class &&
		left.family === right.family &&
		left.revision === right.revision &&
		left.effort === right.effort &&
		(left.thinkingVariant ?? false) === (right.thinkingVariant ?? false)
	);
}

/** Whether an exact-id hit may score `query`: only two classified identities that disagree rule it out. */
function exactHitAgrees(query: ModelIdentity, scored: ModelIdentity): boolean {
	return query.class === "unknown" || scored.class === "unknown" || identitiesAgree(query, scored);
}

/**
 * Merge `entry` into `entries[target]`, or append it as a new entry when
 * `target` is negative. A live entry replaces a frozen one; within one
 * vintage, later rows fill fields earlier rows left unset.
 */
function mergeEntry(entries: ScoredEntry[], target: number, entry: ScoredEntry): void {
	if (target < 0) {
		entries.push(entry);
		return;
	}
	const existing = entries[target];
	// A versioned snapshot owns even its unmeasured fields. Filling a
	// gap from an older snapshot would silently mix index vintages.
	if (existing.authoritative === entry.authoritative) {
		if (existing.catalogMetricSources || entry.catalogMetricSources) return;
		if (existing.int === undefined || existing.tps === undefined) entries[target] = { ...entry, ...existing };
		return;
	}
	if (entry.authoritative) entries[target] = entry;
}

/** `direct` with the fields it lacks taken from `other`: one vintage per entry, and a sourced entry owns its gaps. */
function filledGaps(direct: ScoredEntry, other: ScoredEntry): ScoredEntry {
	if (direct.authoritative !== other.authoritative) return direct;
	if (direct.catalogMetricSources || other.catalogMetricSources) return direct;
	const int = direct.int ?? other.int;
	const tps = direct.tps ?? other.tps;
	return { ...direct, ...(int !== undefined ? { int } : {}), ...(tps !== undefined ? { tps } : {}) };
}

/** The catalog metrics a model carries, or undefined when it reports none. A zero speed is "unmeasured", not a score. */
export function catalogMetricsOf(model: Model<Api>): CatalogMetrics | undefined {
	const int = model.int != null && Number.isFinite(model.int) ? model.int : undefined;
	const tps = model.tps != null && Number.isFinite(model.tps) && model.tps > 0 ? model.tps : undefined;
	if (int === undefined && tps === undefined) return undefined;
	return {
		...(int !== undefined ? { int } : {}),
		...(tps !== undefined ? { tps } : {}),
		...(model.catalogMetricSources ? { catalogMetricSources: model.catalogMetricSources } : {}),
	};
}

/** Candidate keys for one wire id, plus the subset that carries provider evidence. */
interface MetricCandidates {
	keys: string[];
	/**
	 * Keys built by re-attaching the provider's vendor to a house id. The
	 * derivation is itself the evidence that the row belongs to that vendor,
	 * which is what lets an unclassifiable house id ("kimi-code/k3") match.
	 */
	providerDerived: Set<string>;
}

// Wire ids form a bounded set (bundled + discovered), so no eviction is needed.
const candidateCache = new Map<string, MetricCandidates>();

/**
 * `kimi-code/k3` -> `kimi-k3`: a subscription host serves a model under a
 * short house id while the publisher scores it under the vendor-qualified one.
 * Both the full provider name and its vendor segment are tried, since hosts
 * name themselves after the vendor (`kimi-code`) or after the product.
 */
function vendorQualifiedIds(provider: string, id: string): string[] {
	const host = provider.toLowerCase();
	if (host.length === 0 || id.toLowerCase().startsWith(host)) return [];
	const qualified = [`${host}-${id}`];
	const vendor = host.split("-")[0];
	if (vendor !== host && vendor.length > 0) qualified.push(`${vendor}-${id}`);
	return qualified;
}

/** Candidate ids for `provider`'s `modelId`, least-stripped first, each already canonical-keyed. */
function metricCandidateKeys(provider: string, modelId: string): MetricCandidates {
	const cacheKey = `${provider.toLowerCase()}\u0000${modelId}`;
	const cached = candidateCache.get(cacheKey);
	if (cached) return cached;
	const keys: string[] = [];
	const seen = new Set<string>();
	const providerDerived = new Set<string>();
	const queue = getReferenceCandidateIds(modelId);
	const queued = new Set(queue);
	// Every derivation is strictly shorter than its source, so expansion terminates.
	const enqueue = (id: string | undefined): void => {
		if (id === undefined || id.length === 0) return;
		for (const derived of getReferenceCandidateIds(id)) {
			if (queued.has(derived)) continue;
			queued.add(derived);
			queue.push(derived);
		}
	};
	const bareIds = new Set<string>();
	for (let index = 0; index < queue.length; index++) {
		const candidate = queue[index].toLowerCase();
		const key = canonicalKey(candidate);
		if (!seen.has(key)) {
			seen.add(key);
			keys.push(key);
		}
		const bare = bareModelId(candidate);
		bareIds.add(bare);
		const withoutPrefix = bare.replace(DOTTED_PREFIX_PATTERN, "");
		if (withoutPrefix !== bare) enqueue(withoutPrefix);
		const withoutSuffix = bare.replace(STRIPPABLE_SUFFIX_PATTERN, "");
		if (withoutSuffix !== bare) enqueue(withoutSuffix);
		const withoutContextLane = bare.replace(CONTEXT_LANE_SUFFIX_PATTERN, "");
		if (withoutContextLane !== bare) enqueue(withoutContextLane);
		enqueue(hostBadgeStripped(provider, bare));
		enqueue(laneStripped(provider, bare));
		enqueue(familyRevisionReordered(bare));
	}
	// Qualification runs after stripping so it applies to the stripped forms
	// too (`k3-256k` -> `k3` -> `kimi-k3`).
	for (const bare of bareIds) {
		for (const qualified of vendorQualifiedIds(provider, bare)) {
			const key = canonicalKey(qualified);
			providerDerived.add(key);
			if (seen.has(key)) continue;
			seen.add(key);
			keys.push(key);
		}
	}
	const candidates: MetricCandidates = { keys, providerDerived };
	candidateCache.set(cacheKey, candidates);
	return candidates;
}

/** Check expanded keys so provider prefixes, routing markers and version suffixes cannot hide a date. */
function hasDatedSnapshotId(provider: string, id: string): boolean {
	return metricCandidateKeys(provider, id).keys.some(key => SNAPSHOT_SUFFIX_PATTERN.test(key));
}

const kResolvedMetrics = Symbol("metrics.resolved");

/** A row tagged with its last {@link CatalogMetricsIndex.resolve} result. */
interface ResolvedMetricsTagged {
	[kResolvedMetrics]?: { index: CatalogMetricsIndex; version: number; metrics: CatalogMetrics | undefined };
}

/**
 * Index of catalog metrics over every scored model seen so far. Built once per
 * discovery cycle by the model registry and per provider by the model manager;
 * `add` accumulates across providers so a proxy id resolves against any host's
 * scored row.
 *
 * Entries added by {@link CatalogMetricsIndex.addLive} are authoritative: they
 * come from the live catalog and therefore *replace* a bundled model's own
 * frozen score instead of merely filling a gap, which is what keeps one
 * picker from mixing two vintages of the upstream index.
 */
export class CatalogMetricsIndex {
	/** Lowercased id → one entry per distinct identity among the rows carrying that id. */
	#exact = new Map<string, ScoredEntry[]>();
	/** Canonical key → one entry per agreeing identity among the rows under that key; unknown rows share one. */
	#canonical = new Map<string, ScoredEntry[]>();
	/** Bare canonical key → canonical key of its sole dated snapshot; null once a second snapshot appears. */
	#snapshots = new Map<string, string | null>();
	/** Bumped by every {@link add} and {@link addLive}: a row's memoized resolution holds for one version. */
	#version = 0;

	constructor(models?: Iterable<Model<Api>>) {
		if (models) this.add(models);
	}

	get isEmpty(): boolean {
		return this.#exact.size === 0;
	}

	/** Record the metrics of every scored model; later rows fill fields earlier rows left unset. */
	add(models: Iterable<Model<Api>>): void {
		this.#version++;
		for (const model of models) {
			const metrics = catalogMetricsOf(model);
			if (metrics) this.#record(model.id, metrics, model.identity, false);
		}
	}

	/**
	 * Record live catalog scores. Rows are classified against the host that
	 * published them so dialect matching stays identity-gated, and they outrank
	 * anything `add` recorded for the same id.
	 */
	addLive(rows: Iterable<CatalogMetricRow>): void {
		this.#version++;
		for (const row of rows) {
			const int = row.int != null && Number.isFinite(row.int) ? row.int : undefined;
			const tps = row.tps != null && Number.isFinite(row.tps) && row.tps > 0 ? row.tps : undefined;
			if (int === undefined && tps === undefined && !row.catalogMetricSources) continue;
			const metrics: CatalogMetrics = {
				...(int !== undefined ? { int } : {}),
				...(tps !== undefined ? { tps } : {}),
				...(row.catalogMetricSources ? { catalogMetricSources: row.catalogMetricSources } : {}),
			};
			this.#record(row.id, metrics, classifyModel(row.provider, row.id, { lenient: true }), true);
		}
	}

	#record(modelId: string, metrics: CatalogMetrics, identity: ModelIdentity, authoritative: boolean): void {
		const entry: ScoredEntry = { ...metrics, identity, authoritative };
		const canonical = canonicalKey(modelId);
		const bare = canonical.replace(SNAPSHOT_SUFFIX_PATTERN, "");
		if (bare !== canonical) {
			const snapshot = this.#snapshots.get(bare);
			if (snapshot === undefined) this.#snapshots.set(bare, canonical);
			else if (snapshot !== null && snapshot !== canonical) this.#snapshots.set(bare, null);
		}
		const exactKey = modelId.toLowerCase();
		let exact = this.#exact.get(exactKey);
		if (!exact) this.#exact.set(exactKey, (exact = []));
		mergeEntry(
			exact,
			exact.findIndex(existing => sameIdentity(existing.identity, identity)),
			entry,
		);

		// An unknown row never agrees with another, so it keeps its own entry: it scores by exact id,
		// or a house id through its provider's vendor ({@link #lookupId}).
		let scored = this.#canonical.get(canonical);
		if (!scored) this.#canonical.set(canonical, (scored = []));
		// Fill only from a row the lookup would treat as the same model; an id two providers classify apart keeps two entries.
		let target = scored.findIndex(existing => sameIdentity(existing.identity, identity));
		if (target < 0) target = scored.findIndex(existing => identitiesAgree(identity, existing.identity));
		mergeEntry(scored, target, entry);
	}

	/** Metrics for `model` by exact id, else by dialect-normalized id when the classified identities agree. */
	resolve(model: Model<Api>): CatalogMetrics | undefined {
		// Memoized on the row (rows are immutable; a recomposition meets the same rows again).
		const memo = (model as Model<Api> & ResolvedMetricsTagged)[kResolvedMetrics];
		if (memo && memo.index === this && memo.version === this.#version) return memo.metrics;
		const scored = this.resolveScored(model);
		let metrics: CatalogMetrics | undefined;
		if (scored) {
			const { identity: _identity, authoritative: _authoritative, ...rest } = scored;
			metrics = rest;
		}
		// Non-enumerable: a row spread from this one must not carry the memo along.
		Object.defineProperty(model, kResolvedMetrics, {
			value: { index: this, version: this.#version, metrics },
			writable: true,
			configurable: true,
		});
		return metrics;
	}

	/**
	 * As {@link CatalogMetricsIndex.resolve}, keeping the provenance the caller
	 * needs to decide overrides. Live entries are searched first: a pinned
	 * snapshot (`claude-opus-4-5-20251101`) carries its own frozen score under
	 * its exact id, which would otherwise short-circuit the live score its
	 * date-stripped alias resolves to. Fields the match leaves unset are filled
	 * from the sole dated snapshot of the same vintage that an undated id aliases.
	 */
	resolveScored(model: Model<Api>): ScoredEntry | undefined {
		const direct = this.#lookup(model, true, false) ?? this.#lookup(model, false, false);
		if (direct?.int !== undefined && direct.tps !== undefined) return direct;
		// Snapshot inheritance is for undated aliases only. Stripping a requested
		// date would otherwise let a different snapshot fill the missing metrics.
		const { logicalId } = model.identity;
		if (
			hasDatedSnapshotId(model.provider, model.id) ||
			(logicalId !== undefined && hasDatedSnapshotId(model.provider, logicalId))
		)
			return direct;
		const snapshot = this.#lookup(model, true, true) ?? this.#lookup(model, false, true);
		if (!snapshot) return direct;
		if (!direct) return snapshot;
		return filledGaps(direct, snapshot);
	}

	/** The exact-id entry for `model`: its own identity first, else one that does not contradict it. */
	#exactEntry(model: Model<Api>): ScoredEntry | undefined {
		const entries = this.#exact.get(model.id.toLowerCase());
		if (!entries) return undefined;
		let fallback: ScoredEntry | undefined;
		for (const entry of entries) {
			if (sameIdentity(entry.identity, model.identity)) return entry;
			fallback ??= exactHitAgrees(model.identity, entry.identity) ? entry : undefined;
		}
		return fallback;
	}

	#lookup(model: Model<Api>, authoritativeOnly: boolean, viaSnapshot: boolean): ScoredEntry | undefined {
		const { logicalId } = model.identity;
		if (!viaSnapshot) {
			const exact = this.#exactEntry(model);
			if (exact && (!authoritativeOnly || exact.authoritative)) {
				if (logicalId === undefined || (exact.int !== undefined && exact.tps !== undefined)) return exact;
				// A reviewed logical id names the model the row serves; it fills what the row's own metrics lack.
				const logical = this.#lookupId(model, logicalId, authoritativeOnly, false);
				return logical ? filledGaps(exact, logical) : exact;
			}
		}
		const wire = this.#lookupId(model, model.id, authoritativeOnly, viaSnapshot);
		if (wire || logicalId === undefined) return wire;
		return this.#lookupId(model, logicalId, authoritativeOnly, viaSnapshot);
	}

	/** Scored entry under one of `id`'s candidate keys (or the sole dated snapshot a key aliases when `viaSnapshot`). */
	#lookupId(model: Model<Api>, id: string, authoritativeOnly: boolean, viaSnapshot: boolean): ScoredEntry | undefined {
		const identity = model.identity;
		const { keys, providerDerived } = metricCandidateKeys(model.provider, id);
		for (const key of keys) {
			const resolvedKey = viaSnapshot ? this.#snapshots.get(key) : key;
			const entries = resolvedKey ? this.#canonical.get(resolvedKey) : undefined;
			if (!entries) continue;
			let scored =
				entries.find(
					entry => sameIdentity(entry.identity, identity) && identitiesAgree(identity, entry.identity),
				) ?? entries.find(entry => identitiesAgree(identity, entry.identity));
			// A house id the taxonomy cannot classify ("kimi-code/k3") has no
			// ranks to agree on, so identity can never vouch for it. The
			// vendor-qualified derivation is the evidence instead: the key
			// exists only because this provider's own vendor produced it, and
			// only one model may sit under it. A snapshot alias stays identity-gated.
			if (
				!scored &&
				!viaSnapshot &&
				identity.class === "unknown" &&
				providerDerived.has(key) &&
				entries.length === 1
			)
				scored = entries[0];
			if (scored && (!authoritativeOnly || scored.authoritative)) return scored;
		}
		return undefined;
	}
}

/**
 * Fill each model's `int`/`tps` from `index`; a live score replaces the
 * model's own frozen one. Returns the input array when no model changed so
 * callers can keep identity-based caches.
 */
export function applyCatalogMetrics<TApi extends Api>(models: Model<TApi>[], index: CatalogMetricsIndex): Model<TApi>[];
export function applyCatalogMetrics<TApi extends Api>(
	models: readonly Model<TApi>[],
	index: CatalogMetricsIndex,
): readonly Model<TApi>[];
export function applyCatalogMetrics<TApi extends Api>(
	models: readonly Model<TApi>[],
	index: CatalogMetricsIndex,
): readonly Model<TApi>[] {
	if (index.isEmpty) return models;
	let changed: Model<TApi>[] | undefined;
	for (let position = 0; position < models.length; position++) {
		const model = models[position];
		const scored = index.resolveScored(model);
		if (!scored) continue;
		const intFromIndex = scored.authoritative
			? scored.int !== undefined || scored.catalogMetricSources?.int !== undefined
			: model.int == null;
		const tpsFromIndex = scored.authoritative
			? scored.tps !== undefined || scored.catalogMetricSources?.tps !== undefined
			: model.tps == null;
		const int = intFromIndex ? scored.int : model.int;
		const tps = tpsFromIndex ? scored.tps : model.tps;
		const intSource = intFromIndex ? scored.catalogMetricSources?.int : model.catalogMetricSources?.int;
		const tpsSource = tpsFromIndex ? scored.catalogMetricSources?.tps : model.catalogMetricSources?.tps;
		const catalogMetricSources =
			intSource || tpsSource
				? { ...(intSource ? { int: intSource } : {}), ...(tpsSource ? { tps: tpsSource } : {}) }
				: undefined;
		if (int === model.int && tps === model.tps && Bun.deepEquals(catalogMetricSources, model.catalogMetricSources))
			continue;
		changed ??= [...models];
		changed[position] = {
			...model,
			int,
			tps,
			catalogMetricSources,
		};
	}
	return changed ?? models;
}
