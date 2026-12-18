import { describe, expect, it } from "bun:test";
import { redactDecisionPayload, redactDecisionText } from "../../src/decision/redact";

// Deliberately synthetic credentials; realistic shapes exercise outbound filtering.
const apiKey = "sk-EXAMPLE0123456789abcdefghijklmnop";
const bearerToken = "EXAMPLE7gH9jK2mN4pQ6rS8tV0wX3yZ5aB";
const awsAccessKey = "AKIAIOSFODNN7EXAMPLE";
const awsSessionKey = "ASIAIOSFODNN7EXAMPLE";
const privateKey = [
	"-----BEGIN RSA PRIVATE KEY-----",
	"MIIEowIBAAKCAQEA7EXAMPLE0123456789abcdefghijklmnopQRSTUVWX==",
	"-----END RSA PRIVATE KEY-----",
].join("\n");

describe("decision outbound redaction", () => {
	it.each([
		["provider API key", apiKey, "[REDACTED]"],
		["Bearer credential", `Bearer ${bearerToken}`, "Bearer [REDACTED]"],
		["PEM private key", privateKey, "[REDACTED]"],
		["AWS access key", awsAccessKey, "[REDACTED]"],
		["AWS session key", awsSessionKey, "[REDACTED]"],
	])("removes every %s occurrence without losing surrounding evidence", (_name, secret, replacement) => {
		const input = `before ${secret} between ${secret} after`;
		expect(redactDecisionText(input)).toBe(`before ${replacement} between ${replacement} after`);
	});

	it("reports nested field paths, never secret values, without changing the caller's payload", () => {
		const payload = {
			credentials: { apiKey },
			requests: [
				{ headers: { Authorization: `Bearer ${bearerToken}` }, path: "/home/user/project/src/index.ts" },
				{ aws: [awsAccessKey, awsSessionKey] },
			],
			identity: { privateKey },
			count: 2,
			active: true,
			missing: null,
		};
		const original = JSON.stringify(payload);

		const redacted = redactDecisionPayload(payload);

		expect(redacted.value).toEqual({
			credentials: { apiKey: "[REDACTED]" },
			requests: [
				{ headers: { Authorization: "Bearer [REDACTED]" }, path: "/home/user/project/src/index.ts" },
				{ aws: ["[REDACTED]", "[REDACTED]"] },
			],
			identity: { privateKey: "[REDACTED]" },
			count: 2,
			active: true,
			missing: null,
		});
		expect(redacted.redactedFields.sort()).toEqual([
			"credentials.apiKey",
			"identity.privateKey",
			"requests[0].headers.Authorization",
			"requests[1].aws[0]",
			"requests[1].aws[1]",
		]);
		expect(JSON.stringify(payload)).toBe(original);
	});

	it("identifies root text and root array fields without inventing object paths", () => {
		expect(redactDecisionPayload(apiKey)).toEqual({ value: "[REDACTED]", redactedFields: ["$"] });
		expect(redactDecisionPayload(["src/index.ts", { credential: awsAccessKey }])).toEqual({
			value: ["src/index.ts", { credential: "[REDACTED]" }],
			redactedFields: ["[1].credential"],
		});
	});

	it("preserves ordinary paths, repository names, commit messages, and credential field names", () => {
		const payload = {
			paths: [
				"/home/user/oh-my-pi/packages/coding-agent/src/secrets/patterns.ts",
				"C:\\Users\\developer\\project\\src\\auth.ts",
				"./src/api-key.ts",
				"~/.ssh/id_ed25519.pub",
			],
			repository: "xyxlabs/oh-my-pi",
			commit: "Fix token_expiry_seconds handling in authentication configuration",
			metadata: { token_expiry_seconds: 3600, password: null, enabled: false },
		};

		const redacted = redactDecisionPayload(payload);

		expect(redacted.value).toEqual(payload);
		expect(redacted.redactedFields).toEqual([]);
	});
});
