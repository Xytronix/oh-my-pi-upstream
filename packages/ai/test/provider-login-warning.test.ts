import { expect, it, mock, spyOn } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import * as registry from "@oh-my-pi/pi-ai/registry";
import type { OAuthPrompt } from "@oh-my-pi/pi-ai/registry/oauth/types";
import * as compatAuth from "@oh-my-pi/pi-catalog/compat/auth";
import { withAuthStorage } from "./helpers/uai9";

// The real auth rules give google-antigravity a `login-warning`; it is also paused, so the pause is lifted here.
const provider = "google-antigravity";

it.each([
	["y", false],
	[" YES ", true],
])("gates provider login on explicit approval (%j)", async (answer, accepted) => {
	const definition = registry.getProviderDefinition(provider);
	if (!definition) throw new Error(`Missing definition for ${provider}`);
	const providerLogin = mock(async () => ({ access: "acc", refresh: "ref", expires: Date.now() + 3_600_000 }));
	using _paused = spyOn(compatAuth, "providerDisabledReason").mockReturnValue(undefined);
	const original = registry.getProviderDefinition;
	using _provider = spyOn(registry, "getProviderDefinition").mockImplementation(id =>
		id === provider ? { ...definition, login: providerLogin } : original(id),
	);
	await withAuthStorage(async storage => {
		const prompts: OAuthPrompt[] = [];
		const login = storage.oauth.login(provider, {
			onAuth() {},
			onPrompt: async prompt => {
				prompts.push(prompt);
				return answer;
			},
		});
		if (accepted) await login;
		else await expect(login).rejects.toBeInstanceOf(AIError.LoginCancelledError);
		expect(prompts).toEqual([expect.objectContaining({ message: expect.stringContaining("own risk") })]);
		expect(providerLogin).toHaveBeenCalledTimes(accepted ? 1 : 0);
		expect(storage.credentials.list(provider)).toHaveLength(accepted ? 1 : 0);
	});
});
