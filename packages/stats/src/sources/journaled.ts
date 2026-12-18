import type { Database } from "bun:sqlite";

const DEFAULT_WINDOW_MS = 30 * 24 * 60 * 60_000;
const RETENTION_WINDOW_MS = 90 * 24 * 60 * 60_000;
const DEFAULT_MIN_LINKED_REQUESTS = 20;

/** Canonical ledger host to configured gateway client. */
export function hostGatewayClients(): Readonly<Record<string, string>> {
	const clients: Record<string, string> = Object.create(null);
	clients.local = "OMP";
	for (const pair of (process.env.PI_STATS_HOST_CLIENTS ?? "").split(",")) {
		const index = pair.indexOf("=");
		if (index < 1) continue;
		const host = pair.slice(0, index).trim().toLowerCase();
		const name = pair.slice(index + 1).trim();
		if (host && name) clients[host] = name;
	}
	return clients;
}

export interface JournaledGatewayPolicyOptions {
	now?: number;
	config?: string;
	minLinkedRequests?: number;
	windowMs?: number;
}

export interface JournaledGatewayDecision {
	client: string;
	journaled: boolean;
	source: "auto" | "include" | "exclude";
	linkedRequests: number;
}

export interface JournaledGatewayPolicy {
	clients: ReadonlySet<string>;
	decisions: ReadonlyMap<string, JournaledGatewayDecision>;
}

/**
 * Persist identities proven by exact authoritative usage, then retain them while
 * any canonical journal link remains recent. Explicit directives affect selection,
 * not the evidence required to prove an automatic identity.
 */
export function getJournaledGatewayPolicy(
	database: Database,
	options: JournaledGatewayPolicyOptions = {},
): JournaledGatewayPolicy {
	const now = options.now ?? Date.now();
	const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
	const minLinkedRequests = options.minLinkedRequests ?? DEFAULT_MIN_LINKED_REQUESTS;
	const linkedRequests = new Map<string, number>();
	const directives = new Map<string, boolean>();
	for (const raw of journaledGatewayDirectives(options.config).split(",")) {
		const directive = raw.trim();
		const included = !directive.startsWith("!");
		const client = (included ? directive : directive.slice(1)).trim();
		if (client) directives.set(client, included);
	}

	return database.transaction(() => {
		for (const row of database
			.query<{ client: string; linkedRequests: number }, [number, number]>(`
				SELECT g.virtual_key_name AS client,
					SUM(CASE WHEN m.tokens_known = 1 AND m.tokens_from_gateway = 0
						AND g.prompt_tokens = m.input_tokens + m.cache_read_tokens + m.cache_write_tokens
						AND g.completion_tokens = m.output_tokens
						AND g.prompt_tokens + g.completion_tokens > 0
						THEN 1 ELSE 0 END) AS linkedRequests
				FROM gateway_requests g
				LEFT JOIN messages m ON m.id = g.linked_message_id AND m.source IN ('omp', 'agentsview')
				WHERE g.timestamp BETWEEN ? AND ? AND g.virtual_key_name IS NOT NULL AND g.virtual_key_name <> ''
				GROUP BY g.virtual_key_name`)
			.iterate(now - windowMs, now)) {
			linkedRequests.set(row.client, row.linkedRequests);
			if (row.linkedRequests >= minLinkedRequests) {
				database.query("INSERT OR IGNORE INTO journaled_gateway_clients (client) VALUES (?)").run(row.client);
			}
		}
		database
			.query(`DELETE FROM journaled_gateway_clients WHERE NOT EXISTS (
				SELECT 1 FROM gateway_requests g JOIN messages m ON m.id = g.linked_message_id
				WHERE g.virtual_key_name = journaled_gateway_clients.client AND m.source IN ('omp', 'agentsview')
					AND g.timestamp BETWEEN ? AND ?)`)
			.run(now - RETENTION_WINDOW_MS, now);
		const provenClients = new Set(
			database
				.query<{ client: string }, []>("SELECT client FROM journaled_gateway_clients")
				.all()
				.map(row => row.client),
		);
		// A published host ledger is direct journal-coverage evidence, including
		// sessions with no messages. Do not require inferred request similarity.
		for (const row of database
			.query<{ host: string }, []>("SELECT DISTINCT host FROM source_sessions WHERE origin = 'ledger'")
			.all()) {
			const client = hostGatewayClients()[row.host];
			if (client) provenClients.add(client);
		}
		const decisions = new Map<string, JournaledGatewayDecision>();
		const clients = new Set<string>();
		const decide = (client: string, count: number) => {
			const explicit = directives.get(client);
			const journaled = explicit ?? provenClients.has(client);
			decisions.set(client, {
				client,
				journaled,
				source: explicit === undefined ? "auto" : explicit ? "include" : "exclude",
				linkedRequests: count,
			});
			if (journaled) clients.add(client);
		};
		for (const [client, count] of linkedRequests) decide(client, count);
		for (const client of provenClients) {
			if (!decisions.has(client)) decide(client, 0);
		}
		for (const client of directives.keys()) {
			if (!decisions.has(client)) decide(client, 0);
		}
		return { clients, decisions };
	})();
}

/** Directive list {@link getJournaledGatewayPolicy} applies: an explicit value overrides the environment. */
export function journaledGatewayDirectives(config?: string): string {
	return config ?? process.env.PI_STATS_JOURNALED_GATEWAY_CLIENTS ?? "";
}

/**
 * Earliest time after `now` at which {@link getJournaledGatewayPolicy} can
 * decide differently over unchanged rows, or null: a request stamped later
 * than `now` enters the coverage windows, or a proven client's newest linked
 * request leaves the retention window.
 */
export function journaledGatewayPolicyDue(database: Database, now: number): number | null {
	let due =
		database
			.query<{ timestamp: number | null }, [number]>(
				"SELECT MIN(timestamp) AS timestamp FROM gateway_requests WHERE timestamp > ?",
			)
			.get(now)?.timestamp ?? null;
	const newest = database.query<{ timestamp: number }, [string, number]>(`SELECT g.timestamp FROM gateway_requests g
		JOIN messages m ON m.id = g.linked_message_id AND m.source IN ('omp', 'agentsview')
		WHERE g.virtual_key_name = ? AND g.timestamp <= ? ORDER BY g.timestamp DESC LIMIT 1`);
	for (const { client } of database
		.query<{ client: string }, []>("SELECT client FROM journaled_gateway_clients")
		.all()) {
		const latest = newest.get(client, now)?.timestamp;
		// A client without a linked request in range lapses at the next evaluation.
		const lapse = latest === undefined ? now : latest + RETENTION_WINDOW_MS;
		if (due === null || lapse < due) due = lapse;
	}
	return due;
}
