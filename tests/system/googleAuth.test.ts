import assert from "node:assert/strict";
import { Hono } from "hono";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { registerGoogleAuthRoutes } from "../../src/api/googleAuth";

const origin = "https://dashboard.invalid";
const path = "/api/auth/google";
Object.assign(process.env, {
	GOOGLE_OAUTH_CLIENT_ID: "test-client", GOOGLE_OAUTH_CLIENT_SECRET: "fixture",
	GOOGLE_OAUTH_REDIRECT_URI: origin + path + "/callback", CLOSE_POSITION_PASSWORD: "fixture",
});
const app = new Hono();
let subject = "", sessions = 0;
registerGoogleAuthRoutes(app, {
	db: { execute: async ({ args }) => {
		if (args.length === 3) subject = args[1];
		return { rows: subject ? [{ value: subject }] : [], rowsAffected: 1 };
	} } as any,
	ensureConfigTable: async () => {},
	getSession: () => ({ token: "admin", method: "password" }),
	issueSession: async () => ({ token: String(++sessions), expiresAt: "later" }),
});

const keys = await generateKeyPair("RS256");
const other = await generateKeyPair("RS256");
const jwk = await exportJWK(keys.publicKey);
let token = "", unavailable = true;
globalThis.fetch = async (url, init) => {
	assert.equal(init?.redirect, "error");
	if (url === "https://oauth2.googleapis.com/token") return Response.json({ id_token: token });
	assert.equal(url, "https://www.googleapis.com/oauth2/v3/certs");
	if (unavailable) throw Error("offline");
	return Response.json({ keys: [{ ...jwk, kid: "fixture", alg: "RS256" }] });
};

async function run(mode: string, scenario: string, expected: number) {
	const post = (route: string, data: object, cookie = "") => app.request(path + route, {
		method: "POST", headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json" },
		body: JSON.stringify(data),
	});
	const cookie = (res: Response) => res.headers.get("set-cookie")!.split(";")[0];
	const start = await post("/start", { mode });
	assert.equal(start.status, 200);
	const { url, state } = await start.json();
	const callback = await app.request(path + "/callback?code=fixture&state=" + state, {
		headers: { Cookie: cookie(start) },
	});
	assert.equal(callback.status, 303);
	const nonce = new URL(url).searchParams.get("nonce");
	token = await new SignJWT({ nonce: scenario === "nonce" ? "wrong" : nonce })
		.setProtectedHeader({ alg: "RS256", kid: "fixture" })
		.setIssuer("https://accounts.google.com").setAudience("test-client")
		.setSubject(scenario === "unbound" ? "other" : "owner").setIssuedAt().setExpirationTime("5m")
		.sign(scenario === "signature" ? other.privateKey : keys.privateKey);
	assert.equal((await post("/complete", { state }, cookie(callback))).status, expected, scenario);
}

await run("bind", "unavailable", 502);
unavailable = false;
await run("bind", "signature", 502);
assert.equal(subject, "");
await run("bind", "valid", 200);
assert.equal(subject, "owner");
await run("login", "nonce", 502);
await run("login", "unbound", 403);
assert.equal(sessions, 0);
await run("login", "valid", 200);
assert.equal(sessions, 1);
