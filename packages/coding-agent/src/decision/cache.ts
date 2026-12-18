/**
 * Exact-hash decision cache (report §5.8).
 *
 * Key = sha256 over every input whose change could change the meaning of an
 * answer:
 *   DECISION_CONTRACT_VERSION, feature, policyVersion, backendId,
 *   modelVersion, requestedModel, questionsDigest (id + version + kind + instructions +
 *   criteria text, in order), candidateCatalogueDigest (ORDERED (label, text)
 *   pairs — order matters because Choice probabilities are normalized over the
 *   set as sent), stateDigest, workspaceId, permissionScopeId, privacyMode,
 *   assets, request headers, skillCatalogueDigest, toolCatalogueDigest.
 *
 * Exact-hash only. There is NO semantic near-match reuse, ever (INVARIANT-I13),
 * and a question with `cacheable: false` is neither stored nor served.
 *
 * Invalidation: TTL, plus `invalidateAll()` on session switch / branch /
 * compaction, plus the digest inputs themselves (a workspace edit changes
 * `workspaceId`, a tool/approval change changes `permissionScopeId`, a
 * catalogue change changes its digest).
 */
import { stableStringifyJson } from "@oh-my-pi/pi-utils";

import type {
	DecisionBackendId,
	DecisionFeature,
	DecisionPrivacyMode,
	DecisionQuestion,
	DecisionRequest,
	DecisionResult,
} from "./types";
import { DECISION_CONTRACT_VERSION } from "./types";

/** TO-BE-CALIBRATED: 10 minutes (report §5.8). */
export const DECISION_CACHE_TTL_MS = 10 * 60 * 1000;

/** Digest inputs that live outside the request itself. */
export interface CatalogueDigests {
	/** name + description + contentHash of every visible skill. */
	skillCatalogueDigest?: string;
	/** enabled tool names + wire names + descriptions + input-schema hashes. */
	toolCatalogueDigest?: string;
}

export interface CacheKeyInput extends CatalogueDigests {
	feature: DecisionFeature;
	policyVersion: number;
	backendId: DecisionBackendId;
	modelVersion: string;
	/**
	 * The model the call will actually use, as far as the layer can know it
	 * before the call: `decision.<feature>.model`, or the resolved role model
	 * for the `completion` backend (whose `modelVersion` is a constant, so
	 * without this a role change would silently reuse answers).
	 */
	requestedModel: string;
	privacyMode: DecisionPrivacyMode;
	request: DecisionRequest;
}

function hash(parts: readonly string[]): string {
	const hasher = new Bun.CryptoHasher("sha256");
	for (const part of parts) {
		hasher.update(part);
		hasher.update("\u0000");
	}
	return hasher.digest("hex");
}

/** sha256 over the ordered question set (id + version + kind + instructions + criteria). */
export function questionsDigest(questions: readonly DecisionQuestion[]): string {
	return hash([stableStringifyJson(questions)]);
}

/** sha256 over the ordered candidate catalogue of every Choice question. */
export function candidateCatalogueDigest(questions: readonly DecisionQuestion[]): string {
	return hash([
		stableStringifyJson(
			questions
				.filter(question => question.kind === "choice")
				.map(question => [
					question.id,
					question.candidates.map(candidate => [candidate.id, candidate.label, candidate.text]),
				]),
		),
	]);
}

/** sha256 of the redacted payload actually sent. */
export function stateDigest(payload: DecisionRequest["state"]["payload"]): string {
	return hash([stableStringifyJson(payload)]);
}

export function decisionCacheKey(input: CacheKeyInput): string {
	const { request } = input;
	return hash([
		String(DECISION_CONTRACT_VERSION),
		input.feature,
		String(input.policyVersion),
		input.backendId,
		input.modelVersion,
		input.requestedModel,
		questionsDigest(request.questions),
		candidateCatalogueDigest(request.questions),
		stateDigest(request.state.payload),
		stableStringifyJson(request.assets ?? null),
		stableStringifyJson(Object.entries(request.headers ?? {})),
		request.state.workspaceId,
		request.state.permissionScopeId,
		input.privacyMode,
		input.skillCatalogueDigest ?? "",
		input.toolCatalogueDigest ?? "",
	]);
}

/** Binary images have no synchronous content digest; never reuse their answers. */
export function isCacheable(request: DecisionRequest): boolean {
	return (
		request.questions.length > 0 &&
		request.questions.every(question => question.cacheable) &&
		!Object.values(request.assets ?? {}).some(asset => "data" in asset)
	);
}

interface CacheEntry {
	result: DecisionResult;
	expiresAtMs: number;
}

/**
 * In-memory, per-session exact-hash cache.
 *
 * Dropped wholesale on session switch / branch / compaction, so it holds no
 * cross-session state and needs no persistence.
 */
export class DecisionCache {
	readonly #entries = new Map<string, CacheEntry>();
	readonly #ttlMs: number;
	readonly #now: () => number;
	#hits = 0;
	#misses = 0;

	constructor(ttlMs: number = DECISION_CACHE_TTL_MS, now: () => number = Date.now) {
		this.#ttlMs = ttlMs;
		this.#now = now;
	}

	get(key: string): DecisionResult | undefined {
		const entry = this.#entries.get(key);
		if (!entry) {
			this.#misses += 1;
			return undefined;
		}
		if (entry.expiresAtMs <= this.#now()) {
			this.#entries.delete(key);
			this.#misses += 1;
			return undefined;
		}
		this.#hits += 1;
		return entry.result;
	}

	set(key: string, result: DecisionResult): void {
		this.#entries.set(key, { result, expiresAtMs: this.#now() + this.#ttlMs });
	}

	/** Session switch / branch / compaction (§5.8). */
	invalidateAll(): void {
		this.#entries.clear();
	}

	get stats(): { size: number; hits: number; misses: number } {
		return { size: this.#entries.size, hits: this.#hits, misses: this.#misses };
	}
}
